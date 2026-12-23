import crypto from "node:crypto";

export function sha256Hex(input) {
  return crypto.createHash("sha256").update(input ?? "").digest("hex");
}

export const USER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;

export function canonicalString({ method, pathWithQuery, timestamp, nonce, rawBody = "", userId = "" }) {
  const base = `${String(method || "GET").toUpperCase()}\n${String(pathWithQuery || "/")}\n${String(timestamp || "")}\n${String(nonce || "")}\n${sha256Hex(rawBody)}`;
  const cleanUser = String(userId || "").trim();
  return cleanUser ? `${base}\nuser:${cleanUser}` : base;
}

export function signCanonical(secret, canonical) {
  const mac = crypto.createHmac("sha256", String(secret || "")).update(canonical, "utf8").digest("hex");
  return `sha256=${mac}`;
}

export function createAuthHeaders({
  secret,
  projectId = "",
  userId = "",
  sessionId = "",
  method,
  pathWithQuery,
  rawBody = "",
  timestamp,
  nonce,
}) {
  const ts = String(timestamp ?? Math.floor(Date.now() / 1000));
  const nc = String(nonce ?? crypto.randomBytes(12).toString("hex"));
  const cleanUser = String(userId || "").trim();
  const cleanSession = String(sessionId || "").trim();
  const canonical = canonicalString({ method, pathWithQuery, timestamp: ts, nonce: nc, rawBody, userId: cleanUser });
  const headers = {
    "x-bridge-timestamp": ts,
    "x-bridge-nonce": nc,
    "x-bridge-signature": signCanonical(secret, canonical),
  };
  if (projectId) {
    headers["x-bridge-project"] = String(projectId);
  }
  if (cleanUser) {
    headers["x-bridge-user"] = cleanUser;
  }
  if (cleanSession) {
    headers["x-bridge-session"] = cleanSession;
  }
  return headers;
}

function timingSafeSignatureMatch(sig, expected) {
  const sigBuf = Buffer.from(sig, "utf8");
  const expBuf = Buffer.from(expected, "utf8");
  return sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
}

export function createAuthVerifier({
  getSecret,
  getProjects,
  getUsers,
  getRequireUserAuth,
  replayWindowSec = 300,
  nowFn = () => Math.floor(Date.now() / 1000),
} = {}) {
  const seenNonces = new Map();

  function pruneExpired(now) {
    for (const [k, exp] of seenNonces.entries()) {
      if (exp <= now) seenNonces.delete(k);
    }
  }

  function lookupUser(usersContainer, rawUserId) {
    if (!usersContainer || !rawUserId) return null;
    const needle = rawUserId.toLowerCase();
    if (Array.isArray(usersContainer)) {
      return usersContainer.find((u) => u && String(u.id || "").toLowerCase() === needle) || null;
    }
    if (typeof usersContainer === "object") {
      if (usersContainer[rawUserId]) return usersContainer[rawUserId];
      for (const [k, val] of Object.entries(usersContainer)) {
        if (k.toLowerCase() === needle || String(val?.id || "").toLowerCase() === needle) {
          return val;
        }
      }
    }
    return null;
  }

  return function verifyRequest({ method, pathWithQuery, headers = {}, rawBody = "" }) {
    const globalSecret = typeof getSecret === "function" ? getSecret() : "";
    const projects = typeof getProjects === "function" ? getProjects() || [] : [];
    const users = typeof getUsers === "function" ? getUsers() || {} : {};
    const hasConfiguredUsers =
      Array.isArray(users) ? users.length > 0 : Boolean(users && typeof users === "object" && Object.keys(users).length > 0);
    const headerProjectId = String(headers["x-bridge-project"] ?? "").trim();
    const headerUserId = String(headers["x-bridge-user"] ?? "").trim();
    const headerSessionId = String(headers["x-bridge-session"] ?? "").trim().slice(0, 128);

    let scopedProject = null;
    if (headerProjectId) {
      const needle = headerProjectId.toLowerCase();
      scopedProject =
        projects.find((p) => p?.id?.toLowerCase() === needle || p?.name?.toLowerCase() === needle) || null;
    }

    if (!globalSecret && !(scopedProject && scopedProject.token) && !hasConfiguredUsers) {
      return { ok: false, status: 500, code: "SECRET_UNCONFIGURED", message: "服务端未配置鉴权密钥" };
    }

    const tsRaw = String(headers["x-bridge-timestamp"] ?? "").trim();
    const nonce = String(headers["x-bridge-nonce"] ?? "").trim();
    const sig = String(headers["x-bridge-signature"] ?? "").trim();

    if (!tsRaw || !nonce || !sig) {
      return { ok: false, status: 401, code: "AUTH_MISSING_HEADERS", message: "缺少鉴权请求头" };
    }

    if (!/^\d{9,12}$/.test(tsRaw)) {
      return { ok: false, status: 401, code: "AUTH_BAD_TIMESTAMP", message: "时间戳格式非法" };
    }
    if (nonce.length < 8 || nonce.length > 128) {
      return { ok: false, status: 401, code: "AUTH_BAD_NONCE", message: "Nonce 长度不合法" };
    }

    const ts = Number(tsRaw);
    const now = nowFn();
    if (Math.abs(now - ts) > replayWindowSec) {
      return { ok: false, status: 401, code: "AUTH_TIMESTAMP_EXPIRED", message: "请求时间戳超出有效期" };
    }

    if (seenNonces.size > 1000) {
      pruneExpired(now);
    }
    const existingExp = seenNonces.get(nonce);
    if (existingExp && existingExp > now) {
      return { ok: false, status: 401, code: "AUTH_REPLAY_NONCE", message: "检测到重放 Nonce" };
    }

    // 路径一：多用户独立签名验签（携带 X-Bridge-User 时严格按本地该用户的独立密钥验签，绝不回退共享令牌）
    if (headerUserId) {
      if (!USER_ID_PATTERN.test(headerUserId) || headerUserId.includes("..")) {
        return { ok: false, status: 401, code: "AUTH_BAD_USER_ID", message: "X-Bridge-User 用户标识格式非法" };
      }
      const userRecord = lookupUser(users, headerUserId);
      if (!userRecord || userRecord.enabled === false || !userRecord.key) {
        return { ok: false, status: 401, code: "AUTH_UNKNOWN_USER", message: `未登记或已禁用的云端用户: ${headerUserId}` };
      }
      const userCanonical = canonicalString({
        method,
        pathWithQuery,
        timestamp: tsRaw,
        nonce,
        rawBody,
        userId: headerUserId,
      });
      const userExpected = signCanonical(userRecord.key, userCanonical);
      if (!timingSafeSignatureMatch(sig, userExpected)) {
        return { ok: false, status: 401, code: "AUTH_BAD_USER_SIGNATURE", message: "用户级 HMAC 签名校验失败" };
      }
      seenNonces.set(nonce, now + replayWindowSec);
      return {
        ok: true,
        scope: "user",
        userId: userRecord.id || headerUserId,
        userRole: userRecord.role === "admin" ? "admin" : "member",
        user: userRecord,
        sessionId: headerSessionId,
        scopedProjectId: scopedProject ? scopedProject.id : null,
      };
    }

    const requireUser = Boolean(
      (typeof getRequireUserAuth === "function" && getRequireUserAuth()) || scopedProject?.requireUserAuth,
    );
    if (requireUser) {
      return {
        ok: false,
        status: 401,
        code: "AUTH_USER_REQUIRED",
        message: "当前网关或项目已开启多用户强制实名验签（requireUserAuth=true），请配置云端 current_user 密钥文件",
      };
    }

    const canonical = canonicalString({ method, pathWithQuery, timestamp: tsRaw, nonce, rawBody });

    let matchedScope = null;
    if (scopedProject && scopedProject.token) {
      const projExpected = signCanonical(scopedProject.token, canonical);
      if (timingSafeSignatureMatch(sig, projExpected)) {
        matchedScope = { scope: "project", scopedProjectId: scopedProject.id, userId: "", sessionId: headerSessionId };
      }
    }

    if (!matchedScope && globalSecret) {
      const globalExpected = signCanonical(globalSecret, canonical);
      if (timingSafeSignatureMatch(sig, globalExpected)) {
        matchedScope = { scope: "global", scopedProjectId: null, userId: "", sessionId: headerSessionId };
      }
    }

    if (!matchedScope) {
      return { ok: false, status: 401, code: "AUTH_BAD_SIGNATURE", message: "HMAC 签名校验失败" };
    }

    seenNonces.set(nonce, now + replayWindowSec);
    return { ok: true, ...matchedScope };
  };
}
