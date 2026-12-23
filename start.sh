#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_HOME_DIR="$HOME/.agy-bridge"
HOME_DIR="${AGY_BRIDGE_HOME:-$DEFAULT_HOME_DIR}"
LOG_DIR="$HOME_DIR/logs"
PID_FILE="$LOG_DIR/bridge.pid"
LOG_FILE="$LOG_DIR/bridge.log"
LABEL="com.agy.bridge"
PLIST_FILE="$HOME/Library/LaunchAgents/${LABEL}.plist"
LAUNCH_DOMAIN="gui/$(id -u)"
LAUNCH_SERVICE="${LAUNCH_DOMAIN}/${LABEL}"

resolve_node() {
    if command -v node >/dev/null 2>&1; then
        command -v node
        return 0
    fi
    local nvm_root="${NVM_DIR:-$HOME/.nvm}"
    if [[ -d "$nvm_root/versions/node" ]] && command -v python3 >/dev/null 2>&1; then
        local found
        found="$(python3 - "$nvm_root/versions/node" <<'PY'
import glob, os, re, sys
base = sys.argv[1]
cands = glob.glob(os.path.join(base, '*', 'bin', 'node'))
def ver_key(p):
    d = os.path.basename(os.path.dirname(os.path.dirname(p)))
    return tuple(int(x) for x in re.findall(r'\d+', d))
for c in sorted(cands, key=ver_key, reverse=True):
    if os.path.isfile(c) and os.access(c, os.X_OK):
        print(c); sys.exit(0)
sys.exit(1)
PY
        )" && [[ -n "$found" ]] && { printf '%s\n' "$found"; return 0; }
    fi
    for cand in /opt/homebrew/bin/node /usr/local/bin/node; do
        if [[ -x "$cand" ]]; then
            printf '%s\n' "$cand"
            return 0
        fi
    done
    printf '错误：未找到 Node.js 可执行文件。\n' >&2
    return 1
}

read_port_from_config() {
    if [[ -n "${PORT:-}" ]]; then
        printf '%s\n' "$PORT"
        return 0
    fi
    if [[ -f "$HOME_DIR/config.json" ]] && command -v python3 >/dev/null 2>&1; then
        python3 - "$HOME_DIR/config.json" <<'PY'
import json, sys
try:
    with open(sys.argv[1], 'r', encoding='utf-8') as f:
        d = json.load(f)
    print(int(d.get('server', {}).get('port', 3190)))
except Exception:
    print(3190)
PY
        return 0
    fi
    printf '3190\n'
}

find_lsof() {
    if command -v lsof >/dev/null 2>&1; then
        command -v lsof
    elif [[ -x /usr/sbin/lsof ]]; then
        printf '/usr/sbin/lsof\n'
    else
        return 1
    fi
}

is_bridge_pid() {
    local pid="$1"
    [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null || return 1
    local cmd_args
    cmd_args="$(ps -p "$pid" -o args= 2>/dev/null || true)"
    if [[ "$cmd_args" == *"$ROOT_DIR/src/cli.js"* || "$cmd_args" == *"agy-cloud-bridge"*"src/cli.js"* ]]; then
        return 0
    fi
    if [[ "$cmd_args" == *"src/cli.js"*"start"* ]]; then
        if [[ -n "${LSOF_BIN:-}" ]]; then
            local cwd_info
            cwd_info="$("$LSOF_BIN" -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1 || true)"
            if [[ -z "$cwd_info" || "$cwd_info" == "$ROOT_DIR" ]]; then
                return 0
            fi
        else
            return 0
        fi
    fi
    return 1
}

terminate_pid() {
    local pid="$1"
    if [[ -z "$pid" ]] || ! kill -0 "$pid" 2>/dev/null; then
        return 0
    fi
    printf '检测到运行中的 agy-cloud-bridge 进程（PID %s），正在终止...\n' "$pid"
    kill -TERM "$pid" 2>/dev/null || true
    for _ in $(seq 1 25); do
        if ! kill -0 "$pid" 2>/dev/null; then
            return 0
        fi
        sleep 0.2
    done
    if kill -0 "$pid" 2>/dev/null; then
        printf '进程（PID %s）未响应 SIGTERM，强制终止（SIGKILL）...\n' "$pid"
        kill -KILL "$pid" 2>/dev/null || true
        sleep 0.2
    fi
}

use_launchd() {
    [[ "$(uname -s)" == "Darwin" ]] \
        && [[ "${AGY_BRIDGE_NO_LAUNCHD:-0}" != "1" ]] \
        && [[ "$HOME_DIR" == "$DEFAULT_HOME_DIR" ]] \
        && [[ -f "$PLIST_FILE" ]]
}

stop_existing_bridge() {
    local had_running=0

    # 1. Collect currently listening PIDs before unloading LaunchAgent so we can log & ensure exit
    local pre_pids=""
    if [[ -n "${LSOF_BIN:-}" ]]; then
        pre_pids="$("$LSOF_BIN" -nP -tiTCP:"$BRIDGE_PORT" -sTCP:LISTEN 2>/dev/null || true)"
    fi

    if use_launchd; then
        if launchctl print "$LAUNCH_SERVICE" >/dev/null 2>&1; then
            had_running=1
            printf '正在卸载运行中的 LaunchAgent（%s）...\n' "$LABEL"
            launchctl bootout "$LAUNCH_DOMAIN" "$PLIST_FILE" >/dev/null 2>&1 || true
        fi
    fi

    # 2. Stop PID recorded in bridge.pid
    if [[ -f "$PID_FILE" ]]; then
        local old_pid
        old_pid="$(cat "$PID_FILE" 2>/dev/null || true)"
        if [[ -n "$old_pid" ]] && kill -0 "$old_pid" 2>/dev/null; then
            had_running=1
            terminate_pid "$old_pid"
        fi
        rm -f "$PID_FILE"
    fi

    # 3. Stop any previously captured or remaining port listeners / matching cli.js processes
    for cand_pid in $pre_pids $(pgrep -f "src/cli.js start" 2>/dev/null || true); do
        [[ -n "$cand_pid" ]] || continue
        if is_bridge_pid "$cand_pid"; then
            had_running=1
            terminate_pid "$cand_pid"
        fi
    done

    if [[ -n "${LSOF_BIN:-}" ]]; then
        for _ in $(seq 1 15); do
            local rem_pids
            rem_pids="$("$LSOF_BIN" -nP -tiTCP:"$BRIDGE_PORT" -sTCP:LISTEN 2>/dev/null || true)"
            [[ -z "$rem_pids" ]] && break
            for lpid in $rem_pids; do
                if is_bridge_pid "$lpid"; then
                    had_running=1
                    terminate_pid "$lpid"
                else
                    local cmd_args
                    cmd_args="$(ps -p "$lpid" -o args= 2>/dev/null || true)"
                    printf '错误：端口 %s 已被其他非网关进程占用（PID %s: %s）。\n' "$BRIDGE_PORT" "$lpid" "$cmd_args" >&2
                    exit 1
                fi
            done
            sleep 0.2
        done
    fi

    if [[ "$had_running" -eq 1 ]]; then
        printf '旧 agy-cloud-bridge 实例已清理完毕。\n'
    fi
}

NODE_BIN="$(resolve_node)"
BRIDGE_PORT="$(read_port_from_config)"
LSOF_BIN="$(find_lsof || true)"
mkdir -p "$LOG_DIR"

ACTION="${1:-start}"

case "$ACTION" in
    stop)
        stop_existing_bridge
        printf 'agy-cloud-bridge 已停止。\n'
        exit 0
        ;;
    status)
        if [[ -n "$LSOF_BIN" ]] && "$LSOF_BIN" -nP -iTCP:"$BRIDGE_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
            "$LSOF_BIN" -nP -iTCP:"$BRIDGE_PORT" -sTCP:LISTEN
            /usr/bin/curl --noproxy '*' -sS "http://127.0.0.1:${BRIDGE_PORT}/api/v1/health" || true
            printf '\n'
            exit 0
        else
            printf 'agy-cloud-bridge 当前未运行（端口 %s 未监听）。\n' "$BRIDGE_PORT"
            exit 1
        fi
        ;;
    start|restart)
        stop_existing_bridge
        ;;
    *)
        printf '用法：%s [start|restart|stop|status]\n' "$0" >&2
        exit 1
        ;;
esac

new_pid=""
if use_launchd; then
    launchctl bootstrap "$LAUNCH_DOMAIN" "$PLIST_FILE"
    launchctl enable "$LAUNCH_SERVICE" >/dev/null 2>&1 || true
    launchctl kickstart -k "$LAUNCH_SERVICE"
else
    new_pid="$(python3 - "$NODE_BIN" "$ROOT_DIR" "$LOG_FILE" "$HOME_DIR" "$BRIDGE_PORT" <<'PY'
import os, subprocess, sys
node_bin, root_dir, log_file, home_dir, port = sys.argv[1:6]
env = os.environ.copy()
for k in ('http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'):
    env.pop(k, None)
env['AGY_BRIDGE_HOME'] = home_dir
env['PORT'] = port
env['HOST'] = '127.0.0.1'
env['NODE_ENV'] = 'production'
with open(log_file, 'ab') as log:
    proc = subprocess.Popen(
        [node_bin, os.path.join(root_dir, 'src', 'cli.js'), 'start'],
        cwd=root_dir,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=log,
        stderr=subprocess.STDOUT,
        start_new_session=True,
        close_fds=True,
    )
print(proc.pid)
PY
    )"
fi

ready=0
for _ in $(seq 1 30); do
    if [[ -n "$new_pid" ]] && ! kill -0 "$new_pid" 2>/dev/null; then
        printf '网关启动失败，请查看日志：%s\n' "$LOG_FILE" >&2
        rm -f "$PID_FILE"
        exit 1
    fi
    if /usr/bin/curl --noproxy '*' -sSf "http://127.0.0.1:${BRIDGE_PORT}/api/v1/health" >/dev/null 2>&1; then
        ready=1
        break
    fi
    sleep 0.2
done

if [[ "$ready" -ne 1 ]]; then
    printf '网关健康检查超时，请查看日志：%s\n' "$LOG_FILE" >&2
    exit 1
fi

if [[ -z "$new_pid" && -n "$LSOF_BIN" ]]; then
    new_pid="$("$LSOF_BIN" -nP -tiTCP:"$BRIDGE_PORT" -sTCP:LISTEN 2>/dev/null | head -n 1 || true)"
fi
[[ -n "$new_pid" ]] && echo "$new_pid" > "$PID_FILE"

printf 'agy-cloud-bridge 协同网关已启动（PID %s）\n' "${new_pid:-unknown}"
printf '监听地址: http://127.0.0.1:%s\n' "$BRIDGE_PORT"
printf '日志文件: %s\n' "$LOG_FILE"
