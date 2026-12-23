import { execFile, spawn as nodeSpawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import {
  buildAgyArgs,
  checkAgyRunner,
  extractStructuredResult,
  normalizeAgyEvent,
  parseAgyEventLine,
  resolveAgyRunner,
  runAgy,
} from "./agy-runner.js";
import { expandPath } from "./util.js";

const execFileAsync = promisify(execFile);

export const VALID_HARNESS_KINDS = new Set(["agy", "claude", "codex", "gemini", "custom"]);

const DEFAULT_BINARIES = {
  agy: "agy",
  claude: "claude",
  codex: "codex",
  gemini: "gemini",
};

const ENV_BIN_KEYS = {
  agy: "AGY_CLI",
  claude: "CLAUDE_CLI",
  codex: "CODEX_CLI",
  gemini: "GEMINI_CLI",
};

export function resolveHarnessProfile(config = {}, requestedName = "") {
  const profiles = config?.harnesses?.profiles && typeof config.harnesses.profiles === "object" ? config.harnesses.profiles : {};
  const defaultName = String(config?.harnesses?.default || "agy").trim() || "agy";
  const name = String(requestedName || defaultName).trim() || "agy";

  const rawProfile = profiles[name];
  if (!rawProfile && !VALID_HARNESS_KINDS.has(name)) {
    const err = new Error(`未找到已配置的本地 Harness: "${name}"（请先通过 \`cli.js harness add ${name} ...\` 登记）`);
    err.statusCode = 400;
    err.code = "HARNESS_NOT_CONFIGURED";
    throw err;
  }

  const kind = String(rawProfile?.kind || (VALID_HARNESS_KINDS.has(name) ? name : "custom")).trim().toLowerCase();
  if (!VALID_HARNESS_KINDS.has(kind)) {
    const err = new Error(`Harness "${name}" 的 kind 不合法：${kind}`);
    err.statusCode = 400;
    err.code = "INVALID_HARNESS_KIND";
    throw err;
  }

  const agyBase = config?.agy || {};
  if (kind === "agy") {
    return {
      name,
      kind: "agy",
      launcher: rawProfile?.launcher !== undefined ? String(rawProfile.launcher || "") : String(agyBase.launcher || ""),
      requireProxy:
        typeof rawProfile?.requireProxy === "boolean" ? rawProfile.requireProxy : Boolean(agyBase.requireProxy),
      binary: rawProfile?.binary !== undefined ? String(rawProfile.binary || "") : String(agyBase.binary || ""),
      command: rawProfile?.command !== undefined ? String(rawProfile.command || "") : "",
      model: rawProfile?.model !== undefined ? String(rawProfile.model || "") : String(agyBase.model || ""),
      effort: rawProfile?.effort !== undefined ? String(rawProfile.effort || "") : String(agyBase.effort || ""),
      mode: rawProfile?.mode !== undefined ? String(rawProfile.mode || "") : String(agyBase.mode || ""),
      sandbox: typeof rawProfile?.sandbox === "boolean" ? rawProfile.sandbox : Boolean(agyBase.sandbox),
      dangerouslySkipPermissions:
        typeof rawProfile?.dangerouslySkipPermissions === "boolean"
          ? rawProfile.dangerouslySkipPermissions
          : agyBase.dangerouslySkipPermissions !== false,
      timeoutMs: Number(rawProfile?.timeoutMs ?? agyBase.timeoutMs ?? 15 * 60 * 1000),
      env: { ...(agyBase.env || {}), ...(rawProfile?.env || {}) },
      args: Array.isArray(rawProfile?.args) ? rawProfile.args.map(String) : [],
      extraArgs: Array.isArray(rawProfile?.extraArgs)
        ? rawProfile.extraArgs.map(String)
        : Array.isArray(agyBase.extraArgs)
          ? agyBase.extraArgs.map(String)
          : [],
      promptMode: rawProfile?.promptMode || "stdin",
    };
  }

  return {
    name,
    kind,
    launcher: String(rawProfile?.launcher || ""),
    requireProxy: Boolean(rawProfile?.requireProxy),
    binary: String(rawProfile?.binary || ""),
    command: String(rawProfile?.command || ""),
    model: String(rawProfile?.model || ""),
    effort: String(rawProfile?.effort || ""),
    mode: String(rawProfile?.mode || ""),
    sandbox: typeof rawProfile?.sandbox === "boolean" ? rawProfile.sandbox : false,
    dangerouslySkipPermissions:
      typeof rawProfile?.dangerouslySkipPermissions === "boolean" ? rawProfile.dangerouslySkipPermissions : true,
    timeoutMs: Number(rawProfile?.timeoutMs ?? agyBase.timeoutMs ?? 15 * 60 * 1000),
    env: rawProfile?.env && typeof rawProfile.env === "object" ? { ...rawProfile.env } : {},
    args: Array.isArray(rawProfile?.args) ? rawProfile.args.map(String) : [],
    extraArgs: Array.isArray(rawProfile?.extraArgs) ? rawProfile.extraArgs.map(String) : [],
    promptMode: String(rawProfile?.promptMode || "auto"),
  };
}

export function resolveGenericBinary(profile) {
  const explicit = String(profile.command || profile.binary || "").trim();
  if (explicit) {
    if (explicit.includes("/") || explicit.startsWith("~") || explicit.startsWith(".")) {
      const expanded = expandPath(explicit);
      if (!fs.existsSync(expanded)) {
        throw new Error(`Harness "${profile.name}" 指定的可执行文件不存在：${expanded}`);
      }
      return expanded;
    }
    const which = spawnSync("which", [explicit], { encoding: "utf8" });
    if (which.status === 0 && which.stdout.trim()) return which.stdout.trim();
    throw new Error(`找不到 Harness "${profile.name}" 可执行命令：${explicit}`);
  }

  const envKey = ENV_BIN_KEYS[profile.kind];
  if (envKey && process.env[envKey]) {
    const fromEnv = expandPath(process.env[envKey]);
    if (fs.existsSync(fromEnv)) return fromEnv;
    throw new Error(`${envKey} 指向的可执行文件不存在：${fromEnv}`);
  }

  const defaultBin = DEFAULT_BINARIES[profile.kind];
  if (!defaultBin) {
    throw new Error(`自定义 Harness "${profile.name}" (kind=custom) 必须配置 command 或 binary`);
  }

  const localBin = path.join(os.homedir(), ".local", "bin", defaultBin);
  if (fs.existsSync(localBin)) return localBin;
  const which = spawnSync("which", [defaultBin], { encoding: "utf8" });
  if (which.status === 0 && which.stdout.trim()) return which.stdout.trim();
  throw new Error(`本机未找到 ${defaultBin} 命令：请确认该 Harness CLI 已安装，或在 config.json harnesses.profiles.${profile.name}.binary 中指定路径`);
}

export function resolveHarnessRunner(config, profileInput) {
  const profile = typeof profileInput === "string" || !profileInput ? resolveHarnessProfile(config, profileInput) : profileInput;
  if (profile.kind === "agy") {
    const agyScopedConfig = { ...config, agy: { ...(config?.agy || {}), ...profile } };
    return { ...resolveAgyRunner(agyScopedConfig), profile };
  }

  const launcherRaw = String(profile.launcher || "").trim();
  if (launcherRaw) {
    const launcher = expandPath(launcherRaw);
    if (!fs.existsSync(launcher)) {
      throw new Error(`Harness "${profile.name}" 的代理启动器 launcher 不存在：${launcher}`);
    }
    let binary = "";
    try {
      binary = resolveGenericBinary(profile);
    } catch {
      binary = DEFAULT_BINARIES[profile.kind] || profile.command || profile.binary || "";
    }
    return { kind: "launcher", command: launcher, binary, profile };
  }

  if (profile.requireProxy) {
    throw new Error(`Harness "${profile.name}" 已开启 requireProxy=true，必须配置 launcher 脚本路径，禁止直连`);
  }

  const binary = resolveGenericBinary(profile);
  return { kind: "direct", command: binary, binary, profile };
}

function interpolateTemplateArg(template, vars) {
  return String(template).replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_m, key) =>
    vars[key] !== undefined && vars[key] !== null ? String(vars[key]) : "",
  );
}

export function buildHarnessInvocation(
  config,
  profile,
  {
    runner,
    task = "",
    promptFile = "",
    cwd = "",
    repoDir = "",
    scratchDir = "",
    conversationId = "",
    handoffId = "",
    userId = "",
    repoPaths = [],
    sandbox,
    timeoutMs,
  } = {},
) {
  const effectiveSandbox = typeof sandbox === "boolean" ? sandbox : profile.sandbox;
  const effectiveTimeoutMs = Number(timeoutMs ?? profile.timeoutMs ?? 0);

  if (profile.kind === "agy") {
    const agyScopedConfig = { ...config, agy: { ...(config?.agy || {}), ...profile } };
    const args = buildAgyArgs(agyScopedConfig, {
      runnerKind: runner.kind,
      conversationId,
      repoPaths,
      mode: profile.mode,
      model: profile.model,
      effort: profile.effort,
      sandbox: effectiveSandbox,
      dangerouslySkipPermissions: profile.dangerouslySkipPermissions,
      timeoutMs: effectiveTimeoutMs,
    });
    const stdinPayload = `${JSON.stringify({ event: "user", message: { content: String(task ?? "") } })}\n`;
    return { command: runner.command, args, stdinPayload };
  }

  let cliArgs = [];
  let stdinPayload = `${String(task ?? "")}\n`;

  if (profile.kind === "claude") {
    cliArgs = ["-p", "--verbose", "--output-format", "stream-json"];
    if (profile.dangerouslySkipPermissions) cliArgs.push("--dangerously-skip-permissions");
    if (profile.model) cliArgs.push("--model", profile.model);
    if (conversationId) cliArgs.push("--resume", conversationId);
    for (const dir of repoPaths) {
      if (dir) cliArgs.push("--add-dir", dir);
    }
    if (profile.extraArgs.length) cliArgs.push(...profile.extraArgs);
  } else if (profile.kind === "codex") {
    const autoFlags = profile.dangerouslySkipPermissions
      ? ["--dangerously-bypass-approvals-and-sandbox"]
      : ["--full-auto"];
    if (conversationId) {
      cliArgs = ["exec", "resume", "--json", ...autoFlags];
      if (profile.model) cliArgs.push("-m", profile.model);
      if (profile.extraArgs.length) cliArgs.push(...profile.extraArgs);
      cliArgs.push(conversationId, "-");
    } else {
      cliArgs = ["exec", "--json", ...autoFlags];
      if (profile.model) cliArgs.push("-m", profile.model);
      for (const dir of repoPaths) {
        if (dir) cliArgs.push("--add-dir", dir);
      }
      if (profile.extraArgs.length) cliArgs.push(...profile.extraArgs);
      cliArgs.push("-");
    }
  } else if (profile.kind === "gemini") {
    cliArgs = ["--output-format", "stream-json"];
    if (profile.dangerouslySkipPermissions) cliArgs.push("--yolo");
    if (profile.model) cliArgs.push("--model", profile.model);
    if (conversationId) cliArgs.push("--resume", conversationId);
    const validDirs = repoPaths.filter(Boolean);
    if (validDirs.length > 0) cliArgs.push("--include-directories", validDirs.join(","));
    if (profile.extraArgs.length) cliArgs.push(...profile.extraArgs);
    cliArgs.push("-p", "请阅读标准输入中的协同任务并按要求完成。");
  } else {
    // kind === "custom"
    const vars = {
      prompt: String(task ?? ""),
      promptFile: String(promptFile || ""),
      cwd: String(cwd || ""),
      repoDir: String(repoDir || repoPaths[0] || ""),
      scratchDir: String(scratchDir || ""),
      conversationId: String(conversationId || ""),
      sessionId: String(conversationId || ""),
      handoffId: String(handoffId || ""),
      userId: String(userId || ""),
    };
    const rawArgs = profile.args.length > 0 ? profile.args : profile.extraArgs;
    const usedPromptPlaceholder = rawArgs.some((a) => /\{\{\s*(?:prompt|promptFile)\s*\}\}/.test(a));
    cliArgs = rawArgs.map((a) => interpolateTemplateArg(a, vars));
    if (profile.args.length > 0 && profile.extraArgs.length > 0) {
      cliArgs.push(...profile.extraArgs.map((a) => interpolateTemplateArg(a, vars)));
    }
    const mode = profile.promptMode || "auto";
    if (mode === "arg") {
      if (!usedPromptPlaceholder) cliArgs.push(String(task ?? ""));
      stdinPayload = "";
    } else if (mode === "file" || mode === "none" || (mode === "auto" && usedPromptPlaceholder)) {
      stdinPayload = "";
    }
  }

  if (runner.kind === "launcher") {
    // 兼容通用代理包装器 `launcher -- <binary> <args...>`（非 agy 时显式带上目标 binary）
    const targetBin = runner.binary || DEFAULT_BINARIES[profile.kind] || profile.command;
    return {
      command: runner.command,
      args: ["--", targetBin, ...cliArgs],
      stdinPayload,
    };
  }

  return { command: runner.command, args: cliArgs, stdinPayload };
}

export function parseHarnessOutputLine(kind, line) {
  const rawStr = String(line ?? "");
  const trimmed = rawStr.trim();
  if (!trimmed) return null;

  if (kind === "agy") {
    const parsed = parseAgyEventLine(trimmed);
    return parsed ? normalizeAgyEvent(parsed) : null;
  }

  if (!trimmed.startsWith("{")) {
    return { type: "plain_line", line: rawStr };
  }

  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return { type: "plain_line", line: rawStr };
  }
  if (!obj || typeof obj !== "object") return { type: "plain_line", line: rawStr };

  const convCandidate = String(obj.conversation_id || obj.session_id || obj.thread_id || "").trim();

  if (kind === "claude") {
    if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
      const textChunk = obj.message.content
        .filter((c) => c && c.type === "text" && typeof c.text === "string")
        .map((c) => c.text)
        .join("");
      return { type: "text_delta", conversationId: convCandidate, delta: textChunk ? `${textChunk}\n` : "" };
    }
    if (obj.type === "result") {
      const isErr = Boolean(obj.is_error) || obj.subtype === "error_during_execution";
      return {
        type: "result",
        conversationId: convCandidate,
        status: isErr ? "ERROR" : "SUCCESS",
        response: typeof obj.result === "string" ? obj.result : "",
        error: isErr ? String(obj.result || obj.error || "Claude 执行失败") : "",
      };
    }
    if (convCandidate) return { type: "init", conversationId: convCandidate };
    return null;
  }

  if (kind === "codex") {
    if (obj.type === "thread.started" && obj.thread_id) {
      return { type: "init", conversationId: String(obj.thread_id) };
    }
    if (obj.type === "item.completed" && obj.item?.type === "agent_message" && typeof obj.item.text === "string") {
      return { type: "text_delta", conversationId: convCandidate, delta: `${obj.item.text}\n` };
    }
    if (obj.type === "turn.completed") {
      return { type: "result", conversationId: convCandidate, status: "SUCCESS", response: "", error: "" };
    }
    if (obj.type === "turn.failed" || obj.type === "error") {
      return {
        type: "result",
        conversationId: convCandidate,
        status: "ERROR",
        response: "",
        error: String(obj.error?.message || obj.message || "Codex 执行失败"),
      };
    }
    return null;
  }

  if (kind === "gemini") {
    if (obj.type === "init") {
      return { type: "init", conversationId: convCandidate };
    }
    if (obj.type === "message" && obj.role === "assistant" && typeof obj.content === "string") {
      return { type: "text_delta", conversationId: convCandidate, delta: obj.content };
    }
    if (obj.type === "result") {
      const isErr = obj.status === "error" || Boolean(obj.error);
      return {
        type: "result",
        conversationId: convCandidate,
        status: isErr ? "ERROR" : "SUCCESS",
        response: typeof obj.response === "string" ? obj.response : "",
        error: isErr ? String(obj.error?.message || obj.error || "Gemini CLI 执行失败") : "",
      };
    }
    return null;
  }

  // kind === "custom"
  if (obj.event === "init" || obj.event === "step_update" || obj.event === "result") {
    const agyEv = normalizeAgyEvent(obj);
    if (agyEv) return agyEv;
  }
  if (typeof obj.response === "string" || typeof obj.result === "string" || typeof obj.summary === "string") {
    const isErr = obj.status === "error" || obj.status === "failed" || obj.ok === false;
    return {
      type: "result",
      conversationId: convCandidate,
      status: isErr ? "ERROR" : "SUCCESS",
      response: String(obj.response ?? obj.result ?? ""),
      error: isErr ? String(obj.error || "Custom harness 执行失败") : "",
      structured: obj.summary && obj.status ? obj : null,
    };
  }
  return { type: "plain_line", conversationId: convCandidate, line: rawStr };
}

export async function checkHarnessRunner(config, harnessName = "") {
  const profile = resolveHarnessProfile(config, harnessName);
  if (profile.kind === "agy") {
    const agyScopedConfig = { ...config, agy: { ...(config?.agy || {}), ...profile } };
    const res = await checkAgyRunner(agyScopedConfig);
    return { ...res, profile };
  }
  const runner = resolveHarnessRunner(config, profile);
  if (runner.kind === "launcher") {
    try {
      const { stdout, stderr } = await execFileAsync(runner.command, ["--check"], { timeout: 30000 });
      const detail = `${stdout || ""}\n${stderr || ""}`.trim().split("\n").filter(Boolean).slice(-2).join(" | ");
      return { ok: true, runner, profile, detail: detail || "代理连通性检查通过" };
    } catch (err) {
      return { ok: false, runner, profile, detail: `${err.stdout || ""}\n${err.stderr || ""}`.trim() || err.message };
    }
  }
  if (profile.kind === "custom") {
    const exists = fs.existsSync(runner.command);
    return { ok: exists, runner, profile, detail: exists ? runner.command : `找不到 ${runner.command}` };
  }
  const res = spawnSync(runner.command, ["--version"], { encoding: "utf8", timeout: 15000 });
  const detail = (res.stdout || res.stderr || "").trim().split("\n")[0] || runner.command;
  return { ok: res.status === 0, runner, profile, detail };
}

function killTree(child, sig = "SIGTERM") {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    process.kill(-child.pid, sig);
  } catch {
    try {
      child.kill(sig);
    } catch {
      /* already exited */
    }
  }
}

export function runHarness({
  config,
  harness = "",
  cwd,
  task,
  promptFile = "",
  repoDir = "",
  scratchDir = "",
  handoffId = "",
  userId = "",
  conversationId = "",
  repoPaths = [],
  sandbox,
  extraEnv,
  signal,
  onEvent,
  logger,
  spawnImpl = nodeSpawn,
}) {
  const profile = resolveHarnessProfile(config, harness);
  if (profile.kind === "agy") {
    const agyScopedConfig = { ...config, agy: { ...(config?.agy || {}), ...profile } };
    return runAgy({
      config: agyScopedConfig,
      cwd,
      task,
      conversationId,
      repoPaths,
      mode: profile.mode,
      model: profile.model,
      effort: profile.effort,
      sandbox: typeof sandbox === "boolean" ? sandbox : profile.sandbox,
      dangerouslySkipPermissions: profile.dangerouslySkipPermissions,
      extraEnv: {
        AGY_BRIDGE_HARNESS: profile.name,
        AGY_BRIDGE_HARNESS_KIND: profile.kind,
        ...(extraEnv || {}),
      },
      signal,
      onEvent,
      logger,
      spawnImpl,
    });
  }

  const runner = resolveHarnessRunner(config, profile);
  const timeoutMs = Number(profile.timeoutMs) > 0 ? Number(profile.timeoutMs) : 0;
  const invocation = buildHarnessInvocation(config, profile, {
    runner,
    task,
    promptFile,
    cwd,
    repoDir,
    scratchDir,
    conversationId,
    handoffId,
    userId,
    repoPaths,
    sandbox,
    timeoutMs,
  });

  const envKey = ENV_BIN_KEYS[profile.kind];
  const env = {
    ...process.env,
    ...(envKey && runner.binary ? { [envKey]: runner.binary } : {}),
    ...(profile.env || {}),
    AGY_BRIDGE_HARNESS: profile.name,
    AGY_BRIDGE_HARNESS_KIND: profile.kind,
    ...(promptFile ? { AGY_BRIDGE_PROMPT_FILE: promptFile } : {}),
    ...(extraEnv || {}),
  };

  const startedAt = Date.now();
  const result = {
    ok: false,
    harness: profile.name,
    harnessKind: profile.kind,
    command: invocation.command,
    runnerKind: runner.kind,
    args: invocation.args,
    conversationId: conversationId || "",
    text: "",
    streamedText: "",
    structured: null,
    status: "",
    reason: null,
    exitCode: null,
    signal: null,
    timedOut: false,
    aborted: false,
    durationMs: 0,
    stderr: "",
    error: "",
    usage: null,
  };

  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(invocation.command, invocation.args, {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (err) {
      result.error = err?.message || String(err);
      result.durationMs = Date.now() - startedAt;
      resolve(result);
      return;
    }

    let stderrTail = "";
    const plainLines = [];
    let settled = false;
    let timer = null;
    let inlineStructured = null;

    const finish = (extra = {}) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener?.("abort", onAbort);
      result.durationMs = Date.now() - startedAt;
      result.stderr = stderrTail.slice(-8000);
      Object.assign(result, extra);
      resolve(result);
    };

    const onAbort = () => {
      result.aborted = true;
      killTree(child, "SIGTERM");
      setTimeout(() => killTree(child, "SIGKILL"), 4000).unref?.();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        result.timedOut = true;
        logger?.warn?.(`Harness (${profile.name}) 执行超时（${timeoutMs}ms），终止进程组`);
        killTree(child, "SIGTERM");
        setTimeout(() => killTree(child, "SIGKILL"), 4000).unref?.();
      }, timeoutMs + 5000);
      timer.unref?.();
    }

    child.on("error", (err) => {
      result.error = err?.message || String(err);
      finish({ ok: false });
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-16000);
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const event = parseHarnessOutputLine(profile.kind, line);
      if (!event) return;
      if (event.conversationId) result.conversationId = event.conversationId;
      if (event.type === "plain_line") {
        plainLines.push(event.line);
        return;
      }
      if (event.type === "text_delta" && event.delta) {
        result.streamedText += event.delta;
      }
      if (event.type === "result") {
        result.status = event.status;
        if (event.response) result.text = event.response;
        if (event.error) result.error = event.error;
        if (event.structured) inlineStructured = event.structured;
      }
      try {
        onEvent?.(event);
      } catch {
        /* ignore callback error */
      }
    });

    child.on("close", (code, sig) => {
      rl.close();
      result.exitCode = code;
      result.signal = sig;
      if (!result.text) {
        result.text = result.streamedText || plainLines.join("\n");
      }
      result.structured = extractStructuredResult(result.text) || inlineStructured;

      if (result.timedOut) {
        result.reason = { kind: "timeout" };
        result.error = result.error || `Harness (${profile.name}) 执行达到超时上限（${Math.round(timeoutMs / 1000)}s）`;
      } else if (result.aborted) {
        result.reason = { kind: "aborted" };
      } else if (code === 0 && result.status !== "ERROR") {
        result.reason = { kind: "completed" };
      } else {
        result.reason = {
          kind: "error",
          error: {
            code: result.status || `EXIT_${code ?? "NULL"}`,
            message:
              result.error ||
              stderrTail.split("\n").filter(Boolean).slice(-2).join(" | ") ||
              `Harness (${profile.name}) 退出码 ${code}`,
          },
        };
        if (!result.error) result.error = result.reason.error.message;
      }

      result.ok =
        code === 0 &&
        result.reason?.kind === "completed" &&
        (Boolean(result.text.trim()) || Boolean(result.structured));
      finish();
    });

    child.stdin.on("error", () => {});
    if (invocation.stdinPayload) {
      child.stdin.end(invocation.stdinPayload);
    } else {
      child.stdin.end();
    }
  });
}
