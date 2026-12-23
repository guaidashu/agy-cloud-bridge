import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_CONFIG } from "./defaults.js";
import {
  ensureDir,
  expandPath,
  matchesGlob,
  normalizeGitRemote,
  readJson,
  writeFileAtomic,
  writeJsonAtomic,
} from "./util.js";

export const CONFIG_FILENAME = "config.json";
export const SECRET_FILENAME = "secret.env";
export const DEFAULT_LOCAL_MARKER = ".agy-local";

export function normalizeLocalMarkerFile(value) {
  const raw = String(value ?? "").trim().replace(/\\/g, "/");
  if (!raw) return DEFAULT_LOCAL_MARKER;
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw) || raw.startsWith("~")) {
    throw new Error('localMarkerFile 不合法：不能包含 ".." 或绝对路径');
  }
  let cleaned = raw.replace(/^(\.\/)+/, "").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!cleaned || cleaned === ".") return DEFAULT_LOCAL_MARKER;
  const segments = cleaned.split("/").filter(Boolean);
  if (segments.includes("..")) {
    throw new Error('localMarkerFile 不合法：不能包含 ".." 或绝对路径');
  }
  return segments.join("/");
}

export function resolveHome(explicit) {
  return expandPath(explicit || process.env.AGY_BRIDGE_HOME || "~/.agy-bridge");
}

export function configPath(home) {
  return path.join(home, CONFIG_FILENAME);
}

export function secretPath(home) {
  return path.join(home, SECRET_FILENAME);
}

function mergeSection(defaults, value) {
  if (value === undefined || value === null) return structuredClone(defaults);
  if (Array.isArray(defaults)) return Array.isArray(value) ? value : structuredClone(defaults);
  if (typeof defaults !== "object") return value;
  const merged = structuredClone(defaults);
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue;
    merged[key] = key in merged ? mergeSection(merged[key], item) : item;
  }
  return merged;
}

export function generateProjectToken() {
  return `proj_${crypto.randomBytes(24).toString("hex")}`;
}

export function generateUserKey() {
  return `usr_${crypto.randomBytes(24).toString("hex")}`;
}

export const USER_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
export const HARNESS_NAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
export const VALID_HARNESS_KINDS = new Set(["agy", "claude", "codex", "gemini", "custom"]);

export function normalizeUserId(raw) {
  const cleaned = String(raw ?? "").trim();
  if (!cleaned || !USER_ID_REGEX.test(cleaned) || cleaned.includes("..")) {
    throw new Error(`userId 不合法（仅允许 1-64 位字母、数字、._@-，且不能含 ..）：${raw}`);
  }
  return cleaned;
}

export function normalizeHarnessProfile(name, profile = {}) {
  const cleanName = String(name || "").trim();
  const inferredKind = VALID_HARNESS_KINDS.has(cleanName.toLowerCase()) ? cleanName.toLowerCase() : "custom";
  const kind = String(profile?.kind || inferredKind).trim().toLowerCase();
  return {
    kind,
    launcher: String(profile?.launcher || "").trim(),
    requireProxy: Boolean(profile?.requireProxy),
    binary: String(profile?.binary || "").trim(),
    command: String(profile?.command || "").trim(),
    model: String(profile?.model || "").trim(),
    effort: String(profile?.effort || "").trim(),
    mode: String(profile?.mode || "").trim(),
    sandbox: typeof profile?.sandbox === "boolean" ? profile.sandbox : false,
    dangerouslySkipPermissions:
      typeof profile?.dangerouslySkipPermissions === "boolean" ? profile.dangerouslySkipPermissions : true,
    timeoutMs: Number(profile?.timeoutMs) > 0 ? Number(profile.timeoutMs) : 15 * 60 * 1000,
    promptMode: String(profile?.promptMode || "auto").trim(),
    args: Array.isArray(profile?.args) ? profile.args.map(String) : [],
    extraArgs: Array.isArray(profile?.extraArgs) ? profile.extraArgs.map(String) : [],
    env: profile?.env && typeof profile.env === "object" ? { ...profile.env } : {},
  };
}

export function normalizeUser(user = {}, fallbackId = "") {
  const id = String(user?.id || fallbackId || "").trim();
  return {
    id,
    name: String(user?.name || user?.displayName || id).trim(),
    key: String(user?.key || user?.userKey || user?.signingKey || "").trim(),
    enabled: user?.enabled !== false,
    role: user?.role === "admin" ? "admin" : "member",
    allowedProjects:
      Array.isArray(user?.allowedProjects) && user.allowedProjects.length > 0
        ? user.allowedProjects.map(String).filter(Boolean)
        : ["*"],
    allowedHarnesses: Array.isArray(user?.allowedHarnesses) ? user.allowedHarnesses.map(String).filter(Boolean) : [],
    defaultHarness: String(user?.defaultHarness || user?.harness || "").trim(),
    createdAt: String(user?.createdAt || new Date().toISOString()),
    updatedAt: String(user?.updatedAt || new Date().toISOString()),
  };
}

export const VALID_DIRTY_POLICIES = new Set(["safe-block", "auto-stash", "worktree"]);

export function normalizeDirtyPolicy(value, fallback = "safe-block") {
  const raw = String(value ?? "").trim().toLowerCase();
  if (!raw) return VALID_DIRTY_POLICIES.has(fallback) ? fallback : "safe-block";
  if (raw === "worktree") return "worktree";
  if (raw === "auto-stash" || raw === "autostash" || raw === "off" || raw === "none" || raw === "false" || raw === "ignore") {
    return "auto-stash";
  }
  if (raw === "safe-block") return "safe-block";
  return raw;
}

export function normalizeProject(project = {}, defaultDirtyPolicy = "safe-block") {
  return {
    id: String(project.id || "").trim(),
    name: String(project.name || project.id || "").trim(),
    group: slugify(project.group || ""),
    repoPath: project.repoPath ? expandPath(project.repoPath) : "",
    remoteMatch: String(project.remoteMatch || "").trim(),
    token: String(project.token || "").trim(),
    allowedBranches:
      Array.isArray(project.allowedBranches) && project.allowedBranches.length > 0
        ? project.allowedBranches.map(String).filter(Boolean)
        : ["main", "feat/*", "collab/*"],
    defaultChannel: project.defaultChannel === "git-ref" ? "git-ref" : "http",
    dirtyPolicy: normalizeDirtyPolicy(project.dirtyPolicy, defaultDirtyPolicy),
    allowGitPush: project.allowGitPush !== false,
    sandbox: typeof project.sandbox === "boolean" ? project.sandbox : null,
    harness: String(project.harness || "").trim(),
    allowedHarnesses: Array.isArray(project.allowedHarnesses)
      ? project.allowedHarnesses.map(String).filter(Boolean)
      : [],
    requireUserAuth: Boolean(project.requireUserAuth),
    allowedUsers: Array.isArray(project.allowedUsers) ? project.allowedUsers.map(String).filter(Boolean) : [],
    maxRounds: Math.max(1, Number(project.maxRounds) || 5),
    fastPaths: Array.isArray(project.fastPaths) ? project.fastPaths.map(String).filter(Boolean) : [],
    localMarkerFile: normalizeLocalMarkerFile(project.localMarkerFile),
    localContext: String(project.localContext || ""),
    extraReadRoots: Array.isArray(project.extraReadRoots) ? project.extraReadRoots.map(String).filter(Boolean) : [],
    gitEnv: project.gitEnv && typeof project.gitEnv === "object" ? project.gitEnv : {},
  };
}

export function normalizeConfig(raw = {}) {
  const merged = mergeSection(DEFAULT_CONFIG, raw);
  const envDirtyPolicy = process.env.AGY_BRIDGE_DEFAULT_DIRTY_POLICY;
  const defaultDirtyPolicy = normalizeDirtyPolicy(
    envDirtyPolicy !== undefined && String(envDirtyPolicy).trim() !== ""
      ? envDirtyPolicy
      : merged.runtime?.defaultDirtyPolicy,
    "safe-block",
  );
  merged.runtime.defaultDirtyPolicy = defaultDirtyPolicy;

  const rawHarnesses = raw?.harnesses && typeof raw.harnesses === "object" ? raw.harnesses : {};
  const normalizedProfiles = {};
  if (rawHarnesses.profiles && typeof rawHarnesses.profiles === "object") {
    for (const [hName, hVal] of Object.entries(rawHarnesses.profiles)) {
      const cleanHName = String(hName || "").trim();
      if (!cleanHName) continue;
      normalizedProfiles[cleanHName] = normalizeHarnessProfile(cleanHName, hVal);
    }
  }
  merged.harnesses = {
    default: String(rawHarnesses.default || merged.harnesses?.default || "agy").trim() || "agy",
    profiles: normalizedProfiles,
  };

  const normalizedUsers = {};
  if (Array.isArray(raw?.users)) {
    for (const item of raw.users) {
      if (!item?.id) continue;
      const u = normalizeUser(item, item.id);
      normalizedUsers[u.id] = u;
    }
  } else if (raw?.users && typeof raw.users === "object") {
    for (const [uKey, uVal] of Object.entries(raw.users)) {
      if (!uVal || typeof uVal !== "object") continue;
      const u = normalizeUser(uVal, uKey);
      if (u.id) normalizedUsers[u.id] = u;
    }
  }
  merged.users = normalizedUsers;

  merged.projects = Array.isArray(merged.projects)
    ? merged.projects.map((p) => normalizeProject(p, defaultDirtyPolicy))
    : [];
  return merged;
}

export function parseSecretEnv(content, varName = "AGY_BRIDGE_SECRET") {
  for (const line of String(content || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Z0-9_]+)\s*=\s*["']?([^"'\s#]+)["']?/.exec(trimmed);
    if (match && match[1] === varName) {
      return match[2];
    }
  }
  return "";
}

export function loadSecret({ home, config } = {}) {
  const dir = resolveHome(home || config?.runtime?.home);
  const envName = config?.server?.secretEnv || "AGY_BRIDGE_SECRET";
  if (process.env[envName] && process.env[envName].trim()) {
    return process.env[envName].trim();
  }
  try {
    const raw = fs.readFileSync(secretPath(dir), "utf8");
    return parseSecretEnv(raw, envName);
  } catch {
    return "";
  }
}

export async function initBridge({ home, force = false } = {}) {
  const dir = resolveHome(home);
  await ensureDir(dir, 0o700);
  await ensureDir(path.join(dir, "logs"));
  await ensureDir(path.join(dir, "runs"));
  await ensureDir(path.join(dir, "workspaces"));
  await ensureDir(path.join(dir, "worktrees"));

  const secFile = secretPath(dir);
  let secretCreated = false;
  if (force || !fs.existsSync(secFile)) {
    const generated = crypto.randomBytes(32).toString("hex");
    await writeFileAtomic(secFile, `AGY_BRIDGE_SECRET=${generated}\n`, 0o600);
    secretCreated = true;
  } else {
    await fs.promises.chmod(secFile, 0o600).catch(() => {});
  }

  const cfgFile = configPath(dir);
  let configCreated = false;
  let config;
  if (!force) {
    const existing = await readJson(cfgFile, null).catch(() => null);
    if (existing) {
      config = normalizeConfig(existing);
    }
  }
  if (!config) {
    config = normalizeConfig({
      ...structuredClone(DEFAULT_CONFIG),
      runtime: { ...DEFAULT_CONFIG.runtime, home: dir },
    });
    await writeJsonAtomic(cfgFile, config, 0o600);
    configCreated = true;
  } else {
    await fs.promises.chmod(cfgFile, 0o600).catch(() => {});
  }

  return { home: dir, configFile: cfgFile, secretFile: secFile, configCreated, secretCreated, config };
}

export async function loadConfig({ home } = {}) {
  const dir = resolveHome(home);
  const file = configPath(dir);
  const raw = await readJson(file, null);
  if (!raw) {
    const err = new Error(`配置文件不存在：${file}\n请先执行：node src/cli.js init`);
    err.code = "CONFIG_MISSING";
    throw err;
  }
  const config = normalizeConfig(raw);
  config.runtime.home = dir;
  return { home: dir, file, config };
}

export async function saveConfig(config, home) {
  const dir = resolveHome(home || config.runtime?.home);
  await writeJsonAtomic(configPath(dir), normalizeConfig(config), 0o600);
}

export function slugify(input) {
  return String(input ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

export function isBranchAllowed(branch, allowedBranches = ["main"]) {
  const b = String(branch || "").trim();
  if (!b) return false;
  return allowedBranches.some((pat) => matchesGlob(b, pat));
}

export function findProject(config, { projectId, repoUrl } = {}) {
  const list = Array.isArray(config?.projects) ? config.projects : [];
  if (projectId) {
    const needle = String(projectId).trim().toLowerCase();
    const byId = list.find((p) => p.id.toLowerCase() === needle || p.name.toLowerCase() === needle);
    if (byId) return byId;
  }
  if (repoUrl) {
    const normTarget = normalizeGitRemote(repoUrl);
    if (normTarget) {
      const byRemote = list.find((p) => {
        if (!p.remoteMatch) return false;
        const normPat = normalizeGitRemote(p.remoteMatch);
        if (!normPat) return false;
        return normTarget === normPat || normTarget.endsWith(`/${normPat}`) || normPat.endsWith(`/${normTarget}`);
      });
      if (byRemote) return byRemote;
    }
  }
  return null;
}

export function findGroupPeers(config, primaryProject) {
  const g = String(primaryProject?.group || "").trim();
  if (!g) return [];
  return (Array.isArray(config?.projects) ? config.projects : []).filter(
    (p) => p.id !== primaryProject.id && String(p.group || "").trim() === g,
  );
}

export function canAccessPeerProject(scopedProject, targetProject) {
  if (!scopedProject || !targetProject) return false;
  if (scopedProject.id === targetProject.id) return true;
  const g = String(scopedProject.group || "").trim();
  return Boolean(g) && g === String(targetProject.group || "").trim();
}

export function addProject(config, input) {
  const id = slugify(input.id || path.basename(input.repoPath || ""));
  if (!id) throw new Error("项目 id 不能为空");
  if (config.projects.some((p) => p.id.toLowerCase() === id)) {
    throw new Error(`项目已存在：${id}`);
  }
  const repoPath = expandPath(input.repoPath || "");
  if (!repoPath || !path.isAbsolute(repoPath)) {
    throw new Error("repoPath 必须是有效的本地绝对路径");
  }
  const defaultDirty = config?.runtime?.defaultDirtyPolicy || "safe-block";
  const project = normalizeProject(
    {
      ...input,
      id,
      name: input.name || id,
      repoPath,
      token: input.token || generateProjectToken(),
    },
    defaultDirty,
  );
  config.projects.push(project);
  return project;
}

export function rotateProjectToken(config, id) {
  const project = findProject(config, { projectId: id });
  if (!project) throw new Error(`项目不存在：${id}`);
  project.token = generateProjectToken();
  return project;
}

export function removeProject(config, id) {
  const needle = String(id || "").trim().toLowerCase();
  const idx = config.projects.findIndex((p) => p.id.toLowerCase() === needle);
  if (idx === -1) throw new Error(`项目不存在：${id}`);
  const [removed] = config.projects.splice(idx, 1);
  return removed;
}

export function findUser(config, userId) {
  const raw = String(userId || "").trim();
  if (!raw) return null;
  const users = config?.users && typeof config.users === "object" ? config.users : {};
  if (users[raw]) return users[raw];
  const needle = raw.toLowerCase();
  for (const [k, u] of Object.entries(users)) {
    if (k.toLowerCase() === needle || String(u?.id || "").toLowerCase() === needle) {
      return u;
    }
  }
  return null;
}

export function addUser(config, input = {}) {
  const id = normalizeUserId(input.id || input.userId);
  if (!config.users || typeof config.users !== "object") config.users = {};
  const existing = findUser(config, id);
  if (existing && !input.upsert) {
    throw new Error(`用户已存在：${id}`);
  }
  const now = new Date().toISOString();
  const user = normalizeUser(
    {
      ...(existing || {}),
      ...input,
      id,
      key: String(input.key || existing?.key || generateUserKey()).trim(),
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    },
    id,
  );
  config.users[id] = user;
  return user;
}

export function rotateUserKey(config, userId) {
  const user = findUser(config, userId);
  if (!user) throw new Error(`用户不存在：${userId}`);
  user.key = generateUserKey();
  user.updatedAt = new Date().toISOString();
  return user;
}

export function removeUser(config, userId) {
  const user = findUser(config, userId);
  if (!user) throw new Error(`用户不存在：${userId}`);
  delete config.users[user.id];
  return user;
}

export function canUserAccessProject(user, project) {
  if (!user || user.enabled === false || !project) return false;
  if (user.role === "admin") return true;

  if (Array.isArray(project.allowedUsers) && project.allowedUsers.length > 0) {
    const uLower = String(user.id || "").toLowerCase();
    const inProjList = project.allowedUsers.some((entry) => {
      const e = String(entry || "").trim().toLowerCase();
      return e === "*" || e === uLower;
    });
    if (!inProjList) return false;
  }

  const allowed = Array.isArray(user.allowedProjects) && user.allowedProjects.length > 0 ? user.allowedProjects : ["*"];
  const pIdLower = String(project.id || "").toLowerCase();
  const pGroupLower = String(project.group || "").toLowerCase();
  return allowed.some((entry) => {
    const e = String(entry || "").trim().toLowerCase();
    if (!e) return false;
    if (e === "*" || e === pIdLower) return true;
    if (pGroupLower && e === `group:${pGroupLower}`) return true;
    return matchesGlob(pIdLower, e);
  });
}

export function canUserUseHarness(user, project, harnessName) {
  const target = String(harnessName || "agy").trim().toLowerCase();
  if (Array.isArray(project?.allowedHarnesses) && project.allowedHarnesses.length > 0) {
    const okProj = project.allowedHarnesses.some((h) => {
      const norm = String(h || "").trim().toLowerCase();
      return norm === "*" || norm === target;
    });
    if (!okProj) return false;
  }
  if (user && user.role !== "admin" && Array.isArray(user.allowedHarnesses) && user.allowedHarnesses.length > 0) {
    const okUser = user.allowedHarnesses.some((h) => {
      const norm = String(h || "").trim().toLowerCase();
      return norm === "*" || norm === target;
    });
    if (!okUser) return false;
  }
  return true;
}

export function addHarnessProfile(config, name, input = {}) {
  const cleanName = String(name || "").trim();
  if (!cleanName || !HARNESS_NAME_REGEX.test(cleanName)) {
    throw new Error(`Harness 名称不合法（仅允许 1-48 位字母、数字、._-）：${name}`);
  }
  if (!config.harnesses || typeof config.harnesses !== "object") {
    config.harnesses = { default: "agy", profiles: {} };
  }
  if (!config.harnesses.profiles || typeof config.harnesses.profiles !== "object") {
    config.harnesses.profiles = {};
  }
  const profile = normalizeHarnessProfile(cleanName, input);
  if (!VALID_HARNESS_KINDS.has(profile.kind)) {
    throw new Error(`不支持的 Harness kind: ${profile.kind}（可选：agy | claude | codex | gemini | custom）`);
  }
  if (profile.kind === "custom" && !profile.command && !profile.binary) {
    throw new Error(`自定义 Harness "${cleanName}" (kind=custom) 必须指定 --command 或 --binary`);
  }
  config.harnesses.profiles[cleanName] = profile;
  return { name: cleanName, ...profile };
}

export function removeHarnessProfile(config, name) {
  const cleanName = String(name || "").trim();
  const profiles = config?.harnesses?.profiles || {};
  if (!profiles[cleanName]) {
    throw new Error(`未找到已登记的 Harness 配置：${cleanName}`);
  }
  const removed = profiles[cleanName];
  delete profiles[cleanName];
  if (config.harnesses.default === cleanName) {
    config.harnesses.default = "agy";
  }
  return { name: cleanName, ...removed };
}

const VALID_EFFORTS = new Set(["", "low", "medium", "high", "xhigh", "max"]);
const VALID_MODES = new Set(["", "plan", "accept-edits", "auto"]);

export function validateConfig(config) {
  const errors = [];
  const warnings = [];
  if (!config?.server?.port || Number(config.server.port) <= 0 || Number(config.server.port) > 65535) {
    errors.push(`server.port 不合法：${config?.server?.port}`);
  }
  if (config?.agy?.requireProxy === true && !config?.agy?.launcher) {
    errors.push("已开启 agy.requireProxy=true 但未配置 agy.launcher（必须提供出口代理启动器脚本路径）");
  }
  if (!VALID_EFFORTS.has(config?.agy?.effort || "")) {
    errors.push(`agy.effort 不合法：${config?.agy?.effort}`);
  }
  if (!VALID_MODES.has(config?.agy?.mode || "")) {
    errors.push(`agy.mode 不合法：${config?.agy?.mode}`);
  }
  const rootDirty = config?.runtime?.defaultDirtyPolicy || "safe-block";
  if (!VALID_DIRTY_POLICIES.has(rootDirty)) {
    errors.push(`runtime.defaultDirtyPolicy 只能是 safe-block、auto-stash 或 worktree（当前：${rootDirty}）`);
  }
  for (const [hName, hProf] of Object.entries(config?.harnesses?.profiles || {})) {
    if (!HARNESS_NAME_REGEX.test(hName)) {
      errors.push(`harnesses.profiles 名称不合法：${hName}`);
    }
    if (!VALID_HARNESS_KINDS.has(hProf?.kind)) {
      errors.push(`Harness ${hName} 的 kind 不合法：${hProf?.kind}`);
    }
    if (hProf?.requireProxy === true && !hProf?.launcher) {
      errors.push(`Harness ${hName} 开启了 requireProxy=true 但未配置 launcher`);
    }
    if (hProf?.kind === "custom" && !hProf?.command && !hProf?.binary) {
      errors.push(`Harness ${hName} (kind=custom) 缺少 command 或 binary`);
    }
  }
  for (const [uKey, uVal] of Object.entries(config?.users || {})) {
    const uid = uVal?.id || uKey;
    if (!USER_ID_REGEX.test(uid) || uid.includes("..")) {
      errors.push(`用户 id 不合法：${uid}`);
    }
    if (uVal?.enabled !== false && (!uVal?.key || String(uVal.key).length < 16)) {
      errors.push(`用户 ${uid} 的签名密钥长度不足（至少 16 字符）`);
    }
  }
  const ids = new Set();
  for (const p of config.projects || []) {
    if (!p.id) errors.push("存在缺少 id 的项目");
    if (ids.has(p.id)) errors.push(`项目 id 重复：${p.id}`);
    ids.add(p.id);
    if (!path.isAbsolute(p.repoPath || "")) {
      errors.push(`项目 ${p.id} 的 repoPath 必须是绝对路径`);
    }
    if (!VALID_DIRTY_POLICIES.has(p.dirtyPolicy)) {
      errors.push(`项目 ${p.id} 的 dirtyPolicy 只能是 safe-block、auto-stash 或 worktree`);
    }
  }
  return { errors, warnings };
}
