#!/usr/bin/env bash
set -euo pipefail

# Universal zero-token Cloud <-> Local Multi-Harness & Multi-User handoff client.
# Dual-runtime (python3 primary, node 18+ fallback).
# Auto-discovers `.agents/bridge.json` AND gitignored `current_user*` per-session identity files.
# Supports:
#   - Pluggable local harnesses: `--harness <agy|claude|codex|gemini|custom>`
#   - Multi-user per-session identity & per-user HMAC signing (`X-Bridge-User` + `current_user*`)
#   - --channel http    : FRP HTTPS + Scoped HMAC + long-poll wait + ACK cleanup
#   - --channel git-ref : Git plumbing (refs/heads/agy-collab/*) for air-gapped cloud sandboxes

CMD="${1:-}"
if [[ -z "$CMD" || "$CMD" == "-h" || "$CMD" == "--help" || "$CMD" == "help" ]]; then
    cat <<'EOF'
用法:
  handoff.sh health [--url <URL>] [--config <PATH>]
  handoff.sh user-init --user <USER_ID> --key <USER_KEY> [--session <SESSION_ID>] [--harness <NAME>] [--url <URL>] [--out <PATH>] [--json]
  handoff.sh whoami [--config <PATH>] [--user <USER_ID>] [--session <SESSION_ID>] [--user-file <PATH>] [--json]
  handoff.sh dispatch [选项]

选项:
  --config <PATH>            指定 bridge.json 路径（默认自动查找 .agents/bridge.json）
  --channel <http|git-ref>   协同通道（默认读取 bridge.json 或 http）
  --url <URL>                网关地址（优先级：--url > $AGY_BRIDGE_URL > current_user* > .agents/bridge.json）
  --user <USER_ID>           显式指定云端执行用户 ID（配合 current_user* 独立密钥签名）
  --user-file <PATH>         显式指定云端 current_user* 身份密钥文件（JSON 或 KEY=VALUE 格式）
  --key / --user-key <KEY>   用户独立签名密钥（主要用于 user-init，落盘后自动 chmod 600）
  --session <SESSION_ID>     会话 ID（默认自动读取 $AGY_BRIDGE_SESSION_ID / $ANTIGRAVITY_CONVERSATION_ID）
  --harness <NAME>           指定本地执行的 Harness（如 agy | claude | codex | gemini | 自定义名称）
  --out <PATH>               user-init 输出文件路径（默认 .agents/current_user.[<session>.]<user>.json）
  --secret-file <PATH>       传统密钥文件（未启用 current_user* 时的兜底密钥来源）
  --project <ID>             项目 ID（默认读取 .agents/bridge.json 或按 git remote 自动匹配）
  --repo-url <URL>           仓库远端 URL（默认读取 git remote get-url origin）
  --branch <BRANCH>          当前分支（默认读取 git rev-parse --abbrev-ref HEAD）
  --commit <SHA>             当前提交（默认读取 git rev-parse HEAD）
  --task <TEXT>              交办给本地的任务说明
  --task-file <PATH>         从文件读取任务说明
  --task-type <TYPE>         preview_and_test | debug_and_fix | deploy_restart | sync | custom_agent_task
  --mode <auto|agent|sync>   执行模式（默认：auto）
  --workflow <ID>            工作流 ID（同一 ID 多轮往返可续聊本地 Harness，按用户自动隔离）
  --handoff-id <ID>          指定幂等 ID（默认自动生成）
  --wait <SEC>               等待完成超时秒数，0 表示异步派发立即返回（默认读取 bridge.json 或 0）
  --poll-interval <SEC>      轮询间隔秒数（http 默认 2，git-ref 默认 8）
  --pull                     若本地推回了修复提交，自动执行 git pull --ff-only（多仓自动批量拉回）
  --ack                      读取完成后通知本地清理本次临时产物与协作分支
  --also-repo <DIR>          显式附加另一个同组本地/云端仓库目录参与多仓协同（可重复指定）
  --no-siblings              禁用自动扫描同级目录（../*/.agents/bridge.json）的同组仓库
  --allow-nested             允许在 AGY_BRIDGE_LOCAL_SESSION=1 下嵌套派发（默认禁止防递归）
  --force-local              允许在本机存在 .agy-local 标记或已登记目录内强制触发自测（默认本机直跑自动跳过）
  --json                     仅输出原始 JSON 结果
EOF
    exit 0
fi
shift

CONFIG_PATH=""
BRIDGE_URL=""
SECRET_FILE=""
CHANNEL=""
PROJECT_ID=""
REPO_URL=""
BRANCH=""
COMMIT_SHA=""
TASK_TEXT=""
TASK_FILE=""
TASK_TYPE="custom_agent_task"
MODE="auto"
WORKFLOW_ID=""
HANDOFF_ID=""
WAIT_SEC=""
POLL_INTERVAL=""
DO_PULL="0"
DO_ACK="0"
ALLOW_NESTED="0"
FORCE_LOCAL="0"
OUT_JSON="0"
ALSO_REPOS=""
NO_SIBLINGS="0"
USER_ID_ARG=""
USER_FILE_ARG=""
USER_KEY_ARG=""
SESSION_ID_ARG=""
HARNESS_ARG=""
OUT_FILE_ARG=""

while [[ $# -gt 0 ]]; do
    case "$1" in
        --config) CONFIG_PATH="$2"; shift 2 ;;
        --channel) CHANNEL="$2"; shift 2 ;;
        --url) BRIDGE_URL="$2"; shift 2 ;;
        --secret-file) SECRET_FILE="$2"; shift 2 ;;
        --user) USER_ID_ARG="$2"; shift 2 ;;
        --user-file) USER_FILE_ARG="$2"; shift 2 ;;
        --key|--user-key) USER_KEY_ARG="$2"; shift 2 ;;
        --session) SESSION_ID_ARG="$2"; shift 2 ;;
        --harness) HARNESS_ARG="$2"; shift 2 ;;
        --out) OUT_FILE_ARG="$2"; shift 2 ;;
        --project) PROJECT_ID="$2"; shift 2 ;;
        --repo-url) REPO_URL="$2"; shift 2 ;;
        --branch) BRANCH="$2"; shift 2 ;;
        --commit) COMMIT_SHA="$2"; shift 2 ;;
        --task) TASK_TEXT="$2"; shift 2 ;;
        --task-file) TASK_FILE="$2"; shift 2 ;;
        --task-type) TASK_TYPE="$2"; shift 2 ;;
        --mode) MODE="$2"; shift 2 ;;
        --workflow) WORKFLOW_ID="$2"; shift 2 ;;
        --handoff-id) HANDOFF_ID="$2"; shift 2 ;;
        --wait) WAIT_SEC="$2"; shift 2 ;;
        --poll-interval) POLL_INTERVAL="$2"; shift 2 ;;
        --pull) DO_PULL="1"; shift ;;
        --ack) DO_ACK="1"; shift ;;
        --also-repo) ALSO_REPOS="${ALSO_REPOS:+$ALSO_REPOS$'\n'}$2"; shift 2 ;;
        --no-siblings) NO_SIBLINGS="1"; shift ;;
        --allow-nested) ALLOW_NESTED="1"; shift ;;
        --force-local) FORCE_LOCAL="1"; shift ;;
        --json) OUT_JSON="1"; shift ;;
        *)
            printf '错误：未知参数 %s\n' "$1" >&2
            exit 1
            ;;
    esac
done

if [[ -n "$TASK_FILE" ]]; then
    TASK_TEXT="$(cat "$TASK_FILE")"
fi

if [[ -z "$REPO_URL" ]] && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    REPO_URL="$(git remote get-url origin 2>/dev/null || true)"
fi
if [[ -z "$BRANCH" ]] && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)"
fi
if [[ -z "$COMMIT_SHA" ]] && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    COMMIT_SHA="$(git rev-parse HEAD 2>/dev/null || true)"
fi

export AGY_HANDOFF_ALSO_REPOS="$ALSO_REPOS"
export AGY_HANDOFF_NO_SIBLINGS="$NO_SIBLINGS"
export AGY_HANDOFF_USER_ARG="$USER_ID_ARG"
export AGY_HANDOFF_USER_FILE_ARG="$USER_FILE_ARG"
export AGY_HANDOFF_USER_KEY_ARG="$USER_KEY_ARG"
export AGY_HANDOFF_SESSION_ARG="$SESSION_ID_ARG"
export AGY_HANDOFF_HARNESS_ARG="$HARNESS_ARG"
export AGY_HANDOFF_OUT_FILE_ARG="$OUT_FILE_ARG"

RUNTIME="${AGY_HANDOFF_RUNTIME:-auto}"
if [[ "$RUNTIME" == "auto" ]]; then
    if command -v python3 >/dev/null 2>&1; then
        RUNTIME="python3"
    elif command -v node >/dev/null 2>&1; then
        RUNTIME="node"
    else
        printf '错误：handoff.sh 需要 python3 或 node（v18+）。\n' >&2
        exit 1
    fi
fi

if [[ "$RUNTIME" == "python3" ]]; then
exec python3 - "$CMD" "$CONFIG_PATH" "$CHANNEL" "$BRIDGE_URL" "$SECRET_FILE" "$PROJECT_ID" "$REPO_URL" "$BRANCH" "$COMMIT_SHA" "$TASK_TEXT" "$TASK_TYPE" "$MODE" "$WORKFLOW_ID" "$HANDOFF_ID" "$WAIT_SEC" "$POLL_INTERVAL" "$DO_PULL" "$DO_ACK" "$ALLOW_NESTED" "$FORCE_LOCAL" "$OUT_JSON" <<'PY'
import datetime
import hashlib
import hmac
import json
import os
import re
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.request

(
    cmd,
    config_path_arg,
    channel_arg,
    bridge_url_arg,
    secret_file_arg,
    project_id_arg,
    repo_url,
    branch,
    commit_sha,
    task_text,
    task_type,
    mode,
    workflow_id,
    handoff_id,
    wait_sec_arg,
    poll_interval_raw,
    do_pull_raw,
    do_ack_raw,
    allow_nested_raw,
    force_local_raw,
    out_json_raw,
) = sys.argv[1:22]

do_pull = do_pull_raw == "1"
do_ack = do_ack_raw == "1"
allow_nested = allow_nested_raw == "1"
force_local = force_local_raw == "1"
out_json = out_json_raw == "1"

user_arg = os.environ.get("AGY_HANDOFF_USER_ARG", "").strip()
user_file_arg = os.environ.get("AGY_HANDOFF_USER_FILE_ARG", "").strip()
user_key_arg = os.environ.get("AGY_HANDOFF_USER_KEY_ARG", "").strip()
session_arg = os.environ.get("AGY_HANDOFF_SESSION_ARG", "").strip()
harness_arg = os.environ.get("AGY_HANDOFF_HARNESS_ARG", "").strip()
out_file_arg = os.environ.get("AGY_HANDOFF_OUT_FILE_ARG", "").strip()

TERMINAL = {"succeeded", "fast_synced", "failed", "blocked", "cancelled"}
USER_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$")
SKIP_SUFFIXES = (".example", ".sample", ".template", ".bak", "~", ".swp", ".tmp")


def fail(msg, code=1):
    print(f"错误：{msg}", file=sys.stderr)
    sys.exit(code)


def git_toplevel():
    try:
        top = subprocess.run(
            ["git", "rev-parse", "--show-toplevel"],
            capture_output=True,
            text=True,
            check=True,
        ).stdout.strip()
        return os.path.realpath(top) if top else ""
    except Exception:
        return ""


def detect_active_session():
    for val in (
        session_arg,
        os.environ.get("AGY_BRIDGE_SESSION_ID", ""),
        os.environ.get("ANTIGRAVITY_CONVERSATION_ID", ""),
        os.environ.get("CLAUDE_SESSION_ID", ""),
        os.environ.get("CODEX_THREAD_ID", ""),
        os.environ.get("GEMINI_SESSION_ID", ""),
    ):
        s = str(val or "").strip()
        if s:
            return s
    return ""


def sanitize_filename_token(val):
    return re.sub(r"[^A-Za-z0-9._@-]+", "_", str(val or "").strip()).strip("._") or "default"


def ensure_gitignore_patterns(repo_root, patterns):
    if not repo_root or not os.path.isdir(os.path.join(repo_root, ".git")) and not os.path.exists(os.path.join(repo_root, ".git")):
        return
    gi_path = os.path.join(repo_root, ".gitignore")
    existing = ""
    if os.path.isfile(gi_path):
        with open(gi_path, "r", encoding="utf-8") as f:
            existing = f.read()
    lines = {ln.strip() for ln in existing.splitlines() if ln.strip() and not ln.strip().startswith("#")}
    to_add = [p for p in patterns if p not in lines and f"/{p}" not in lines]
    if not to_add:
        return
    sep = "" if not existing or existing.endswith("\n") else "\n"
    with open(gi_path, "a", encoding="utf-8") as f:
        f.write(sep + "\n".join(to_add) + "\n")


def is_ignored_template_filename(fname):
    low = fname.lower()
    if low.endswith(SKIP_SUFFIXES):
        return True
    if ".example." in low or ".sample." in low or ".template." in low:
        return True
    return False


def extract_filename_tokens(fname):
    stem = fname
    for ext in (".json", ".env", ".txt", ".conf", ".cfg"):
        if stem.lower().endswith(ext):
            stem = stem[: -len(ext)]
            break
    if stem.startswith("current_user"):
        rest = stem[len("current_user") :].lstrip("._-")
    else:
        rest = stem
    if not rest:
        return []
    parts = [rest]
    for tok in re.split(r"[.]+", rest):
        if tok and tok not in parts:
            parts.append(tok)
    return parts


def parse_current_user_file(filepath):
    real = os.path.realpath(filepath)
    st = os.stat(real)
    with open(real, "r", encoding="utf-8") as f:
        raw = f.read().strip()
    user_id = ""
    user_key = ""
    sess_id = ""
    harness_val = ""
    url_val = ""
    if raw.startswith("{"):
        data = json.loads(raw)
        if not isinstance(data, dict):
            raise ValueError(f"{filepath} 不是有效的 JSON 对象")
        user_id = str(data.get("userId") or data.get("user") or data.get("id") or "").strip()
        user_key = str(data.get("userKey") or data.get("key") or data.get("signingKey") or data.get("secret") or "").strip()
        sess_id = str(data.get("sessionId") or data.get("conversationId") or data.get("session") or "").strip()
        harness_val = str(data.get("harness") or data.get("defaultHarness") or "").strip()
        url_val = str(data.get("bridgeUrl") or data.get("url") or "").strip()
    else:
        kv = {}
        for line in raw.splitlines():
            s = line.strip()
            if not s or s.startswith("#"):
                continue
            if s.startswith("export "):
                s = s[7:].strip()
            if "=" in s:
                k, v = s.split("=", 1)
                kv[k.strip().upper()] = v.strip().strip('"').strip("'")
        user_id = kv.get("USER_ID") or kv.get("AGY_BRIDGE_USER") or kv.get("BRIDGE_USER") or kv.get("USER") or ""
        user_key = (
            kv.get("USER_KEY")
            or kv.get("AGY_BRIDGE_USER_KEY")
            or kv.get("BRIDGE_USER_KEY")
            or kv.get("SIGNING_KEY")
            or kv.get("KEY")
            or ""
        )
        sess_id = (
            kv.get("SESSION_ID")
            or kv.get("AGY_BRIDGE_SESSION_ID")
            or kv.get("CONVERSATION_ID")
            or kv.get("SESSION")
            or ""
        )
        harness_val = kv.get("HARNESS") or kv.get("AGY_BRIDGE_HARNESS") or kv.get("DEFAULT_HARNESS") or ""
        url_val = kv.get("BRIDGE_URL") or kv.get("AGY_BRIDGE_URL") or ""
    return {
        "path": real,
        "mtime": st.st_mtime,
        "userId": user_id,
        "userKey": user_key,
        "sessionId": sess_id,
        "harness": harness_val,
        "bridgeUrl": url_val,
        "nameTokens": extract_filename_tokens(os.path.basename(real)),
    }


def discover_current_user_files():
    search_dirs = []
    top = git_toplevel()
    cwd = os.path.realpath(os.getcwd())
    for base in [top, cwd]:
        if not base:
            continue
        for cand_dir in (os.path.join(base, ".agents"), base):
            if os.path.isdir(cand_dir):
                rc = os.path.realpath(cand_dir)
                if rc not in search_dirs:
                    search_dirs.append(rc)
    seen_paths = set()
    valid = []
    invalid = []
    for d in search_dirs:
        try:
            names = sorted(os.listdir(d))
        except Exception:
            continue
        for name in names:
            if not name.startswith("current_user") or is_ignored_template_filename(name):
                continue
            full = os.path.join(d, name)
            if not os.path.isfile(full):
                continue
            real = os.path.realpath(full)
            if real in seen_paths:
                continue
            seen_paths.add(real)
            try:
                entry = parse_current_user_file(real)
                if entry["userId"] and entry["userKey"]:
                    valid.append(entry)
                else:
                    invalid.append(real)
            except Exception:
                invalid.append(real)
    valid.sort(key=lambda item: item["mtime"], reverse=True)
    return valid, invalid


def matches_session(entry, sess):
    if not sess:
        return False
    if entry["sessionId"] and entry["sessionId"] == sess:
        return True
    if not entry["sessionId"] and sess in entry["nameTokens"]:
        return True
    return False


def is_session_bound(entry):
    return bool(entry["sessionId"])


def resolve_user_identity(bridge_cfg):
    active_sess = detect_active_session()
    req_user = (user_arg or os.environ.get("AGY_BRIDGE_USER", "")).strip()
    direct_key = (user_key_arg or os.environ.get("AGY_BRIDGE_USER_KEY", "")).strip()
    explicit_file = (user_file_arg or os.environ.get("AGY_BRIDGE_USER_FILE", "")).strip()

    if explicit_file:
        exp_path = os.path.expanduser(explicit_file)
        if not os.path.isfile(exp_path):
            fail(f"指定的 current_user 身份文件不存在：{explicit_file}")
        entry = parse_current_user_file(exp_path)
        uid = req_user or entry["userId"]
        ukey = direct_key or entry["userKey"]
        if not uid or not ukey:
            fail(f"current_user 身份文件缺少 userId 或 userKey：{explicit_file}")
        if not USER_ID_RE.match(uid) or ".." in uid:
            fail(f"userId 格式不合法：{uid}")
        return {
            **entry,
            "userId": uid,
            "userKey": ukey,
            "sessionId": active_sess or entry["sessionId"],
        }

    valid_entries, invalid_files = discover_current_user_files()

    if req_user and direct_key:
        if not USER_ID_RE.match(req_user) or ".." in req_user:
            fail(f"userId 格式不合法：{req_user}")
        matched = next((e for e in valid_entries if e["userId"] == req_user), None)
        return {
            "path": matched["path"] if matched else "(cli/env)",
            "userId": req_user,
            "userKey": direct_key,
            "sessionId": active_sess or (matched["sessionId"] if matched else ""),
            "harness": matched["harness"] if matched else "",
            "bridgeUrl": matched["bridgeUrl"] if matched else "",
        }

    if not valid_entries:
        if invalid_files:
            fail(f"发现格式无效或缺少 userId/userKey 的 current_user 文件：{', '.join(invalid_files)}")
        if req_user:
            fail(
                f"指定了 --user {req_user}，但未找到对应的 current_user* 密钥文件（请先执行 `handoff.sh user-init --user {req_user} --key <usr_...>`）"
            )
        if bridge_cfg.get("requireUserAuth"):
            fail(
                "当前项目已开启多用户强制实名验签（requireUserAuth=true），未检测到 current_user* 会话密钥文件。请先执行 `handoff.sh user-init --user <userId> --key <usr_...>`。"
            )
        return None

    chosen = None
    if active_sess and req_user:
        exact = [e for e in valid_entries if e["userId"] == req_user and matches_session(e, active_sess)]
        sessionless = [e for e in valid_entries if e["userId"] == req_user and not is_session_bound(e)]
        any_for_user = [e for e in valid_entries if e["userId"] == req_user]
        if exact:
            chosen = exact[0]
        elif sessionless:
            chosen = sessionless[0]
        elif any_for_user:
            chosen = any_for_user[0]
        else:
            fail(f"未找到用户 {req_user} 的 current_user* 密钥文件")
    elif active_sess:
        sess_matches = [e for e in valid_entries if matches_session(e, active_sess)]
        sess_users = sorted({e["userId"] for e in sess_matches})
        if len(sess_users) == 1:
            chosen = sess_matches[0]
        elif len(sess_users) > 1:
            fail(
                f"当前会话 ({active_sess}) 同时匹配到多个用户的 current_user* 文件 ({', '.join(sess_users)})，请通过 --user 或 --user-file 明确指定。"
            )
        else:
            all_users = sorted({e["userId"] for e in valid_entries})
            sessionless = [e for e in valid_entries if not is_session_bound(e)]
            if len(all_users) == 1 and sessionless:
                chosen = sessionless[0]
            else:
                fail(
                    f"当前会话 ({active_sess}) 未找到匹配的 current_user* 身份文件（检测到其他会话/用户的身份文件: {', '.join(all_users)}）。为防止多用户串用密钥签名已拒绝执行；请为当前会话执行 `handoff.sh user-init --user <id> --key <usr_...> --session {active_sess}` 或传 --user / --user-file。"
                )
    elif req_user:
        user_matches = [e for e in valid_entries if e["userId"] == req_user]
        if not user_matches:
            fail(f"未找到用户 {req_user} 的 current_user* 密钥文件")
        chosen = user_matches[0]
    else:
        all_users = sorted({e["userId"] for e in valid_entries})
        if len(all_users) > 1:
            fail(
                f"检测到多个用户的 current_user* 身份文件 ({', '.join(all_users)})，但当前未提供会话 ID 或 --user，为防止多用户串用签名密钥已拒绝派发；请传 --session / --user / --user-file。"
            )
        sessionless = [e for e in valid_entries if not is_session_bound(e)]
        chosen = sessionless[0] if sessionless else valid_entries[0]

    uid = chosen["userId"]
    if not USER_ID_RE.match(uid) or ".." in uid:
        fail(f"current_user 文件中的 userId 格式不合法：{uid} ({chosen['path']})")
    return {
        **chosen,
        "sessionId": active_sess or chosen["sessionId"],
    }


def load_bridge_config():
    candidates = []
    if config_path_arg:
        candidates.append(config_path_arg)
    else:
        candidates.append(os.path.join(os.getcwd(), ".agents", "bridge.json"))
        top = git_toplevel()
        if top:
            candidates.append(os.path.join(top, ".agents", "bridge.json"))

    for cand in candidates:
        if cand and os.path.isfile(cand):
            with open(cand, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                return data
    if config_path_arg:
        raise RuntimeError(f"指定的 bridge.json 不存在：{config_path_arg}")
    return {}


bridge_cfg = load_bridge_config()

if cmd == "user-init":
    uid = (user_arg or os.environ.get("AGY_BRIDGE_USER", "")).strip()
    ukey = (user_key_arg or os.environ.get("AGY_BRIDGE_USER_KEY", "")).strip()
    if not uid or not USER_ID_RE.match(uid) or ".." in uid:
        fail("user-init 需要合法的 --user <userId>（1-64 位字母、数字、._@-）")
    if len(ukey) < 16:
        fail("user-init 需要合法的 --key <userKey>（至少 16 字符的本地登记用户签名密钥）")
    sess = detect_active_session()
    top = git_toplevel()
    base_root = top or os.path.realpath(os.getcwd())
    if out_file_arg:
        out_path = os.path.abspath(os.path.expanduser(out_file_arg))
    else:
        agents_dir = os.path.join(base_root, ".agents")
        os.makedirs(agents_dir, exist_ok=True)
        fname = (
            f"current_user.{sanitize_filename_token(sess)}.{sanitize_filename_token(uid)}.json"
            if sess
            else f"current_user.{sanitize_filename_token(uid)}.json"
        )
        out_path = os.path.join(agents_dir, fname)

    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    doc = {
        "version": 1,
        "userId": uid,
        "userKey": ukey,
        "sessionId": sess,
        "harness": harness_arg or str(bridge_cfg.get("defaultHarness") or "").strip(),
        "bridgeUrl": bridge_url_arg.strip(),
        "updatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    }
    fd = os.open(out_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, indent=2)
        f.write("\n")
    try:
        os.chmod(out_path, 0o600)
    except Exception:
        pass
    if top:
        ensure_gitignore_patterns(top, ["current_user*", ".agents/current_user*"])

    summary_obj = {
        "ok": True,
        "userId": uid,
        "sessionId": sess,
        "harness": doc["harness"] or "agy",
        "userFile": out_path,
        "keyConfigured": True,
        "keyLength": len(ukey),
    }
    if out_json:
        print(json.dumps(summary_obj, ensure_ascii=False, indent=2))
    else:
        print(f"已写入云端会话身份文件 (0600, gitignored): {out_path}")
        print(f"userId: {uid} | sessionId: {sess or '(workspace-default)'} | harness: {doc['harness'] or '(继承默认)'}")
    sys.exit(0)

resolved_user = resolve_user_identity(bridge_cfg)
active_user_id = resolved_user["userId"] if resolved_user else ""
active_session_id = (resolved_user["sessionId"] if resolved_user else "") or detect_active_session()
effective_harness = (
    harness_arg
    or os.environ.get("AGY_BRIDGE_HARNESS", "").strip()
    or (resolved_user["harness"] if resolved_user else "")
    or str(bridge_cfg.get("defaultHarness") or "").strip()
)

bridge_url = (
    bridge_url_arg.strip()
    or os.environ.get("AGY_BRIDGE_URL", "").strip()
    or (resolved_user["bridgeUrl"].strip() if resolved_user and resolved_user.get("bridgeUrl") else "")
    or str(bridge_cfg.get("bridgeUrl", "")).strip()
)
project_id = project_id_arg.strip() or str(bridge_cfg.get("projectId", "")).strip()
channel = channel_arg.strip() or str(bridge_cfg.get("defaultChannel", "")).strip() or "http"

if cmd == "whoami":
    info = {
        "authMode": "user" if resolved_user else "project",
        "userId": active_user_id,
        "sessionId": active_session_id,
        "harness": effective_harness or "agy",
        "sourceFile": resolved_user["path"] if resolved_user else "",
        "projectId": project_id,
        "bridgeUrl": bridge_url,
        "requireUserAuth": bool(bridge_cfg.get("requireUserAuth")),
    }
    if out_json:
        print(json.dumps(info, ensure_ascii=False, indent=2))
    else:
        print(f"authMode:   {info['authMode']}")
        print(f"userId:     {info['userId'] or '(未配置 current_user*，使用项目令牌)'}")
        print(f"sessionId:  {info['sessionId'] or '(无)'}")
        print(f"harness:    {info['harness']}")
        if info["sourceFile"]:
            print(f"sourceFile: {info['sourceFile']}")
        print(f"projectId:  {info['projectId'] or '(自动匹配)'}")
        print(f"bridgeUrl:  {info['bridgeUrl'] or '(未配置)'}")
    sys.exit(0)


def normalize_marker_rel(marker_rel):
    cleaned = str(marker_rel or ".agy-local").strip().replace("\\", "/").lstrip("/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    cleaned = cleaned.strip("/")
    if not cleaned or cleaned == ".":
        cleaned = ".agy-local"
    parts = [p for p in cleaned.split("/") if p]
    if ".." in parts:
        return ""
    return "/".join(parts)


def has_local_marker(marker_rel):
    rel = normalize_marker_rel(marker_rel)
    if not rel:
        return False
    roots = []
    for candidate in (git_toplevel(), os.path.realpath(os.getcwd())):
        if candidate and candidate not in roots:
            roots.append(candidate)
    for root in roots:
        if os.path.exists(os.path.join(root, *rel.split("/"))):
            return True
    return False


def is_running_on_registered_local_host():
    bridge_home = os.path.expanduser(os.environ.get("AGY_BRIDGE_HOME") or "~/.agy-bridge")
    local_cfg_path = os.path.join(bridge_home, "config.json")
    if not os.path.isfile(local_cfg_path):
        return False
    cur_root = git_toplevel() or os.path.realpath(os.getcwd())
    if not cur_root:
        return False
    try:
        with open(local_cfg_path, "r", encoding="utf-8") as f:
            local_cfg = json.load(f)
        for p in local_cfg.get("projects") or []:
            rp = p.get("repoPath") or ""
            if rp and os.path.realpath(os.path.expanduser(rp)) == cur_root:
                return True
    except Exception:
        return False
    return False


if wait_sec_arg.strip():
    wait_sec = max(0, int(wait_sec_arg.strip()))
elif bridge_cfg.get("defaultWaitSec") is not None:
    wait_sec = max(0, int(bridge_cfg.get("defaultWaitSec")))
else:
    wait_sec = 0


def open_http(req, timeout):
    proxy_env = (
        os.environ.get("HTTPS_PROXY")
        or os.environ.get("https_proxy")
        or os.environ.get("HTTP_PROXY")
        or os.environ.get("http_proxy")
        or ""
    )
    direct_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    env_opener = urllib.request.build_opener()

    prefer_direct = "127.0.0.1:7900" in proxy_env or "localhost" in bridge_url or "127.0.0.1" in bridge_url or not proxy_env
    first, second = (direct_opener, env_opener) if prefer_direct else (env_opener, direct_opener)

    try:
        return first.open(req, timeout=timeout)
    except urllib.error.HTTPError:
        raise
    except urllib.error.URLError:
        if not proxy_env:
            raise
        return second.open(req, timeout=timeout)


if cmd == "health":
    if not bridge_url:
        fail("请通过 --url、AGY_BRIDGE_URL 或 .agents/bridge.json 指定网关地址。")
    req = urllib.request.Request(bridge_url.rstrip("/") + "/api/v1/health", method="GET")
    try:
        with open_http(req, timeout=15) as resp:
            print(resp.read().decode("utf-8"))
        sys.exit(0)
    except Exception as e:
        fail(f"健康检查失败：{e}")

if cmd != "dispatch":
    fail(f"未知命令 {cmd}（支持 health | user-init | whoami | dispatch）")

# 防递归 & 本机自调用保护
local_marker = normalize_marker_rel(bridge_cfg.get("localMarkerFile") or ".agy-local")

if os.environ.get("AGY_BRIDGE_LOCAL_SESSION") == "1" and not allow_nested:
    skip_payload = {
        "handoffId": handoff_id or "skipped",
        "projectId": project_id,
        "status": "skipped_nested_local_session",
        "phase": "anti_recursion_guard",
        "summary": "当前正处于本地协同会话（AGY_BRIDGE_LOCAL_SESSION=1），已自动跳过嵌套派发以防无限递归。",
    }
    print(json.dumps(skip_payload, ensure_ascii=False, indent=2) if out_json else skip_payload["summary"])
    sys.exit(0)

if not force_local and not allow_nested:
    if local_marker and has_local_marker(local_marker):
        skip_payload = {
            "handoffId": handoff_id or "skipped",
            "projectId": project_id,
            "status": "skipped_local_marker_present",
            "phase": "local_marker_guard",
            "localMarkerFile": local_marker,
            "summary": f"检测到项目存在本地标记文件（{local_marker}），判定为本地环境，已自动跳过云端派发（如需本机强制自测请传 --force-local）。",
        }
        print(json.dumps(skip_payload, ensure_ascii=False, indent=2) if out_json else skip_payload["summary"])
        sys.exit(0)
    if is_running_on_registered_local_host():
        skip_payload = {
            "handoffId": handoff_id or "skipped",
            "projectId": project_id,
            "status": "skipped_already_on_local_host",
            "phase": "local_host_guard",
            "summary": "检测到当前直接运行在本机已登记仓库内，无需再经公网回环调用本地网关（如需强制自测请传 --force-local）。",
        }
        print(json.dumps(skip_payload, ensure_ascii=False, indent=2) if out_json else skip_payload["summary"])
        sys.exit(0)

if not handoff_id:
    handoff_id = f"ho-{int(time.time())}-{secrets.token_hex(3)}"
if not workflow_id:
    workflow_id = handoff_id


def parse_env_secret(path):
    if not path or not os.path.isfile(path):
        return ""
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            s = line.strip()
            if not s or s.startswith("#"):
                continue
            if s.startswith("export "):
                s = s[7:].strip()
            if s.startswith("AGY_BRIDGE_SECRET="):
                val = s.split("=", 1)[1].strip().strip('"').strip("'")
                if val:
                    return val
    return ""


def load_secret():
    if resolved_user and resolved_user.get("userKey"):
        return resolved_user["userKey"]
    if secret_file_arg:
        s = parse_env_secret(secret_file_arg)
        if s:
            return s
        raise RuntimeError(f"密钥文件中未找到 AGY_BRIDGE_SECRET：{secret_file_arg}")
    env_val = os.environ.get("AGY_BRIDGE_SECRET", "").strip()
    if env_val:
        return env_val
    proj_tok = str(bridge_cfg.get("projectToken", "")).strip()
    if proj_tok:
        return proj_tok
    local_env = parse_env_secret(os.path.expanduser("~/.agy-bridge/secret.env"))
    if local_env:
        return local_env
    return ""


def signed_request(method, path_with_query, body_obj=None, timeout=30):
    secret = load_secret()
    if not secret:
        raise RuntimeError("未找到鉴权密钥（请检查 current_user* 密钥文件、.agents/bridge.json 的 projectToken 或 AGY_BRIDGE_SECRET）")
    base = bridge_url.rstrip("/")
    if not base:
        raise RuntimeError("未指定网关地址（请检查 .agents/bridge.json 的 bridgeUrl 或 --url）")
    raw_body = json.dumps(body_obj, ensure_ascii=False) if body_obj is not None else ""
    ts = str(int(time.time()))
    nonce = secrets.token_hex(12)
    body_hash = hashlib.sha256(raw_body.encode("utf-8")).hexdigest()
    canonical = f"{method.upper()}\n{path_with_query}\n{ts}\n{nonce}\n{body_hash}"
    if active_user_id:
        canonical = f"{canonical}\nuser:{active_user_id}"
    sig = "sha256=" + hmac.new(secret.encode("utf-8"), canonical.encode("utf-8"), hashlib.sha256).hexdigest()

    headers = {
        "X-Bridge-Timestamp": ts,
        "X-Bridge-Nonce": nonce,
        "X-Bridge-Signature": sig,
    }
    if project_id:
        headers["X-Bridge-Project"] = project_id
    if active_user_id:
        headers["X-Bridge-User"] = active_user_id
    if active_session_id:
        headers["X-Bridge-Session"] = active_session_id

    data = None
    if body_obj is not None:
        headers["Content-Type"] = "application/json; charset=utf-8"
        data = raw_body.encode("utf-8")

    req = urllib.request.Request(base + path_with_query, data=data, headers=headers, method=method.upper())
    try:
        with open_http(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        err_text = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {e.code} {path_with_query}: {err_text}")


def run_git(args, stdin_text=None):
    res = subprocess.run(
        ["git"] + args,
        input=stdin_text,
        text=True,
        capture_output=True,
        check=True,
    )
    return res.stdout


def publish_git_ref(ref_name, filename, payload):
    txt = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    blob_sha = run_git(["hash-object", "-w", "--stdin"], stdin_text=txt).strip()
    tree_sha = run_git(["mktree"], stdin_text=f"100644 blob {blob_sha}\t{filename}\n").strip()
    commit_sha_out = run_git(["commit-tree", tree_sha, "-m", f"agy-collab: {ref_name}"], stdin_text="").strip()
    run_git(["push", "-f", "origin", f"{commit_sha_out}:refs/heads/{ref_name}"])


def delete_git_ref(ref_name):
    subprocess.run(["git", "push", "origin", f":refs/heads/{ref_name}"], capture_output=True, text=True)


def discover_peer_targets():
    cur_top = git_toplevel()
    group_name = str(bridge_cfg.get("group") or "").strip()
    no_sibs = os.environ.get("AGY_HANDOFF_NO_SIBLINGS") == "1"
    also_raw = [p.strip() for p in (os.environ.get("AGY_HANDOFF_ALSO_REPOS") or "").splitlines() if p.strip()]
    cand_dirs = []
    for d in also_raw:
        rp = os.path.realpath(os.path.expanduser(d))
        if os.path.isdir(rp) and rp not in cand_dirs:
            cand_dirs.append(rp)
    if group_name and not no_sibs and cur_top:
        parent = os.path.dirname(cur_top)
        try:
            for name in sorted(os.listdir(parent)):
                sub = os.path.realpath(os.path.join(parent, name))
                if sub != cur_top and os.path.isdir(sub) and sub not in cand_dirs:
                    cand_dirs.append(sub)
        except Exception:
            pass

    targets = []
    dir_map = {}
    if cur_top and project_id:
        dir_map[project_id] = (cur_top, branch or "main")

    for d in cand_dirs:
        bj_path = os.path.join(d, ".agents", "bridge.json")
        is_explicit = d in [os.path.realpath(os.path.expanduser(x)) for x in also_raw]
        peer_cfg = {}
        if os.path.isfile(bj_path):
            try:
                with open(bj_path, "r", encoding="utf-8") as f:
                    peer_cfg = json.load(f) or {}
            except Exception:
                peer_cfg = {}
        if not is_explicit:
            if not peer_cfg or str(peer_cfg.get("group") or "").strip() != group_name:
                continue
            peer_url = str(peer_cfg.get("bridgeUrl") or "").strip().rstrip("/")
            if peer_url and bridge_url and peer_url != bridge_url.rstrip("/"):
                continue
        try:
            inside = subprocess.run(["git", "-C", d, "rev-parse", "--is-inside-work-tree"], capture_output=True, text=True, check=True).stdout.strip()
            if inside != "true":
                continue
            p_remote = subprocess.run(["git", "-C", d, "remote", "get-url", "origin"], capture_output=True, text=True).stdout.strip()
            p_branch = subprocess.run(["git", "-C", d, "rev-parse", "--abbrev-ref", "HEAD"], capture_output=True, text=True).stdout.strip() or "main"
            p_commit = subprocess.run(["git", "-C", d, "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
        except Exception:
            continue
        p_id = str(peer_cfg.get("projectId") or "").strip()
        if p_id and p_id == project_id:
            continue
        targets.append({
            "projectId": p_id,
            "repoUrl": p_remote,
            "branch": p_branch,
            "commit": p_commit,
        })
        if p_id:
            dir_map[p_id] = (d, p_branch)
    return targets, dir_map


peer_targets, repo_dir_map = discover_peer_targets()


def maybe_pull_fix(rec):
    if not do_pull:
        return
    pushed_map = rec.get("pushedCommits") if isinstance(rec.get("pushedCommits"), dict) else {}
    if pushed_map:
        for pid, sha in pushed_map.items():
            if not sha:
                continue
            entry = repo_dir_map.get(pid)
            if entry:
                d, br = entry
                res = subprocess.run(["git", "-C", d, "pull", "--ff-only", "origin", br], capture_output=True, text=True, check=True)
                if not out_json and res.stdout.strip():
                    print(f"[{pid}] {res.stdout.strip()}", file=sys.stderr)
        return
    pushed = (rec.get("pushedCommit") or "").strip()
    if pushed:
        res = subprocess.run(["git", "pull", "--ff-only", "origin", branch], capture_output=True, text=True, check=True)
        if not out_json and res.stdout.strip():
            print(res.stdout.strip(), file=sys.stderr)


def record_cloud_gate_stamp():
    try:
        gate_dir = "/tmp/agy-cloud-gate"
        os.makedirs(gate_dir, exist_ok=True)
        seen_dirs = []
        top = git_toplevel()
        if top:
            seen_dirs.append(top)
        for d, _br in repo_dir_map.values():
            rd = os.path.realpath(d)
            if rd not in seen_dirs:
                seen_dirs.append(rd)
        safe_sess = active_session_id.replace("/", "_") if active_session_id else ""
        for rd in seen_dirs:
            res = subprocess.run(["git", "-C", rd, "rev-parse", "HEAD"], capture_output=True, text=True)
            if res.returncode == 0 and res.stdout.strip():
                head_val = res.stdout.strip() + "\n"
                rhash = hashlib.sha256(rd.encode("utf-8")).hexdigest()[:16]
                with open(os.path.join(gate_dir, f"attempted-{rhash}"), "w", encoding="utf-8") as f:
                    f.write(head_val)
                if safe_sess:
                    with open(os.path.join(gate_dir, f"attempted-{safe_sess}-{rhash}"), "w", encoding="utf-8") as f:
                        f.write(head_val)
    except Exception:
        pass


def print_output_and_exit(rec):
    if rec.get("status") in TERMINAL:
        record_cloud_gate_stamp()
    if out_json:
        print(json.dumps(rec, ensure_ascii=False, indent=2))
    else:
        print(f"handoffId: {rec.get('handoffId')}")
        print(f"status:    {rec.get('status')} (phase={rec.get('phase')})")
        print(f"project:   {rec.get('projectId')} @ {rec.get('branch')}")
        if rec.get("userId"):
            sess_note = f" (session={rec.get('userSessionId')})" if rec.get("userSessionId") else ""
            print(f"user:      {rec.get('userId')}{sess_note}")
        if rec.get("harness"):
            print(f"harness:   {rec.get('harness')}")
        if rec.get("changedProjects"):
            print(f"changedProjects: {', '.join(rec.get('changedProjects'))}")
        if rec.get("pushedCommits"):
            print(f"pushedCommits:   {json.dumps(rec.get('pushedCommits'), ensure_ascii=False)}")
        elif rec.get("pushedCommit"):
            print(f"pushedCommit: {rec.get('pushedCommit')}")
        if rec.get("summary"):
            print(f"summary:\n{rec.get('summary')}")
        if rec.get("error"):
            print(f"error:     {rec.get('error')}")

    st = rec.get("status")
    if st in ("succeeded", "fast_synced"):
        sys.exit(0)
    if st == "blocked":
        sys.exit(2)
    if st in ("queued", "running") and wait_sec == 0:
        sys.exit(0)
    sys.exit(1)


payload = {
    "handoffId": handoff_id,
    "workflowId": workflow_id,
    "projectId": project_id,
    "repoUrl": repo_url,
    "branch": branch,
    "commit": commit_sha,
    "task": task_text,
    "taskType": task_type,
    "mode": mode,
    "resultChannel": channel,
}
if effective_harness:
    payload["harness"] = effective_harness
if active_user_id:
    payload["userId"] = active_user_id
if active_session_id:
    payload["userSessionId"] = active_session_id
if peer_targets:
    payload["targets"] = peer_targets

if channel == "git-ref":
    if resolved_user and active_user_id:
        user_ts = str(int(time.time()))
        git_canonical = f"GIT_REF\n{handoff_id}\n{project_id}\n{branch}\n{commit_sha}\nuser:{active_user_id}\nts:{user_ts}"
        payload["userTimestamp"] = user_ts
        payload["userSignature"] = (
            "sha256="
            + hmac.new(resolved_user["userKey"].encode("utf-8"), git_canonical.encode("utf-8"), hashlib.sha256).hexdigest()
        )
    req_ref = f"agy-collab/req-{handoff_id}"
    res_ref = f"agy-collab/res-{handoff_id}"
    publish_git_ref(req_ref, "request.json", payload)

    if wait_sec == 0:
        print_output_and_exit({"handoffId": handoff_id, "status": "queued", "phase": "git_ref_pushed", "reqRef": req_ref})

    poll_interval = max(2, int(poll_interval_raw or "8"))
    deadline = time.time() + wait_sec
    result_rec = None
    while time.time() < deadline:
        ls_out = run_git(["ls-remote", "--heads", "origin", res_ref]).strip()
        if ls_out:
            run_git(["fetch", "origin", f"refs/heads/{res_ref}"])
            fetch_sha = run_git(["rev-parse", "FETCH_HEAD"]).strip()
            raw = run_git(["show", f"{fetch_sha}:result.json"])
            result_rec = json.loads(raw)
            break
        remaining = deadline - time.time()
        if remaining <= 0:
            break
        time.sleep(min(poll_interval, max(1, int(remaining))))

    if result_rec is None:
        result_rec = {
            "handoffId": handoff_id,
            "projectId": project_id,
            "branch": branch,
            "status": "timeout",
            "phase": "wait_timeout",
            "error": f"等待本地处理超时（>{wait_sec}s）",
        }
    else:
        maybe_pull_fix(result_rec)
        if do_ack:
            delete_git_ref(req_ref)
            delete_git_ref(res_ref)

    print_output_and_exit(result_rec)

# HTTP channel (FRP HTTPS)
poll_interval = max(1, int(poll_interval_raw or "2"))
_, dispatch_res = signed_request("POST", "/api/v1/handoffs", payload, timeout=30)
rec = dispatch_res.get("handoff") or {}

if wait_sec == 0:
    print_output_and_exit(rec)

deadline = time.time() + wait_sec
transient_errors = 0
while rec.get("status") not in TERMINAL:
    remaining = int(deadline - time.time())
    if remaining <= 0:
        rec["status"] = "timeout"
        rec["phase"] = "wait_timeout"
        rec["error"] = f"等待本地处理超时（>{wait_sec}s）"
        break
    chunk_timeout = max(5, min(remaining, 45))
    try:
        _, wait_res = signed_request(
            "GET",
            f"/api/v1/handoffs/{handoff_id}/wait?timeout={chunk_timeout}",
            body_obj=None,
            timeout=chunk_timeout + 15,
        )
        transient_errors = 0
        rec = wait_res.get("handoff") or rec
    except Exception as exc:
        msg = str(exc)
        if any(code in msg for code in ("HTTP 401", "HTTP 403", "HTTP 404")):
            raise
        transient_errors += 1
        if transient_errors >= 8 or time.time() >= deadline:
            raise
        time.sleep(min(max(2, poll_interval), max(1, int(deadline - time.time()))))
        continue
    if rec.get("status") in TERMINAL:
        break
    if time.time() < deadline:
        time.sleep(min(poll_interval, max(1, int(deadline - time.time()))))

if rec.get("status") in TERMINAL:
    maybe_pull_fix(rec)
    if do_ack:
        signed_request("POST", f"/api/v1/handoffs/{handoff_id}/ack", {}, timeout=30)

print_output_and_exit(rec)
PY
fi

# Node.js fallback runtime (when python3 is unavailable in cloud container)
exec node --input-type=module - "$CMD" "$CONFIG_PATH" "$CHANNEL" "$BRIDGE_URL" "$SECRET_FILE" "$PROJECT_ID" "$REPO_URL" "$BRANCH" "$COMMIT_SHA" "$TASK_TEXT" "$TASK_TYPE" "$MODE" "$WORKFLOW_ID" "$HANDOFF_ID" "$WAIT_SEC" "$POLL_INTERVAL" "$DO_PULL" "$DO_ACK" "$ALLOW_NESTED" "$FORCE_LOCAL" "$OUT_JSON" <<'JS'
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const args = process.argv[1] === "-" ? process.argv.slice(2) : process.argv.slice(1);
const [
  cmd,
  configPathArg,
  channelArg,
  bridgeUrlArg,
  secretFileArg,
  projectIdArg,
  repoUrl,
  branch,
  commitSha,
  taskText,
  taskType,
  mode,
  workflowIdArg,
  handoffIdArg,
  waitSecArg,
  pollIntervalRaw,
  doPullRaw,
  doAckRaw,
  allowNestedRaw,
  forceLocalRaw,
  outJsonRaw,
] = args;

const doPull = doPullRaw === "1";
const doAck = doAckRaw === "1";
const allowNested = allowNestedRaw === "1";
const forceLocal = forceLocalRaw === "1";
const outJson = outJsonRaw === "1";

const userArg = String(process.env.AGY_HANDOFF_USER_ARG || "").trim();
const userFileArg = String(process.env.AGY_HANDOFF_USER_FILE_ARG || "").trim();
const userKeyArg = String(process.env.AGY_HANDOFF_USER_KEY_ARG || "").trim();
const sessionArg = String(process.env.AGY_HANDOFF_SESSION_ARG || "").trim();
const harnessArg = String(process.env.AGY_HANDOFF_HARNESS_ARG || "").trim();
const outFileArg = String(process.env.AGY_HANDOFF_OUT_FILE_ARG || "").trim();

const TERMINAL = new Set(["succeeded", "fast_synced", "failed", "blocked", "cancelled"]);
const USER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
const SKIP_SUFFIXES = [".example", ".sample", ".template", ".bak", "~", ".swp", ".tmp"];

function fail(msg, code = 1) {
  console.error(`错误：${msg}`);
  process.exit(code);
}

function expandHome(p) {
  if (!p) return "";
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function gitToplevel() {
  try {
    const out = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return out ? fs.realpathSync(out) : "";
  } catch {
    return "";
  }
}

function detectActiveSession() {
  for (const val of [
    sessionArg,
    process.env.AGY_BRIDGE_SESSION_ID,
    process.env.ANTIGRAVITY_CONVERSATION_ID,
    process.env.CLAUDE_SESSION_ID,
    process.env.CODEX_THREAD_ID,
    process.env.GEMINI_SESSION_ID,
  ]) {
    const s = String(val || "").trim();
    if (s) return s;
  }
  return "";
}

function sanitizeFilenameToken(val) {
  return String(val || "").trim().replace(/[^A-Za-z0-9._@-]+/g, "_").replace(/^[._]+|[._]+$/g, "") || "default";
}

function ensureGitignorePatterns(repoRoot, patterns) {
  if (!repoRoot || !fs.existsSync(path.join(repoRoot, ".git"))) return;
  const giPath = path.join(repoRoot, ".gitignore");
  const existing = fs.existsSync(giPath) ? fs.readFileSync(giPath, "utf8") : "";
  const lines = new Set(
    existing
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#")),
  );
  const toAdd = patterns.filter((p) => !lines.has(p) && !lines.has(`/${p}`));
  if (toAdd.length === 0) return;
  const sep = !existing || existing.endsWith("\n") ? "" : "\n";
  fs.appendFileSync(giPath, `${sep}${toAdd.join("\n")}\n`, "utf8");
}

function isIgnoredTemplateFilename(fname) {
  const low = fname.toLowerCase();
  if (SKIP_SUFFIXES.some((s) => low.endsWith(s))) return true;
  if (low.includes(".example.") || low.includes(".sample.") || low.includes(".template.")) return true;
  return false;
}

function extractFilenameTokens(fname) {
  let stem = fname;
  for (const ext of [".json", ".env", ".txt", ".conf", ".cfg"]) {
    if (stem.toLowerCase().endsWith(ext)) {
      stem = stem.slice(0, -ext.length);
      break;
    }
  }
  const rest = stem.startsWith("current_user") ? stem.slice("current_user".length).replace(/^[._-]+/, "") : stem;
  if (!rest) return [];
  const parts = [rest];
  for (const tok of rest.split(".")) {
    if (tok && !parts.includes(tok)) parts.push(tok);
  }
  return parts;
}

function parseCurrentUserFile(filepath) {
  const real = fs.realpathSync(filepath);
  const st = fs.statSync(real);
  const raw = fs.readFileSync(real, "utf8").trim();
  let userId = "";
  let userKey = "";
  let sessionId = "";
  let harness = "";
  let bridgeUrl = "";
  if (raw.startsWith("{")) {
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("invalid json");
    userId = String(data.userId || data.user || data.id || "").trim();
    userKey = String(data.userKey || data.key || data.signingKey || data.secret || "").trim();
    sessionId = String(data.sessionId || data.conversationId || data.session || "").trim();
    harness = String(data.harness || data.defaultHarness || "").trim();
    bridgeUrl = String(data.bridgeUrl || data.url || "").trim();
  } else {
    const kv = {};
    for (const line of raw.split("\n")) {
      let s = line.trim();
      if (!s || s.startsWith("#")) continue;
      if (s.startsWith("export ")) s = s.slice(7).trim();
      const idx = s.indexOf("=");
      if (idx !== -1) {
        const k = s.slice(0, idx).trim().toUpperCase();
        const v = s.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
        kv[k] = v;
      }
    }
    userId = kv.USER_ID || kv.AGY_BRIDGE_USER || kv.BRIDGE_USER || kv.USER || "";
    userKey = kv.USER_KEY || kv.AGY_BRIDGE_USER_KEY || kv.BRIDGE_USER_KEY || kv.SIGNING_KEY || kv.KEY || "";
    sessionId = kv.SESSION_ID || kv.AGY_BRIDGE_SESSION_ID || kv.CONVERSATION_ID || kv.SESSION || "";
    harness = kv.HARNESS || kv.AGY_BRIDGE_HARNESS || kv.DEFAULT_HARNESS || "";
    bridgeUrl = kv.BRIDGE_URL || kv.AGY_BRIDGE_URL || "";
  }
  return {
    path: real,
    mtime: st.mtimeMs,
    userId,
    userKey,
    sessionId,
    harness,
    bridgeUrl,
    nameTokens: extractFilenameTokens(path.basename(real)),
  };
}

function discoverCurrentUserFiles() {
  const searchDirs = [];
  const top = gitToplevel();
  let cwd = "";
  try { cwd = fs.realpathSync(process.cwd()); } catch { cwd = ""; }
  for (const base of [top, cwd]) {
    if (!base) continue;
    for (const cand of [path.join(base, ".agents"), base]) {
      if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) {
        const rc = fs.realpathSync(cand);
        if (!searchDirs.includes(rc)) searchDirs.push(rc);
      }
    }
  }
  const seen = new Set();
  const valid = [];
  const invalid = [];
  for (const d of searchDirs) {
    let names = [];
    try { names = fs.readdirSync(d).sort(); } catch { continue; }
    for (const name of names) {
      if (!name.startsWith("current_user") || isIgnoredTemplateFilename(name)) continue;
      const full = path.join(d, name);
      try {
        if (!fs.statSync(full).isFile()) continue;
        const real = fs.realpathSync(full);
        if (seen.has(real)) continue;
        seen.add(real);
        const entry = parseCurrentUserFile(real);
        if (entry.userId && entry.userKey) valid.push(entry);
        else invalid.push(real);
      } catch {
        invalid.push(full);
      }
    }
  }
  valid.sort((a, b) => b.mtime - a.mtime);
  return { valid, invalid };
}

function matchesSession(entry, sess) {
  if (!sess) return false;
  if (entry.sessionId && entry.sessionId === sess) return true;
  if (!entry.sessionId && entry.nameTokens.includes(sess)) return true;
  return false;
}

function resolveUserIdentity(bridgeCfg) {
  const activeSess = detectActiveSession();
  const reqUser = String(userArg || process.env.AGY_BRIDGE_USER || "").trim();
  const directKey = String(userKeyArg || process.env.AGY_BRIDGE_USER_KEY || "").trim();
  const explicitFile = String(userFileArg || process.env.AGY_BRIDGE_USER_FILE || "").trim();

  if (explicitFile) {
    const expPath = expandHome(explicitFile);
    if (!fs.existsSync(expPath)) fail(`指定的 current_user 身份文件不存在：${explicitFile}`);
    const entry = parseCurrentUserFile(expPath);
    const uid = reqUser || entry.userId;
    const ukey = directKey || entry.userKey;
    if (!uid || !ukey) fail(`current_user 身份文件缺少 userId 或 userKey：${explicitFile}`);
    if (!USER_ID_RE.test(uid) || uid.includes("..")) fail(`userId 格式不合法：${uid}`);
    return { ...entry, userId: uid, userKey: ukey, sessionId: activeSess || entry.sessionId };
  }

  const { valid: validEntries, invalid: invalidFiles } = discoverCurrentUserFiles();

  if (reqUser && directKey) {
    if (!USER_ID_RE.test(reqUser) || reqUser.includes("..")) fail(`userId 格式不合法：${reqUser}`);
    const matched = validEntries.find((e) => e.userId === reqUser) || null;
    return {
      path: matched ? matched.path : "(cli/env)",
      userId: reqUser,
      userKey: directKey,
      sessionId: activeSess || (matched ? matched.sessionId : ""),
      harness: matched ? matched.harness : "",
      bridgeUrl: matched ? matched.bridgeUrl : "",
    };
  }

  if (validEntries.length === 0) {
    if (invalidFiles.length > 0) fail(`发现格式无效或缺少 userId/userKey 的 current_user 文件：${invalidFiles.join(", ")}`);
    if (reqUser) fail(`指定了 --user ${reqUser}，但未找到对应的 current_user* 密钥文件（请先执行 handoff.sh user-init）`);
    if (bridgeCfg.requireUserAuth) {
      fail("当前项目已开启多用户强制实名验签（requireUserAuth=true），未检测到 current_user* 会话密钥文件。");
    }
    return null;
  }

  let chosen = null;
  if (activeSess && reqUser) {
    const exact = validEntries.filter((e) => e.userId === reqUser && matchesSession(e, activeSess));
    const sessionless = validEntries.filter((e) => e.userId === reqUser && !e.sessionId);
    const anyForUser = validEntries.filter((e) => e.userId === reqUser);
    chosen = exact[0] || sessionless[0] || anyForUser[0] || null;
    if (!chosen) fail(`未找到用户 ${reqUser} 的 current_user* 密钥文件`);
  } else if (activeSess) {
    const sessMatches = validEntries.filter((e) => matchesSession(e, activeSess));
    const sessUsers = [...new Set(sessMatches.map((e) => e.userId))].sort();
    if (sessUsers.length === 1) {
      chosen = sessMatches[0];
    } else if (sessUsers.length > 1) {
      fail(`当前会话 (${activeSess}) 同时匹配到多个用户的 current_user* 文件 (${sessUsers.join(", ")})，请传 --user 明确指定。`);
    } else {
      const allUsers = [...new Set(validEntries.map((e) => e.userId))].sort();
      const sessionless = validEntries.filter((e) => !e.sessionId);
      if (allUsers.length === 1 && sessionless.length > 0) {
        chosen = sessionless[0];
      } else {
        fail(
          `当前会话 (${activeSess}) 未找到匹配的 current_user* 身份文件（检测到其他会话/用户的身份文件: ${allUsers.join(", ")}）。为防止多用户串用密钥签名已拒绝执行。`,
        );
      }
    }
  } else if (reqUser) {
    const userMatches = validEntries.filter((e) => e.userId === reqUser);
    if (userMatches.length === 0) fail(`未找到用户 ${reqUser} 的 current_user* 密钥文件`);
    chosen = userMatches[0];
  } else {
    const allUsers = [...new Set(validEntries.map((e) => e.userId))].sort();
    if (allUsers.length > 1) {
      fail(`检测到多个用户的 current_user* 身份文件 (${allUsers.join(", ")})，但当前未提供会话 ID 或 --user，已拒绝派发。`);
    }
    const sessionless = validEntries.filter((e) => !e.sessionId);
    chosen = sessionless[0] || validEntries[0];
  }

  if (!USER_ID_RE.test(chosen.userId) || chosen.userId.includes("..")) {
    fail(`current_user 文件中的 userId 格式不合法：${chosen.userId}`);
  }
  return { ...chosen, sessionId: activeSess || chosen.sessionId };
}

function loadBridgeConfig() {
  const cands = [];
  if (configPathArg) cands.push(configPathArg);
  else {
    cands.push(path.join(process.cwd(), ".agents", "bridge.json"));
    const top = gitToplevel();
    if (top) cands.push(path.join(top, ".agents", "bridge.json"));
  }
  for (const c of cands) {
    if (c && fs.existsSync(c)) {
      const data = JSON.parse(fs.readFileSync(c, "utf8"));
      if (data && typeof data === "object") return data;
    }
  }
  if (configPathArg) throw new Error(`指定的 bridge.json 不存在：${configPathArg}`);
  return {};
}

const bridgeCfg = loadBridgeConfig();

if (cmd === "user-init") {
  const uid = String(userArg || process.env.AGY_BRIDGE_USER || "").trim();
  const ukey = String(userKeyArg || process.env.AGY_BRIDGE_USER_KEY || "").trim();
  if (!uid || !USER_ID_RE.test(uid) || uid.includes("..")) {
    fail("user-init 需要合法的 --user <userId>（1-64 位字母、数字、._@-）");
  }
  if (ukey.length < 16) {
    fail("user-init 需要合法的 --key <userKey>（至少 16 字符的本地登记用户签名密钥）");
  }
  const sess = detectActiveSession();
  const top = gitToplevel();
  const baseRoot = top || fs.realpathSync(process.cwd());
  let outPath;
  if (outFileArg) {
    outPath = path.resolve(expandHome(outFileArg));
  } else {
    const agentsDir = path.join(baseRoot, ".agents");
    fs.mkdirSync(agentsDir, { recursive: true });
    const fname = sess
      ? `current_user.${sanitizeFilenameToken(sess)}.${sanitizeFilenameToken(uid)}.json`
      : `current_user.${sanitizeFilenameToken(uid)}.json`;
    outPath = path.join(agentsDir, fname);
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const doc = {
    version: 1,
    userId: uid,
    userKey: ukey,
    sessionId: sess,
    harness: harnessArg || String(bridgeCfg.defaultHarness || "").trim(),
    bridgeUrl: bridgeUrlArg.trim(),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(outPath, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  try { fs.chmodSync(outPath, 0o600); } catch {}
  if (top) ensureGitignorePatterns(top, ["current_user*", ".agents/current_user*"]);

  const summaryObj = {
    ok: true,
    userId: uid,
    sessionId: sess,
    harness: doc.harness || "agy",
    userFile: outPath,
    keyConfigured: true,
    keyLength: ukey.length,
  };
  if (outJson) console.log(JSON.stringify(summaryObj, null, 2));
  else {
    console.log(`已写入云端会话身份文件 (0600, gitignored): ${outPath}`);
    console.log(`userId: ${uid} | sessionId: ${sess || "(workspace-default)"} | harness: ${doc.harness || "(继承默认)"}`);
  }
  process.exit(0);
}

const resolvedUser = resolveUserIdentity(bridgeCfg);
const activeUserId = resolvedUser ? resolvedUser.userId : "";
const activeSessionId = (resolvedUser ? resolvedUser.sessionId : "") || detectActiveSession();
const effectiveHarness = (
  harnessArg ||
  process.env.AGY_BRIDGE_HARNESS ||
  (resolvedUser ? resolvedUser.harness : "") ||
  bridgeCfg.defaultHarness ||
  ""
).trim();

const bridgeUrl = (
  bridgeUrlArg ||
  process.env.AGY_BRIDGE_URL ||
  (resolvedUser ? resolvedUser.bridgeUrl : "") ||
  bridgeCfg.bridgeUrl ||
  ""
).trim();
const projectId = (projectIdArg || bridgeCfg.projectId || "").trim();
const channel = (channelArg || bridgeCfg.defaultChannel || "http").trim();

if (cmd === "whoami") {
  const info = {
    authMode: resolvedUser ? "user" : "project",
    userId: activeUserId,
    sessionId: activeSessionId,
    harness: effectiveHarness || "agy",
    sourceFile: resolvedUser ? resolvedUser.path : "",
    projectId,
    bridgeUrl,
    requireUserAuth: Boolean(bridgeCfg.requireUserAuth),
  };
  if (outJson) console.log(JSON.stringify(info, null, 2));
  else {
    console.log(`authMode:   ${info.authMode}`);
    console.log(`userId:     ${info.userId || "(未配置 current_user*，使用项目令牌)"}`);
    console.log(`sessionId:  ${info.sessionId || "(无)"}`);
    console.log(`harness:    ${info.harness}`);
    if (info.sourceFile) console.log(`sourceFile: ${info.sourceFile}`);
    console.log(`projectId:  ${info.projectId || "(自动匹配)"}`);
    console.log(`bridgeUrl:  ${info.bridgeUrl || "(未配置)"}`);
  }
  process.exit(0);
}

function normalizeMarkerRel(markerRel) {
  let cleaned = String(markerRel || ".agy-local").trim().replace(/\\/g, "/").replace(/^\/+/, "");
  while (cleaned.startsWith("./")) cleaned = cleaned.slice(2);
  cleaned = cleaned.replace(/^\/+|\/+$/g, "");
  if (!cleaned || cleaned === ".") cleaned = ".agy-local";
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.includes("..")) return "";
  return parts.join("/");
}

function hasLocalMarker(markerRel) {
  const rel = normalizeMarkerRel(markerRel);
  if (!rel) return false;
  const roots = [];
  let cwdReal = "";
  try { cwdReal = fs.realpathSync(process.cwd()); } catch { cwdReal = ""; }
  for (const cand of [gitToplevel(), cwdReal]) {
    if (cand && !roots.includes(cand)) roots.push(cand);
  }
  for (const root of roots) {
    if (fs.existsSync(path.join(root, ...rel.split("/")))) return true;
  }
  return false;
}

function isRunningOnRegisteredLocalHost() {
  const homeDir = expandHome(process.env.AGY_BRIDGE_HOME || "~/.agy-bridge");
  const cfgPath = path.join(homeDir, "config.json");
  if (!fs.existsSync(cfgPath)) return false;
  let curRoot = gitToplevel();
  if (!curRoot) {
    try { curRoot = fs.realpathSync(process.cwd()); } catch { return false; }
  }
  try {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    for (const p of cfg.projects || []) {
      const rp = p?.repoPath ? expandHome(p.repoPath) : "";
      if (rp && fs.existsSync(rp) && fs.realpathSync(rp) === curRoot) return true;
    }
  } catch {
    return false;
  }
  return false;
}

const waitSec = waitSecArg.trim()
  ? Math.max(0, Number.parseInt(waitSecArg.trim(), 10) || 0)
  : bridgeCfg.defaultWaitSec != null
    ? Math.max(0, Number(bridgeCfg.defaultWaitSec) || 0)
    : 0;

if (cmd === "health") {
  if (!bridgeUrl) fail("请通过 --url、AGY_BRIDGE_URL 或 .agents/bridge.json 指定网关地址。");
  const resp = await fetch(`${bridgeUrl.replace(/\/+$/, "")}/api/v1/health`, { signal: AbortSignal.timeout(15000) });
  if (!resp.ok) fail(`健康检查失败 HTTP ${resp.status}`);
  console.log(await resp.text());
  process.exit(0);
}

if (cmd !== "dispatch") {
  fail(`未知命令 ${cmd}（支持 health | user-init | whoami | dispatch）`);
}

const localMarker = normalizeMarkerRel(bridgeCfg.localMarkerFile || ".agy-local");

if (process.env.AGY_BRIDGE_LOCAL_SESSION === "1" && !allowNested) {
  const skip = {
    handoffId: handoffIdArg || "skipped",
    projectId,
    status: "skipped_nested_local_session",
    phase: "anti_recursion_guard",
    summary: "当前正处于本地协同会话（AGY_BRIDGE_LOCAL_SESSION=1），已自动跳过嵌套派发以防无限递归。",
  };
  console.log(outJson ? JSON.stringify(skip, null, 2) : skip.summary);
  process.exit(0);
}

if (!forceLocal && !allowNested) {
  if (localMarker && hasLocalMarker(localMarker)) {
    const skip = {
      handoffId: handoffIdArg || "skipped",
      projectId,
      status: "skipped_local_marker_present",
      phase: "local_marker_guard",
      localMarkerFile: localMarker,
      summary: `检测到项目存在本地标记文件（${localMarker}），判定为本地环境，已自动跳过云端派发（如需本机强制自测请传 --force-local）。`,
    };
    console.log(outJson ? JSON.stringify(skip, null, 2) : skip.summary);
    process.exit(0);
  }
  if (isRunningOnRegisteredLocalHost()) {
    const skip = {
      handoffId: handoffIdArg || "skipped",
      projectId,
      status: "skipped_already_on_local_host",
      phase: "local_host_guard",
      summary: "检测到当前直接运行在本机已登记仓库内，无需再经公网回环调用本地网关（如需强制自测请传 --force-local）。",
    };
    console.log(outJson ? JSON.stringify(skip, null, 2) : skip.summary);
    process.exit(0);
  }
}

const handoffId = handoffIdArg || `ho-${Math.floor(Date.now() / 1000)}-${crypto.randomBytes(3).toString("hex")}`;
const workflowId = workflowIdArg || handoffId;

function parseEnvSecret(file) {
  if (!file || !fs.existsSync(file)) return "";
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    let s = line.trim();
    if (!s || s.startsWith("#")) continue;
    if (s.startsWith("export ")) s = s.slice(7).trim();
    if (s.startsWith("AGY_BRIDGE_SECRET=")) {
      const v = s.slice("AGY_BRIDGE_SECRET=".length).trim().replace(/^["']|["']$/g, "");
      if (v) return v;
    }
  }
  return "";
}

function loadSecret() {
  if (resolvedUser && resolvedUser.userKey) return resolvedUser.userKey;
  if (secretFileArg) {
    const s = parseEnvSecret(secretFileArg);
    if (!s) throw new Error(`密钥文件中未找到 AGY_BRIDGE_SECRET：${secretFileArg}`);
    return s;
  }
  if (process.env.AGY_BRIDGE_SECRET?.trim()) return process.env.AGY_BRIDGE_SECRET.trim();
  if (String(bridgeCfg.projectToken || "").trim()) return String(bridgeCfg.projectToken).trim();
  return parseEnvSecret(path.join(os.homedir(), ".agy-bridge", "secret.env"));
}

async function signedRequest(method, pathWithQuery, bodyObj = null, timeoutMs = 30000) {
  const secret = loadSecret();
  if (!secret) throw new Error("未找到鉴权密钥");
  if (!bridgeUrl) throw new Error("未指定网关地址");
  const rawBody = bodyObj !== null ? JSON.stringify(bodyObj) : "";
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(12).toString("hex");
  const bodyHash = crypto.createHash("sha256").update(rawBody, "utf8").digest("hex");
  let canonical = `${method.toUpperCase()}\n${pathWithQuery}\n${ts}\n${nonce}\n${bodyHash}`;
  if (activeUserId) canonical += `\nuser:${activeUserId}`;
  const sig = `sha256=${crypto.createHmac("sha256", secret).update(canonical, "utf8").digest("hex")}`;
  const headers = {
    "X-Bridge-Timestamp": ts,
    "X-Bridge-Nonce": nonce,
    "X-Bridge-Signature": sig,
  };
  if (projectId) headers["X-Bridge-Project"] = projectId;
  if (activeUserId) headers["X-Bridge-User"] = activeUserId;
  if (activeSessionId) headers["X-Bridge-Session"] = activeSessionId;
  if (bodyObj !== null) headers["Content-Type"] = "application/json; charset=utf-8";
  const resp = await fetch(`${bridgeUrl.replace(/\/+$/, "")}${pathWithQuery}`, {
    method: method.toUpperCase(),
    headers,
    body: bodyObj !== null ? rawBody : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await resp.text();
  if (!resp.ok) throw new Error(`HTTP ${resp.status} ${pathWithQuery}: ${text}`);
  return JSON.parse(text);
}

function runGit(gitArgs, inputText = undefined) {
  const r = spawnSync("git", gitArgs, { input: inputText, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr || `git ${gitArgs[0]} failed`);
  return String(r.stdout || "");
}

function publishGitRef(refName, filename, payloadObj) {
  const txt = `${JSON.stringify(payloadObj, null, 2)}\n`;
  const blobSha = runGit(["hash-object", "-w", "--stdin"], txt).trim();
  const treeSha = runGit(["mktree"], `100644 blob ${blobSha}\t${filename}\n`).trim();
  const commitOut = runGit(["commit-tree", treeSha, "-m", `agy-collab: ${refName}`], "").trim();
  runGit(["push", "-f", "origin", `${commitOut}:refs/heads/${refName}`]);
}

function deleteGitRef(refName) {
  spawnSync("git", ["push", "origin", `:refs/heads/${refName}`], { encoding: "utf8" });
}

function discoverPeerTargets() {
  const curTop = gitToplevel();
  const groupName = String(bridgeCfg.group || "").trim();
  const noSibs = process.env.AGY_HANDOFF_NO_SIBLINGS === "1";
  const alsoRaw = String(process.env.AGY_HANDOFF_ALSO_REPOS || "")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  const candDirs = [];
  const explicitSet = new Set();
  for (const d of alsoRaw) {
    try {
      const rp = fs.realpathSync(expandHome(d));
      explicitSet.add(rp);
      if (!candDirs.includes(rp)) candDirs.push(rp);
    } catch {
      /* ignore */
    }
  }
  if (groupName && !noSibs && curTop) {
    const parent = path.dirname(curTop);
    try {
      for (const name of fs.readdirSync(parent).sort()) {
        const sub = fs.realpathSync(path.join(parent, name));
        if (sub !== curTop && fs.statSync(sub).isDirectory() && !candDirs.includes(sub)) {
          candDirs.push(sub);
        }
      }
    } catch {
      /* ignore */
    }
  }

  const targets = [];
  const dirMap = new Map();
  if (curTop && projectId) dirMap.set(projectId, { dir: curTop, branch: branch || "main" });

  for (const d of candDirs) {
    const bjPath = path.join(d, ".agents", "bridge.json");
    let peerCfg = {};
    if (fs.existsSync(bjPath)) {
      try {
        peerCfg = JSON.parse(fs.readFileSync(bjPath, "utf8")) || {};
      } catch {
        peerCfg = {};
      }
    }
    if (!explicitSet.has(d)) {
      if (!peerCfg || String(peerCfg.group || "").trim() !== groupName) continue;
      const peerUrl = String(peerCfg.bridgeUrl || "").trim().replace(/\/+$/, "");
      if (peerUrl && bridgeUrl && peerUrl !== bridgeUrl.replace(/\/+$/, "")) continue;
    }
    try {
      const inside = execFileSync("git", ["-C", d, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (inside !== "true") continue;
      const pRemote = execFileSync("git", ["-C", d, "remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      const pBranch = execFileSync("git", ["-C", d, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || "main";
      const pCommit = execFileSync("git", ["-C", d, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      const pId = String(peerCfg.projectId || "").trim();
      if (pId && pId === projectId) continue;
      targets.push({ projectId: pId, repoUrl: pRemote, branch: pBranch, commit: pCommit });
      if (pId) dirMap.set(pId, { dir: d, branch: pBranch });
    } catch {
      /* ignore */
    }
  }
  return { targets, dirMap };
}

const { targets: peerTargets, dirMap: repoDirMap } = discoverPeerTargets();

function maybePullFix(rec) {
  if (!doPull) return;
  const pushedMap = rec?.pushedCommits && typeof rec.pushedCommits === "object" ? rec.pushedCommits : null;
  if (pushedMap && Object.keys(pushedMap).length > 0) {
    for (const [pid, sha] of Object.entries(pushedMap)) {
      if (!sha) continue;
      const entry = repoDirMap.get(pid);
      if (entry) {
        const out = execFileSync("git", ["-C", entry.dir, "pull", "--ff-only", "origin", entry.branch], { encoding: "utf8" }).trim();
        if (!outJson && out) console.error(`[${pid}] ${out}`);
      }
    }
    return;
  }
  const pushed = String(rec?.pushedCommit || "").trim();
  if (pushed) {
    const out = execFileSync("git", ["pull", "--ff-only", "origin", branch], { encoding: "utf8" }).trim();
    if (!outJson && out) console.error(out);
  }
}

function recordCloudGateStamp() {
  try {
    const gateDir = "/tmp/agy-cloud-gate";
    fs.mkdirSync(gateDir, { recursive: true });
    const seen = [];
    const top = gitToplevel();
    if (top) seen.push(top);
    for (const { dir } of repoDirMap.values()) {
      const rd = fs.realpathSync(dir);
      if (!seen.includes(rd)) seen.push(rd);
    }
    const safeSess = activeSessionId ? activeSessionId.replace(/\//g, "_") : "";
    for (const rd of seen) {
      const head = execFileSync("git", ["-C", rd, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (head) {
        const rhash = crypto.createHash("sha256").update(rd).digest("hex").slice(0, 16);
        fs.writeFileSync(path.join(gateDir, `attempted-${rhash}`), `${head}\n`);
        if (safeSess) {
          fs.writeFileSync(path.join(gateDir, `attempted-${safeSess}-${rhash}`), `${head}\n`);
        }
      }
    }
  } catch {
    /* ignore */
  }
}

function printOutputAndExit(rec) {
  if (TERMINAL.has(rec?.status)) recordCloudGateStamp();
  if (outJson) {
    console.log(JSON.stringify(rec, null, 2));
  } else {
    console.log(`handoffId: ${rec.handoffId}`);
    console.log(`status:    ${rec.status} (phase=${rec.phase})`);
    console.log(`project:   ${rec.projectId} @ ${rec.branch}`);
    if (rec.userId) {
      console.log(`user:      ${rec.userId}${rec.userSessionId ? ` (session=${rec.userSessionId})` : ""}`);
    }
    if (rec.harness) {
      console.log(`harness:   ${rec.harness}`);
    }
    if (Array.isArray(rec.changedProjects) && rec.changedProjects.length > 0) {
      console.log(`changedProjects: ${rec.changedProjects.join(", ")}`);
    }
    if (rec.pushedCommits && Object.keys(rec.pushedCommits).length > 0) {
      console.log(`pushedCommits:   ${JSON.stringify(rec.pushedCommits)}`);
    } else if (rec.pushedCommit) {
      console.log(`pushedCommit: ${rec.pushedCommit}`);
    }
    if (rec.summary) console.log(`summary:\n${rec.summary}`);
    if (rec.error) console.log(`error:     ${rec.error}`);
  }
  const st = rec.status;
  if (st === "succeeded" || st === "fast_synced") process.exit(0);
  if (st === "blocked") process.exit(2);
  if ((st === "queued" || st === "running") && waitSec === 0) process.exit(0);
  process.exit(1);
}

const payload = {
  handoffId,
  workflowId,
  projectId,
  repoUrl,
  branch,
  commit: commitSha,
  task: taskText,
  taskType,
  mode,
  resultChannel: channel,
};
if (effectiveHarness) payload.harness = effectiveHarness;
if (activeUserId) payload.userId = activeUserId;
if (activeSessionId) payload.userSessionId = activeSessionId;
if (peerTargets.length > 0) payload.targets = peerTargets;

if (channel === "git-ref") {
  if (resolvedUser && activeUserId) {
    const userTs = String(Math.floor(Date.now() / 1000));
    const gitCanonical = `GIT_REF\n${handoffId}\n${projectId}\n${branch}\n${commitSha}\nuser:${activeUserId}\nts:${userTs}`;
    payload.userTimestamp = userTs;
    payload.userSignature = `sha256=${crypto.createHmac("sha256", resolvedUser.userKey).update(gitCanonical, "utf8").digest("hex")}`;
  }
  const reqRef = `agy-collab/req-${handoffId}`;
  const resRef = `agy-collab/res-${handoffId}`;
  publishGitRef(reqRef, "request.json", payload);
  if (waitSec === 0) {
    printOutputAndExit({ handoffId, status: "queued", phase: "git_ref_pushed", reqRef });
  }
  const pollInterval = Math.max(2, Number.parseInt(pollIntervalRaw || "8", 10) || 8);
  const deadline = Date.now() + waitSec * 1000;
  let resultRec = null;
  while (Date.now() < deadline) {
    const lsOut = runGit(["ls-remote", "--heads", "origin", resRef]).trim();
    if (lsOut) {
      runGit(["fetch", "origin", `refs/heads/${resRef}`]);
      const fetchSha = runGit(["rev-parse", "FETCH_HEAD"]).trim();
      resultRec = JSON.parse(runGit(["show", `${fetchSha}:result.json`]));
      break;
    }
    const remMs = deadline - Date.now();
    if (remMs <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(pollInterval * 1000, Math.max(250, remMs))));
  }
  if (!resultRec) {
    resultRec = {
      handoffId,
      projectId,
      branch,
      status: "timeout",
      phase: "wait_timeout",
      error: `等待本地处理超时（>${waitSec}s）`,
    };
  } else {
    maybePullFix(resultRec);
    if (doAck) {
      deleteGitRef(reqRef);
      deleteGitRef(resRef);
    }
  }
  printOutputAndExit(resultRec);
}

const pollInterval = Math.max(1, Number.parseInt(pollIntervalRaw || "2", 10) || 2);
const dispatchRes = await signedRequest("POST", "/api/v1/handoffs", payload, 30000);
let rec = dispatchRes.handoff || {};

if (waitSec === 0) printOutputAndExit(rec);

const deadline = Date.now() + waitSec * 1000;
let transientErrors = 0;
while (!TERMINAL.has(rec.status)) {
  const remainingSec = Math.floor((deadline - Date.now()) / 1000);
  if (remainingSec <= 0) {
    rec.status = "timeout";
    rec.phase = "wait_timeout";
    rec.error = `等待本地处理超时（>${waitSec}s）`;
    break;
  }
  const chunkTimeout = Math.max(5, Math.min(remainingSec, 45));
  try {
    const waitRes = await signedRequest("GET", `/api/v1/handoffs/${handoffId}/wait?timeout=${chunkTimeout}`, null, (chunkTimeout + 15) * 1000);
    transientErrors = 0;
    rec = waitRes.handoff || rec;
  } catch (err) {
    const msg = String(err?.message || err);
    if (msg.includes("HTTP 401") || msg.includes("HTTP 403") || msg.includes("HTTP 404")) throw err;
    transientErrors += 1;
    if (transientErrors >= 8 || Date.now() >= deadline) throw err;
    await new Promise((r) => setTimeout(r, Math.min(Math.max(2, pollInterval) * 1000, Math.max(200, deadline - Date.now()))));
    continue;
  }
  if (TERMINAL.has(rec.status)) break;
  if (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, Math.min(pollInterval * 1000, Math.max(200, deadline - Date.now()))));
  }
}

if (TERMINAL.has(rec.status)) {
  maybePullFix(rec);
  if (doAck) await signedRequest("POST", `/api/v1/handoffs/${handoffId}/ack`, {}, 30000);
}
printOutputAndExit(rec);
JS
