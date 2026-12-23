#!/usr/bin/env node
/**
 * Antigravity CLI (agy) 云地协同 PreToolUse 安全护栏钩子。
 *
 * 挂载于 `~/.agy-bridge/workspaces/<projectId>/.agents/hooks.json`，不侵入业务仓库。
 * 规则：
 * - 阻断会阻塞无头执行的交互/定时器工具；
 * - 严禁读写凭据与密钥目录（~/.agy-bridge, ~/.ssh, ~/.aws, ~/.gnupg 等及 AGY_BRIDGE_GUARD_DENY）；
 * - 严禁导出敏感环境变量；
 * - 写文件限制在目标仓库（或临时 worktree）与本次 run 的 scratch 目录；
 * - 禁止破坏性系统级控制命令与强制推送（git push --force）；
 * - 当 AGY_BRIDGE_ALLOW_PUSH !== "1" 时禁止 git push。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const WRITE_TOOLS = new Set([
  "write_to_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "edit_file",
  "edit",
  "sed_file",
  "apply_patch",
  "multi_edit",
  "notebook_edit",
  "create_file",
  "delete_file",
  "generate_image",
  // Claude Code / Gemini CLI / Generic Agent tool aliases
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "WriteFile",
  "Replace",
]);

const ALWAYS_BLOCKED_TOOLS = new Set([
  "ask_question",
  "ask_user_question",
  "ask_permission",
  "ask_custom_permission",
  "schedule",
  "schedule_create",
  "schedule_edit",
  "delete_knowledge",
  // Claude Code / Generic interactive tools
  "AskUserQuestion",
]);

const READ_TOOLS = new Set([
  "view_file",
  "read_file",
  "list_dir",
  "grep_search",
  "find_by_name",
  "view_file_outline",
  "view_code_item",
  "read",
  "grep",
  "glob",
  "ls",
  // Claude Code / Gemini CLI tool aliases
  "Read",
  "Glob",
  "Grep",
  "LS",
  "ReadFile",
]);

const PATH_ARG_KEYS = [
  "AbsolutePath",
  "Path",
  "TargetFile",
  "DirectoryPath",
  "SearchPath",
  "SearchDirectory",
  "Cwd",
  "file_path",
  "notebook_path",
  "path",
  "dir",
  "directory",
  "cwd",
  "root",
];

const DANGEROUS_COMMAND =
  /(^|[\s;&|])(osascript|open|defaults|launchctl|crontab|at|systemsetup|networksetup|spctl|csrutil)\b/;

const FORCE_PUSH_COMMAND = /\bgit\s+push\b[^\n;|&]*(?:--force(?:-with-lease)?|-f\b|--mirror\b)/;
const PLAIN_PUSH_COMMAND = /\bgit\s+push\b/;
const DESTRUCTIVE_RM = /\brm\s+[^\n;|&]*-(?:r|f|rf|fr)\s+(?:\/|~\/?|\$HOME\/?)(?:\s|$|[;|&])/;

function parseList(value) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
  } catch {
    return String(value)
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
}

function resolveRealPathSafe(absPath) {
  const parts = [];
  let cur = absPath;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return parts.length > 0 ? path.join(real, ...parts.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return absPath;
      parts.push(path.basename(cur));
      cur = parent;
    }
  }
}

function normalizePath(p, baseCwd) {
  const expanded = String(p)
    .replace(/^\$HOME(?=$|\/)/, os.homedir())
    .replace(/^\$\{HOME\}(?=$|\/)/, os.homedir())
    .replace(/^~(?=$|\/)/, os.homedir());
  return resolveRealPathSafe(path.resolve(baseCwd || process.cwd(), expanded));
}

function isUnder(target, root) {
  const resolvedRoot = resolveRealPathSafe(path.resolve(root));
  return target === resolvedRoot || target.startsWith(`${resolvedRoot}${path.sep}`);
}

const BUILTIN_PROTECTED_PATHS = [
  "~/.agy-bridge",
  "~/.ssh",
  "~/.aws",
  "~/.gnupg",
  "~/.codex",
  "~/Library/LaunchAgents",
  "/Library/LaunchAgents",
  "/Library/LaunchDaemons",
  "~/.zshrc",
  "~/.zprofile",
  "~/.zshenv",
  "~/.bashrc",
  "~/.bash_profile",
  "~/.gitconfig",
];

const SENSITIVE_BASENAME_RE =
  /^(?:secret\.env|proxy\.env|users\.json|current_user(?:\..*|[_-].*)?|\.credentials|\.netrc)$/i;

export function evaluateToolCall(payload, env = process.env) {
  const toolCall = payload?.toolCall || {};
  const tool = String(toolCall.name || payload?.tool_name || payload?.toolName || "").trim();
  const rawArgs = toolCall.args ?? payload?.tool_input ?? payload?.toolInput ?? {};
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
  const baseCwd = payload?.cwd || process.cwd();

  if (!tool) return { decision: "allow" };

  if (ALWAYS_BLOCKED_TOOLS.has(tool)) {
    return {
      decision: "deny",
      reason: `无头协同会话禁用了 \`${tool}\`：请在结构化结果中直接说明所需决策或阻塞点，禁止阻塞等待确认`,
    };
  }

  const writeRoots = parseList(env.AGY_BRIDGE_GUARD_WRITE_ROOTS).map((p) => normalizePath(p, baseCwd));
  const deniedRoots = [...BUILTIN_PROTECTED_PATHS, ...parseList(env.AGY_BRIDGE_GUARD_DENY)].map((p) =>
    normalizePath(p, baseCwd),
  );
  const allowPush = env.AGY_BRIDGE_ALLOW_PUSH === "1";

  const deniedHit = (target) => deniedRoots.find((root) => isUnder(target, root));
  const allowedWrite = (target) => writeRoots.some((root) => isUnder(target, root));

  const checkDeniedOnly = (raw) => {
    if (typeof raw !== "string" || !raw.trim()) return null;
    if (/[*?]/.test(raw) && !raw.includes("/")) return null;
    const target = normalizePath(raw, baseCwd);
    if (SENSITIVE_BASENAME_RE.test(path.basename(target))) {
      return `安全护栏：禁止读取或篡改桥接密钥与敏感凭据文件 \`${path.basename(target)}\``;
    }
    const blocked = deniedHit(target);
    if (blocked) return `安全护栏：禁止访问敏感路径 \`${blocked}\``;
    return null;
  };

  const checkWritePath = (raw) => {
    if (typeof raw !== "string" || !raw.trim()) return null;
    const target = normalizePath(raw, baseCwd);
    if (SENSITIVE_BASENAME_RE.test(path.basename(target))) {
      return `安全护栏：禁止写入或篡改桥接密钥与敏感凭据文件 \`${path.basename(target)}\``;
    }
    const blocked = deniedHit(target);
    if (blocked) return `安全护栏：禁止写入敏感路径 \`${blocked}\``;
    if (writeRoots.length > 0 && !allowedWrite(target)) {
      return `安全护栏：写操作仅限目标项目目录与本次运行 scratch 目录，禁止写入 \`${target}\``;
    }
    return null;
  };

  // 1. 写/编辑类工具
  if (WRITE_TOOLS.has(tool)) {
    for (const key of PATH_ARG_KEYS) {
      const err = checkWritePath(args[key]);
      if (err) return { decision: "deny", reason: err };
    }
    return { decision: "allow" };
  }

  // 2. 终端命令工具
  if (
    tool === "run_command" ||
    tool === "bash" ||
    tool === "pwsh" ||
    tool === "Bash" ||
    tool === "run_shell_command" ||
    tool === "Shell"
  ) {
    const command = String(args.CommandLine || args.command || args.script || "");
    if (!command.trim()) return { decision: "allow" };

    if (/(^|[;&|]\s*)(env|printenv|export\s+-p)(\s|$)/.test(command)) {
      return { decision: "deny", reason: "安全护栏：禁止导出环境变量（可能包含代理或鉴权密钥）" };
    }
    if (/\$(?:AGY_BRIDGE_SECRET|BRIDGE_SECRET|AGY_BRIDGE_USER_KEY|PROXY_PASS|PROXY_USER|AWS_SECRET_ACCESS_KEY|GITHUB_TOKEN|GH_TOKEN|OPENAI_API_KEY|GEMINI_API_KEY|ANTHROPIC_API_KEY)\b/.test(command)) {
      return { decision: "deny", reason: "安全护栏：禁止通过敏感环境变量访问密钥" };
    }
    if (/(^|[\s/"'=])(?:\.(ssh|aws|gnupg|kube|docker|codex|agy-bridge|zshrc|zprofile|zshenv|bashrc|gitconfig)|LaunchAgents|LaunchDaemons)(\/|\s|["';|&]|$)/.test(command)) {
      return { decision: "deny", reason: "安全护栏：禁止访问凭据、启动项或网关配置目录" };
    }
    if (/(?:^|[\s/"'=])(?:[^/\s"']+\/)*(?:secret\.env|proxy\.env|users\.json|current_user[^\s"'`;|&]*|\.credentials|\.netrc)(?:[\s"'`;|&]|$)/i.test(command)) {
      return { decision: "deny", reason: "安全护栏：禁止读取代理凭据、用户密钥或鉴权配置文件" };
    }

    if (args.Cwd) {
      const cwdErr = checkDeniedOnly(args.Cwd);
      if (cwdErr) return { decision: "deny", reason: cwdErr };
    }

    const tokens = command.match(/(?:^|[\s"'=:(])((?:\/|~\/|\$HOME\/|\$\{HOME\}\/)[^\s"'`;|&)]+)/g) || [];
    for (const token of tokens) {
      const raw = token.replace(/^[\s"'=:(]/, "");
      const err = checkDeniedOnly(raw);
      if (err) return { decision: "deny", reason: err };
    }

    if (DANGEROUS_COMMAND.test(command)) {
      return { decision: "deny", reason: "安全护栏：禁止调用系统级控制命令（osascript/launchctl/defaults 等）" };
    }
    if (DESTRUCTIVE_RM.test(command)) {
      return { decision: "deny", reason: "安全护栏：禁止执行高危根目录删除命令" };
    }
    if (FORCE_PUSH_COMMAND.test(command)) {
      return { decision: "deny", reason: "安全护栏：禁止执行强制推送（git push --force / -f / --mirror）" };
    }
    if (!allowPush && PLAIN_PUSH_COMMAND.test(command)) {
      return { decision: "deny", reason: "安全护栏：当前项目配置 allowGitPush=false，禁止执行 git push" };
    }

    return { decision: "allow" };
  }

  // 3. 读类工具
  if (READ_TOOLS.has(tool)) {
    for (const key of PATH_ARG_KEYS) {
      const err = checkDeniedOnly(args[key]);
      if (err) return { decision: "deny", reason: err };
    }
    return { decision: "allow" };
  }

  return { decision: "allow" };
}

async function main() {
  const formatIdx = process.argv.indexOf("--format");
  const outFormat = formatIdx !== -1 && process.argv[formatIdx + 1] ? process.argv[formatIdx + 1] : "agy";

  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  let payload = {};
  if (raw) {
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = {};
    }
  }
  const decision = evaluateToolCall(payload, process.env);
  if (outFormat === "claude") {
    if (decision.decision === "deny") {
      process.stderr.write(`${decision.reason || "Blocked by agy-bridge-guard"}\n`);
      process.exit(2);
    }
    process.stdout.write("{}\n");
    return;
  }
  process.stdout.write(`${JSON.stringify(decision)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    process.stdout.write(`${JSON.stringify({ decision: "deny", reason: `护栏执行异常：${err?.message || err}` })}\n`);
  });
}
