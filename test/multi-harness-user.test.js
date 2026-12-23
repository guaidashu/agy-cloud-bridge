import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createAuthHeaders, createAuthVerifier } from "../src/auth.js";
import { addHarnessProfile, addProject, addUser, initBridge, loadConfig, saveConfig } from "../src/config.js";
import { runHarness } from "../src/harness-runner.js";
import { createLogger } from "../src/logger.js";
import { Orchestrator } from "../src/orchestrator.js";
import { createRedactor } from "../src/redact.js";
import { createBridgeServer } from "../src/server.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_JS = path.resolve(__dirname, "../src/cli.js");
const HANDOFF_SH = path.resolve(__dirname, "../scripts/handoff.sh");
const GUARD_MJS = path.resolve(__dirname, "../bridge/agy-bridge-guard.mjs");

async function git(cwd, args) {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return String(stdout || "").trim();
}

function runGuard(inputObj, envOverrides = {}, extraArgs = []) {
  return spawnSync(process.execPath, [GUARD_MJS, ...extraArgs], {
    input: JSON.stringify(inputObj),
    encoding: "utf8",
    env: {
      ...process.env,
      AGY_BRIDGE_GUARD_ACTIVE: "1",
      ...envOverrides,
    },
  });
}

test("Pluggable runHarness supports claude, codex, gemini, and custom template runners + cross-protocol guard formats", async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-multi-harness-"));
  t.after(async () => fsp.rm(tmpDir, { recursive: true, force: true }));

  const repoDir = path.join(tmpDir, "repo");
  const scratchDir = path.join(tmpDir, "scratch");
  await fsp.mkdir(repoDir, { recursive: true });
  await fsp.mkdir(scratchDir, { recursive: true });

  // 1. Test Guard --format claude (exit 2 on block) & --format gemini & current_user* protection
  const guardEnv = {
    AGY_BRIDGE_GUARD_WRITE_ROOTS: JSON.stringify([repoDir, scratchDir]),
    AGY_BRIDGE_GUARD_READ_ROOTS: JSON.stringify([repoDir, scratchDir]),
    AGY_BRIDGE_GUARD_ALLOW_GIT_PUSH: "1",
  };

  const claudeBlockedSecret = runGuard(
    {
      hook_event_name: "PreToolUse",
      tool_name: "Read",
      tool_input: { file_path: path.join(repoDir, ".agents/current_user.conv1.alice.json") },
    },
    guardEnv,
    ["--format", "claude"],
  );
  assert.equal(claudeBlockedSecret.status, 2);
  assert.match(claudeBlockedSecret.stderr, /禁止读取或篡改桥接密钥与敏感凭据文件/);

  const claudeBlockedInteractive = runGuard(
    {
      hook_event_name: "PreToolUse",
      tool_name: "AskUserQuestion",
      tool_input: { question: "Are you there?" },
    },
    guardEnv,
    ["--format", "claude"],
  );
  assert.equal(claudeBlockedInteractive.status, 2);

  const claudeAllowedEdit = runGuard(
    {
      hook_event_name: "PreToolUse",
      tool_name: "Edit",
      tool_input: { file_path: path.join(repoDir, "src/index.js") },
    },
    guardEnv,
    ["--format", "claude"],
  );
  assert.equal(claudeAllowedEdit.status, 0);

  const geminiBlocked = runGuard(
    {
      hook_event_name: "BeforeTool",
      tool_name: "Bash",
      tool_input: { command: "echo $AGY_BRIDGE_USER_KEY" },
    },
    guardEnv,
    ["--format", "gemini"],
  );
  assert.equal(geminiBlocked.status, 0);
  assert.equal(JSON.parse(geminiBlocked.stdout).decision, "deny");

  // 2. Mock Claude CLI
  const mockClaude = path.join(tmpDir, "mock-claude.mjs");
  await fsp.writeFile(
    mockClaude,
    `#!/usr/bin/env node
import fs from "node:fs";
const prompt = fs.readFileSync(0, "utf8");
const args = process.argv.slice(2);
const resumeIdx = args.indexOf("--resume");
const sess = resumeIdx !== -1 ? args[resumeIdx + 1] : "claude-sess-100";
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: sess }));
console.log(JSON.stringify({ type: "assistant", session_id: sess, message: { content: [{ type: "text", text: "Claude got: " + prompt.trim() }] } }));
console.log(JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: false,
  session_id: sess,
  result: "Claude finished.\\n<<<BRIDGE_RESULT_JSON>>>\\n{\\"status\\":\\"ok\\",\\"summary\\":\\"claude verified\\",\\"testsPassed\\":true}\\n<<<END_BRIDGE_RESULT_JSON>>>"
}));
`,
    { mode: 0o755 },
  );

  // 3. Mock Codex CLI
  const mockCodex = path.join(tmpDir, "mock-codex.mjs");
  await fsp.writeFile(
    mockCodex,
    `#!/usr/bin/env node
import fs from "node:fs";
const prompt = fs.readFileSync(0, "utf8");
const args = process.argv.slice(2);
const isResume = args[1] === "resume";
const threadId = isResume ? args[args.length - 2] : "codex-thread-200";
console.log(JSON.stringify({ type: "thread.started", thread_id: threadId }));
console.log(JSON.stringify({
  type: "item.completed",
  item: {
    type: "agent_message",
    text: "Codex handled (" + (isResume ? "resumed" : "new") + "): " + prompt.trim() + "\\n<<<AGY_RESULT_JSON>>>\\n{\\"status\\":\\"ok\\",\\"summary\\":\\"codex verified\\"}\\n<<<END_AGY_RESULT_JSON>>>"
  }
}));
console.log(JSON.stringify({ type: "turn.completed" }));
`,
    { mode: 0o755 },
  );

  // 4. Mock Gemini CLI
  const mockGemini = path.join(tmpDir, "mock-gemini.mjs");
  await fsp.writeFile(
    mockGemini,
    `#!/usr/bin/env node
import fs from "node:fs";
const prompt = fs.readFileSync(0, "utf8");
console.log(JSON.stringify({ type: "init", session_id: "gemini-sess-300" }));
console.log(JSON.stringify({
  type: "message",
  role: "assistant",
  content: "Gemini read: " + prompt.trim() + "\\n<<<BRIDGE_RESULT_JSON>>>\\n{\\"status\\":\\"ok\\",\\"summary\\":\\"gemini verified\\"}\\n<<<END_BRIDGE_RESULT_JSON>>>"
}));
console.log(JSON.stringify({ type: "result", status: "success" }));
`,
    { mode: 0o755 },
  );

  // 5. Mock Custom Harness reading {{promptFile}} and {{userId}}
  const mockCustom = path.join(tmpDir, "mock-custom.mjs");
  await fsp.writeFile(
    mockCustom,
    `#!/usr/bin/env node
import fs from "node:fs";
const [promptFile, userId, handoffId] = process.argv.slice(2);
const content = fs.readFileSync(promptFile, "utf8");
console.log("Custom runner plain log for " + userId + " / " + handoffId + " len=" + content.length);
console.log("<<<BRIDGE_RESULT_JSON>>>");
console.log(JSON.stringify({ status: "ok", summary: "custom-ok:" + userId + ":" + handoffId }));
console.log("<<<END_BRIDGE_RESULT_JSON>>>");
`,
    { mode: 0o755 },
  );

  const config = {
    agy: {},
    harnesses: {
      default: "agy",
      profiles: {
        claude: { kind: "claude", binary: mockClaude, dangerouslySkipPermissions: true },
        codex: { kind: "codex", binary: mockCodex, dangerouslySkipPermissions: true },
        gemini: { kind: "gemini", binary: mockGemini, dangerouslySkipPermissions: true },
        "my-runner": {
          kind: "custom",
          command: mockCustom,
          args: ["{{promptFile}}", "{{userId}}", "{{handoffId}}"],
          promptMode: "file",
        },
      },
    },
  };

  const claudeRes = await runHarness({
    config,
    harness: "claude",
    cwd: repoDir,
    task: "verify claude",
    repoPaths: [repoDir],
  });
  assert.equal(claudeRes.ok, true);
  assert.equal(claudeRes.conversationId, "claude-sess-100");
  assert.equal(claudeRes.structured?.summary, "claude verified");

  const codexRes1 = await runHarness({
    config,
    harness: "codex",
    cwd: repoDir,
    task: "round 1",
    repoPaths: [repoDir],
  });
  assert.equal(codexRes1.ok, true);
  assert.equal(codexRes1.conversationId, "codex-thread-200");
  const codexRes2 = await runHarness({
    config,
    harness: "codex",
    cwd: repoDir,
    task: "round 2",
    conversationId: codexRes1.conversationId,
    repoPaths: [repoDir],
  });
  assert.equal(codexRes2.ok, true);
  assert.match(codexRes2.text, /resumed/);

  const geminiRes = await runHarness({
    config,
    harness: "gemini",
    cwd: repoDir,
    task: "verify gemini",
    repoPaths: [repoDir],
  });
  assert.equal(geminiRes.ok, true);
  assert.equal(geminiRes.conversationId, "gemini-sess-300");
  assert.equal(geminiRes.structured?.summary, "gemini verified");

  const promptFile = path.join(scratchDir, "prompt.md");
  await fsp.writeFile(promptFile, "hello custom harness");
  const customRes = await runHarness({
    config,
    harness: "my-runner",
    cwd: repoDir,
    task: "hello custom harness",
    promptFile,
    userId: "alice",
    handoffId: "ho-custom-1",
    repoPaths: [repoDir],
  });
  assert.equal(customRes.ok, true);
  assert.equal(customRes.structured?.summary, "custom-ok:alice:ho-custom-1");
});

test("Per-user HMAC signature verification strictly binds X-Bridge-User and prevents fallback or spoofing", () => {
  const now = 1765000000;
  const aliceKey = `usr_${"a".repeat(48)}`;
  const bobKey = `usr_${"b".repeat(48)}`;
  const projToken = `proj_${"p".repeat(48)}`;
  const globalSecret = "g".repeat(64);

  let requireUserAuth = false;
  const verify = createAuthVerifier({
    getSecret: () => globalSecret,
    getProjects: () => [{ id: "svc-app", name: "svc-app", token: projToken, requireUserAuth: false }],
    getUsers: () => ({
      alice: { id: "alice", key: aliceKey, enabled: true, role: "member" },
      bob: { id: "bob", key: bobKey, enabled: true, role: "member" },
      disabled_u: { id: "disabled_u", key: `usr_${"d".repeat(48)}`, enabled: false, role: "member" },
    }),
    getRequireUserAuth: () => requireUserAuth,
    nowFn: () => now,
  });

  const body = JSON.stringify({ projectId: "svc-app", task: "hello" });

  // 1. Valid user signature passes
  const aliceHeaders = createAuthHeaders({
    secret: aliceKey,
    projectId: "svc-app",
    userId: "alice",
    sessionId: "conv-1",
    method: "POST",
    pathWithQuery: "/api/v1/handoffs",
    rawBody: body,
    timestamp: now,
    nonce: "nonce-alice-valid-1",
  });
  const okAlice = verify({ method: "POST", pathWithQuery: "/api/v1/handoffs", headers: aliceHeaders, rawBody: body });
  assert.equal(okAlice.ok, true);
  assert.equal(okAlice.scope, "user");
  assert.equal(okAlice.userId, "alice");
  assert.equal(okAlice.sessionId, "conv-1");

  // 2. Spoofing X-Bridge-User with another user's signature MUST fail
  const spoofedHeaders = {
    ...createAuthHeaders({
      secret: aliceKey,
      projectId: "svc-app",
      userId: "alice",
      method: "POST",
      pathWithQuery: "/api/v1/handoffs",
      rawBody: body,
      timestamp: now,
      nonce: "nonce-spoof-1",
    }),
    "x-bridge-user": "bob",
  };
  const spoofRes = verify({ method: "POST", pathWithQuery: "/api/v1/handoffs", headers: spoofedHeaders, rawBody: body });
  assert.equal(spoofRes.ok, false);
  assert.equal(spoofRes.code, "AUTH_BAD_USER_SIGNATURE");

  // 3. Sending X-Bridge-User signed with shared projectToken MUST NOT fall back to projectToken
  const fallbackAttempt = createAuthHeaders({
    secret: projToken,
    projectId: "svc-app",
    userId: "alice",
    method: "POST",
    pathWithQuery: "/api/v1/handoffs",
    rawBody: body,
    timestamp: now,
    nonce: "nonce-fallback-attempt-1",
  });
  const fbRes = verify({ method: "POST", pathWithQuery: "/api/v1/handoffs", headers: fallbackAttempt, rawBody: body });
  assert.equal(fbRes.ok, false);
  assert.equal(fbRes.code, "AUTH_BAD_USER_SIGNATURE");

  // 4. Disabled user is rejected
  const disabledHeaders = createAuthHeaders({
    secret: `usr_${"d".repeat(48)}`,
    projectId: "svc-app",
    userId: "disabled_u",
    method: "POST",
    pathWithQuery: "/api/v1/handoffs",
    rawBody: body,
    timestamp: now,
    nonce: "nonce-disabled-1",
  });
  const disRes = verify({ method: "POST", pathWithQuery: "/api/v1/handoffs", headers: disabledHeaders, rawBody: body });
  assert.equal(disRes.ok, false);
  assert.equal(disRes.code, "AUTH_UNKNOWN_USER");

  // 5. requireUserAuth=true rejects legacy projectToken requests without X-Bridge-User
  requireUserAuth = true;
  const legacyProjHeaders = createAuthHeaders({
    secret: projToken,
    projectId: "svc-app",
    method: "POST",
    pathWithQuery: "/api/v1/handoffs",
    rawBody: body,
    timestamp: now,
    nonce: "nonce-legacy-proj-1",
  });
  const reqUserRes = verify({
    method: "POST",
    pathWithQuery: "/api/v1/handoffs",
    headers: legacyProjHeaders,
    rawBody: body,
  });
  assert.equal(reqUserRes.ok, false);
  assert.equal(reqUserRes.code, "AUTH_USER_REQUIRED");

  // 6. Redactor masks usr_ keys
  const redact = createRedactor({
    config: { users: { alice: { id: "alice", key: aliceKey } }, projects: [] },
  });
  const redactedOut = redact(`leaked key=${aliceKey}`).text;
  assert.doesNotMatch(redactedOut, /usr_aaaa/);
  assert.match(redactedOut, /«已脱敏»/);
});

test("End-to-end multi-user concurrent Cloud sessions with current_user* files, multi-harness routing, and scope isolation", async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-multi-user-e2e-"));
  t.after(async () => fsp.rm(tmpDir, { recursive: true, force: true }));

  const homeDir = path.join(tmpDir, "bridge-home");
  const bareDir = path.join(tmpDir, "origin.git");
  const localDir = path.join(tmpDir, "local-repo");
  const cloudDir = path.join(tmpDir, "cloud-shared-repo");
  const otherLocalDir = path.join(tmpDir, "other-local-repo");

  await fsp.mkdir(bareDir, { recursive: true });
  await git(bareDir, ["init", "--bare", "-b", "main"]);

  await git(tmpDir, ["clone", bareDir, localDir]);
  await git(localDir, ["config", "user.email", "local@example.com"]);
  await git(localDir, ["config", "user.name", "Local"]);
  await fsp.writeFile(path.join(localDir, "app.js"), "export const v = 1;\n");
  await git(localDir, ["add", "-A"]);
  await git(localDir, ["commit", "-m", "init"]);
  await git(localDir, ["push", "-u", "origin", "main"]);

  await fsp.mkdir(otherLocalDir, { recursive: true });
  await git(otherLocalDir, ["init", "-b", "main"]);

  // Mock Claude binary for Alice & Mock Custom harness for Bob
  const mockClaude = path.join(tmpDir, "mock-claude-e2e.mjs");
  await fsp.writeFile(
    mockClaude,
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const prompt = fs.readFileSync(0, "utf8");
const hasClaudeMd = fs.existsSync(path.join(process.cwd(), "CLAUDE.md"));
const hasClaudeHook = fs.existsSync(path.join(process.cwd(), ".claude/settings.json"));
const args = process.argv.slice(2);
const rIdx = args.indexOf("--resume");
const sess = rIdx !== -1 ? args[rIdx + 1] : "claude-conv-alice-1";
console.log(JSON.stringify({ type: "system", session_id: sess }));
console.log(JSON.stringify({
  type: "result",
  is_error: false,
  session_id: sess,
  result: "<<<BRIDGE_RESULT_JSON>>>\\n" + JSON.stringify({
    status: "ok",
    summary: \`alice-claude-ok|claudeMd=\${hasClaudeMd}|hook=\${hasClaudeHook}|cwd=\${path.basename(process.cwd())}|hasUser=\${prompt.includes("alice")}\`
  }) + "\\n<<<END_BRIDGE_RESULT_JSON>>>"
}));
`,
    { mode: 0o755 },
  );

  const mockCustom = path.join(tmpDir, "mock-custom-e2e.mjs");
  await fsp.writeFile(
    mockCustom,
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const [promptFile, userId, handoffId] = process.argv.slice(2);
const promptText = fs.readFileSync(promptFile, "utf8");
console.log("<<<BRIDGE_RESULT_JSON>>>");
console.log(JSON.stringify({
  status: "ok",
  summary: \`bob-custom-ok|user=\${userId}|id=\${handoffId}|cwd=\${path.basename(process.cwd())}|promptHasBob=\${promptText.includes("bob")}\`
}));
console.log("<<<END_BRIDGE_RESULT_JSON>>>");
`,
    { mode: 0o755 },
  );

  // Configure bridge via CLI commands (`init`, `harness add`, `user add`, `enroll`)
  await execFileAsync(process.execPath, [CLI_JS, "init", "--home", homeDir]);
  await execFileAsync(process.execPath, [
    CLI_JS,
    "harness",
    "add",
    "claude-local",
    "--home",
    homeDir,
    "--kind",
    "claude",
    "--binary",
    mockClaude,
  ]);
  await execFileAsync(process.execPath, [
    CLI_JS,
    "harness",
    "add",
    "custom-local",
    "--home",
    homeDir,
    "--kind",
    "custom",
    "--command",
    mockCustom,
    "--args-json",
    JSON.stringify(["{{promptFile}}", "{{userId}}", "{{handoffId}}"]),
    "--prompt-mode",
    "file",
  ]);

  const aliceExportFile = path.join(tmpDir, "exported-alice.json");
  const bobExportFile = path.join(tmpDir, "exported-bob.json");
  await execFileAsync(process.execPath, [
    CLI_JS,
    "user",
    "add",
    "alice",
    "--home",
    homeDir,
    "--projects",
    "team-app",
    "--harnesses",
    "claude-local,custom-local",
    "--default-harness",
    "claude-local",
    "--write-user-file",
    aliceExportFile,
  ]);
  await execFileAsync(process.execPath, [
    CLI_JS,
    "user",
    "add",
    "bob",
    "--home",
    homeDir,
    "--projects",
    "team-app",
    "--harnesses",
    "custom-local",
    "--default-harness",
    "custom-local",
    "--write-user-file",
    bobExportFile,
  ]);

  const aliceCred = JSON.parse(await fsp.readFile(aliceExportFile, "utf8"));
  const bobCred = JSON.parse(await fsp.readFile(bobExportFile, "utf8"));
  assert.match(aliceCred.userKey, /^usr_[0-9a-f]{48}$/);
  assert.match(bobCred.userKey, /^usr_[0-9a-f]{48}$/);
  assert.notEqual(aliceCred.userKey, bobCred.userKey);

  // Verify `user list` masks keys and never leaks plaintext usr_...
  const userListOut = await execFileAsync(process.execPath, [CLI_JS, "user", "list", "--home", homeDir]);
  assert.doesNotMatch(userListOut.stdout, new RegExp(aliceCred.userKey));
  assert.match(userListOut.stdout, /masked/);

  // Start bridge HTTP server
  const { config: loadedCfg } = await loadConfig({ home: homeDir });
  loadedCfg.gitWatcher.enabled = false;
  addProject(loadedCfg, {
    id: "secret-admin-repo",
    repoPath: otherLocalDir,
    requireUserAuth: true,
    allowedUsers: ["admin-only"],
  });
  await saveConfig(loadedCfg, homeDir);

  // Enroll team-app with --require-user-auth
  await execFileAsync(process.execPath, [
    CLI_JS,
    "enroll",
    localDir,
    "--home",
    homeDir,
    "--id",
    "team-app",
    "--bridge-url",
    "http://127.0.0.1:1", // placeholder, updated after server listen
    "--require-user-auth",
    "--allowed-users",
    "alice,bob",
    "--allowed-harnesses",
    "claude-local,custom-local",
    "--harness",
    "claude-local",
    "--skip-public-check",
  ]);

  const { config: cfgAfterEnroll } = await loadConfig({ home: homeDir });
  const logger = createLogger({ level: "error" });
  const orchestrator = new Orchestrator({ home: homeDir, config: cfgAfterEnroll, logger });
  await orchestrator.init();

  const { loadSecret } = await import("../src/config.js");
  const server = createBridgeServer({
    orchestrator,
    getSecret: () => loadSecret({ home: homeDir, config: orchestrator.config }),
    logger,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await orchestrator.close();
    await new Promise((resolve) => server.close(resolve));
  });

  await execFileAsync(process.execPath, [
    CLI_JS,
    "sync-templates",
    "--home",
    homeDir,
    "--id",
    "team-app",
    "--bridge-url",
    baseUrl,
  ]);

  // Verify .agents/bridge.json omits shared projectToken when requireUserAuth=true
  const bridgeJson = JSON.parse(await fsp.readFile(path.join(localDir, ".agents/bridge.json"), "utf8"));
  assert.equal(bridgeJson.requireUserAuth, true);
  assert.equal(bridgeJson.projectToken, "");
  assert.equal(bridgeJson.defaultHarness, "claude-local");

  const gitignoreText = await fsp.readFile(path.join(localDir, ".gitignore"), "utf8");
  assert.match(gitignoreText, /^current_user\*$/m);
  assert.match(gitignoreText, /^\.agents\/current_user\*$/m);

  // Commit enrolled .agents files & push to origin, then clone to Cloud shared workspace
  await git(localDir, ["add", "-A"]);
  await git(localDir, ["commit", "-m", "chore: enroll team-app with multi-user auth"]);
  await git(localDir, ["push", "origin", "main"]);

  await git(tmpDir, ["clone", bareDir, cloudDir]);
  await git(cloudDir, ["config", "user.email", "cloud@example.com"]);
  await git(cloudDir, ["config", "user.name", "Cloud"]);
  assert.equal(fs.existsSync(path.join(cloudDir, ".agy-local")), false);

  const cloudHandoffSh = path.join(cloudDir, ".agents/skills/cloud-local-handoff/scripts/handoff.sh");
  const cloudEnvBase = {
    ...process.env,
    AGY_BRIDGE_HOME: path.join(tmpDir, "nonexistent-cloud-home"),
  };

  // 1. Without current_user*, requireUserAuth=true fails closed immediately
  await assert.rejects(
    execFileAsync("bash", [cloudHandoffSh, "dispatch", "--mode", "agent", "--task", "should fail"], {
      cwd: cloudDir,
      env: cloudEnvBase,
    }),
    /requireUserAuth=true/,
  );

  // 2. Concurrent Session Init: Alice (conv-alice-01, python3) & Bob (conv-bob-02, node) in the SAME cloudDir!
  const initAlice = await execFileAsync(
    "bash",
    [
      cloudHandoffSh,
      "user-init",
      "--user",
      "alice",
      "--key",
      aliceCred.userKey,
      "--harness",
      "claude-local",
      "--json",
    ],
    {
      cwd: cloudDir,
      env: { ...cloudEnvBase, ANTIGRAVITY_CONVERSATION_ID: "conv-alice-01", AGY_HANDOFF_RUNTIME: "python3" },
    },
  );
  const aliceInitObj = JSON.parse(initAlice.stdout);
  assert.equal(aliceInitObj.userId, "alice");
  assert.equal(aliceInitObj.sessionId, "conv-alice-01");
  assert.equal(fs.statSync(aliceInitObj.userFile).mode & 0o777, 0o600);

  const initBob = await execFileAsync(
    "bash",
    [
      cloudHandoffSh,
      "user-init",
      "--user",
      "bob",
      "--key",
      bobCred.userKey,
      "--harness",
      "custom-local",
      "--json",
    ],
    {
      cwd: cloudDir,
      env: { ...cloudEnvBase, ANTIGRAVITY_CONVERSATION_ID: "conv-bob-02", AGY_HANDOFF_RUNTIME: "node" },
    },
  );
  const bobInitObj = JSON.parse(initBob.stdout);
  assert.equal(bobInitObj.userId, "bob");
  assert.equal(bobInitObj.sessionId, "conv-bob-02");
  assert.equal(fs.statSync(bobInitObj.userFile).mode & 0o777, 0o600);

  // Confirm both current_user* files are 100% gitignored!
  const cloudDirty = await git(cloudDir, ["status", "--porcelain"]);
  assert.equal(cloudDirty, "");

  // 3. Ambiguity & Unregistered Session Hijack Guards
  // 3a. No session ID & no --user when 2 users exist -> MUST fail closed
  await assert.rejects(
    execFileAsync("bash", [cloudHandoffSh, "whoami", "--json"], {
      cwd: cloudDir,
      env: { ...cloudEnvBase, ANTIGRAVITY_CONVERSATION_ID: "" },
    }),
    /多个用户的 current_user\*/,
  );

  // 3b. Uninitialized 3rd session (conv-charlie-03) -> MUST NOT hijack Alice's or Bob's session-bound key!
  await assert.rejects(
    execFileAsync("bash", [cloudHandoffSh, "whoami", "--json"], {
      cwd: cloudDir,
      env: { ...cloudEnvBase, ANTIGRAVITY_CONVERSATION_ID: "conv-charlie-03", AGY_HANDOFF_RUNTIME: "node" },
    }),
    /conv-charlie-03/,
  );

  // 4. Fire Alice & Bob dispatches CONCURRENTLY with the same workflow name ("feat-login")!
  const [aliceDispatch, bobDispatch] = await Promise.all([
    execFileAsync(
      "bash",
      [
        cloudHandoffSh,
        "dispatch",
        "--mode",
        "agent",
        "--task-type",
        "preview_and_test",
        "--workflow",
        "feat-login",
        "--task",
        "Alice preview login",
        "--wait",
        "30",
        "--json",
      ],
      {
        cwd: cloudDir,
        env: { ...cloudEnvBase, ANTIGRAVITY_CONVERSATION_ID: "conv-alice-01", AGY_HANDOFF_RUNTIME: "python3" },
      },
    ),
    execFileAsync(
      "bash",
      [
        cloudHandoffSh,
        "dispatch",
        "--mode",
        "agent",
        "--task-type",
        "preview_and_test",
        "--workflow",
        "feat-login",
        "--task",
        "Bob run custom check",
        "--wait",
        "30",
        "--json",
      ],
      {
        cwd: cloudDir,
        env: { ...cloudEnvBase, ANTIGRAVITY_CONVERSATION_ID: "conv-bob-02", AGY_HANDOFF_RUNTIME: "node" },
      },
    ),
  ]);

  const aliceRec = JSON.parse(aliceDispatch.stdout);
  const bobRec = JSON.parse(bobDispatch.stdout);

  assert.equal(aliceRec.status, "succeeded");
  assert.equal(aliceRec.userId, "alice");
  assert.equal(aliceRec.userSessionId, "conv-alice-01");
  assert.equal(aliceRec.harness, "claude-local");
  assert.match(aliceRec.summary, /alice-claude-ok\|claudeMd=true\|hook=true\|cwd=team-app--u-alice\|hasUser=true/);

  assert.equal(bobRec.status, "succeeded");
  assert.equal(bobRec.userId, "bob");
  assert.equal(bobRec.userSessionId, "conv-bob-02");
  assert.equal(bobRec.harness, "custom-local");
  assert.match(bobRec.summary, /bob-custom-ok\|user=bob\|id=ho-.*\|cwd=team-app--u-bob\|promptHasBob=true/);

  // Both started at round 1 despite sharing workflowId="feat-login" because workflows isolate per user!
  assert.equal(aliceRec.round, 1);
  assert.equal(bobRec.round, 1);

  // 5. Cross-user record isolation & cross-project/harness ACL checks
  // Bob cannot read or ack Alice's handoff record!
  const bobReadAliceHeaders = createAuthHeaders({
    secret: bobCred.userKey,
    projectId: "team-app",
    userId: "bob",
    method: "GET",
    pathWithQuery: `/api/v1/handoffs/${aliceRec.handoffId}`,
  });
  const crossUserResp = await fetch(`${baseUrl}/api/v1/handoffs/${aliceRec.handoffId}`, {
    headers: bobReadAliceHeaders,
  });
  assert.equal(crossUserResp.status, 403);
  assert.equal((await crossUserResp.json()).code, "FORBIDDEN_USER_SCOPE");

  // Bob's GET /api/v1/handoffs list only includes Bob's own records
  const bobListHeaders = createAuthHeaders({
    secret: bobCred.userKey,
    projectId: "team-app",
    userId: "bob",
    method: "GET",
    pathWithQuery: "/api/v1/handoffs",
  });
  const bobListResp = await fetch(`${baseUrl}/api/v1/handoffs`, { headers: bobListHeaders });
  assert.equal(bobListResp.status, 200);
  const bobListJson = await bobListResp.json();
  assert.equal(bobListJson.handoffs.every((h) => h.userId === "bob"), true);

  // Bob cannot use claude-local (Bob's user.allowedHarnesses is ["custom-local"])
  await assert.rejects(
    execFileAsync(
      "bash",
      [
        cloudHandoffSh,
        "dispatch",
        "--mode",
        "agent",
        "--harness",
        "claude-local",
        "--task",
        "Bob unauthorized harness",
        "--wait",
        "10",
        "--json",
      ],
      {
        cwd: cloudDir,
        env: { ...cloudEnvBase, ANTIGRAVITY_CONVERSATION_ID: "conv-bob-02", AGY_HANDOFF_RUNTIME: "node" },
      },
    ),
    /HTTP 403.*HARNESS_NOT_ALLOWED/,
  );

  // Alice cannot dispatch to secret-admin-repo (not in Alice's allowedProjects)
  const unauthProjBody = JSON.stringify({
    projectId: "secret-admin-repo",
    branch: "main",
    task: "try access other repo",
    mode: "agent",
  });
  const unauthProjHeaders = {
    "content-type": "application/json",
    ...createAuthHeaders({
      secret: aliceCred.userKey,
      projectId: "secret-admin-repo",
      userId: "alice",
      method: "POST",
      pathWithQuery: "/api/v1/handoffs",
      rawBody: unauthProjBody,
    }),
  };
  const unauthProjResp = await fetch(`${baseUrl}/api/v1/handoffs`, {
    method: "POST",
    headers: unauthProjHeaders,
    body: unauthProjBody,
  });
  assert.equal(unauthProjResp.status, 403);
  assert.equal((await unauthProjResp.json()).code, "FORBIDDEN_USER_PROJECT_SCOPE");

  // 6. Test KEY=VALUE dotenv format current_user file + git-ref user signature verification!
  const dotenvUserFile = path.join(cloudDir, "current_user.gitref-sess.alice.env");
  await fsp.writeFile(
    dotenvUserFile,
    `# Cloud per-session dotenv user identity\nUSER_ID=alice\nUSER_KEY=${aliceCred.userKey}\nSESSION_ID=gitref-sess\nHARNESS=claude-local\n`,
    { mode: 0o600 },
  );
  assert.equal(await git(cloudDir, ["status", "--porcelain"]), "");

  const gitRefDispatchPromise = execFileAsync(
    "bash",
    [
      cloudHandoffSh,
      "dispatch",
      "--channel",
      "git-ref",
      "--mode",
      "agent",
      "--handoff-id",
      "ho-gitref-alice-1",
      "--task",
      "git-ref user signed task",
      "--wait",
      "25",
      "--poll-interval",
      "2",
      "--ack",
      "--json",
    ],
    {
      cwd: cloudDir,
      env: { ...cloudEnvBase, AGY_BRIDGE_SESSION_ID: "gitref-sess", AGY_HANDOFF_RUNTIME: "node" },
    },
  );

  // Poll git-ref from orchestrator after request ref is pushed
  let gitRefPolled = false;
  for (let i = 0; i < 20; i += 1) {
    await new Promise((r) => setTimeout(r, 400));
    await orchestrator.pollGitRefRequests();
    const rec = orchestrator.getHandoff("ho-gitref-alice-1");
    if (rec && rec.status === "succeeded") {
      gitRefPolled = true;
      break;
    }
  }
  assert.equal(gitRefPolled, true);
  const gitRefOut = await gitRefDispatchPromise;
  const gitRefRec = JSON.parse(gitRefOut.stdout);
  assert.equal(gitRefRec.status, "succeeded");
  assert.equal(gitRefRec.userId, "alice");
  assert.equal(gitRefRec.harness, "claude-local");

  // Tampered git-ref userSignature MUST be rejected by pollGitRefRequests
  const badRefPayload = {
    handoffId: "ho-gitref-forged-1",
    projectId: "team-app",
    branch: "main",
    commit: await git(cloudDir, ["rev-parse", "HEAD"]),
    task: "forged request",
    mode: "agent",
    userId: "alice",
    userTimestamp: String(Math.floor(Date.now() / 1000)),
    userSignature: `sha256=${crypto.randomBytes(32).toString("hex")}`,
  };
  await orchestrator.adapters.publishGitRefJson({
    repoPath: cloudDir,
    refName: "agy-collab/req-ho-gitref-forged-1",
    filename: "request.json",
    payload: badRefPayload,
  });
  await orchestrator.pollGitRefRequests();
  assert.equal(orchestrator.getHandoff("ho-gitref-forged-1"), null);
});
