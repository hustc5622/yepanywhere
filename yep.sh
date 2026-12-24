#!/usr/bin/env bash

# Thin macOS convenience wrapper around the upstream deploy and LaunchAgent
# scripts. Production rebuild/deploy lives in scripts/deploy.sh and
# scripts/redeploy-server.sh.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$SCRIPT_DIR"
SERVER_LABEL="${YEP_LAUNCHD_SERVER_LABEL:-com.yueyuan.yepanywhere.server}"
USER_DOMAIN="gui/$(id -u)"
SERVER_PLIST="$HOME/Library/LaunchAgents/$SERVER_LABEL.plist"
ENV_FILE="${YEP_DEPLOY_ENV_FILE:-$REPO_ROOT/.env.deploy.local}"

usage() {
  cat <<'EOF'
Yep Anywhere macOS 轻量入口（生产部署由上游 scripts/deploy.sh / redeploy-server.sh 完成）

用法:
  bash yep.sh <命令>

命令:
  rebuild             调用 scripts/deploy.sh --server-only（重建并重启生产服务）
  start-prod          启动已安装的生产 LaunchAgent
  restart-prod        调用 scripts/deploy.sh --server-only --restart-only
  stop-prod           停止当前已加载的生产 LaunchAgent（保留自启动配置）
  status              查看 LaunchAgent 状态与健康检查
  enable-autostart    使用 scripts/install-launchagents.sh 写入登录自启动 plist
  disable-autostart   删除持久 plist（不停止当前已加载实例）
  help                显示帮助

开发模式请直接使用: pnpm dev
完整部署/预检请使用: scripts/deploy.sh（例如 scripts/deploy.sh --server-only）
EOF
}

env_value() {
  local key="$1"
  if [[ -n "${!key:-}" ]]; then
    printf '%s' "${!key}"
    return 0
  fi
  [[ -f "$ENV_FILE" ]] || return 0
  local line value
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line#"${line%%[![:space:]]*}"}"
    [[ -z "$line" || "$line" == \#* ]] && continue
    line="${line#export }"
    if [[ "${line%%=*}" == "$key" ]]; then
      value="${line#*=}"
      value="${value%"${value##*[![:space:]]}"}"
      value="${value#\"}"
      value="${value%\"}"
      value="${value#\'}"
      value="${value%\'}"
      printf '%s' "$value"
      return 0
    fi
  done <"$ENV_FILE"
}

launchd_loaded() {
  [[ "$(uname -s)" == "Darwin" ]] && command -v launchctl >/dev/null 2>&1 &&
    launchctl print "$USER_DOMAIN/$SERVER_LABEL" >/dev/null 2>&1
}

require_plist() {
  if [[ ! -f "$SERVER_PLIST" ]]; then
    echo "未找到生产 LaunchAgent：$SERVER_PLIST" >&2
    echo "请先运行: pnpm yep enable-autostart" >&2
    return 1
  fi
}

status() {
  local port plist_port base_path base_url pid keep_alive run_at_load health build
  port="$(env_value YEP_DEPLOY_PORT)"
  if [[ -f "$SERVER_PLIST" ]]; then
    plist_port="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:3' "$SERVER_PLIST" 2>/dev/null || true)"
    port="${port:-$plist_port}"
  fi
  port="${port:-8022}"
  base_path=""
  if [[ -f "$SERVER_PLIST" ]]; then
    base_path="$(/usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:BASE_PATH' "$SERVER_PLIST" 2>/dev/null || true)"
  fi
  base_path="${base_path:-/yep}"
  if [[ "$base_path" == "/" || -z "$base_path" ]]; then
    base_url="http://127.0.0.1:${port}"
  else
    base_url="http://127.0.0.1:${port}${base_path%/}"
  fi

  echo "plist: $SERVER_PLIST"
  if [[ -f "$SERVER_PLIST" ]]; then
    run_at_load="$(/usr/libexec/PlistBuddy -c 'Print :RunAtLoad' "$SERVER_PLIST" 2>/dev/null || true)"
    keep_alive="$(/usr/libexec/PlistBuddy -c 'Print :KeepAlive' "$SERVER_PLIST" 2>/dev/null | tr '\n' ' ' || true)"
    echo "RunAtLoad: ${run_at_load:-unknown}"
    echo "KeepAlive: ${keep_alive:-unknown}"
  fi

  if launchd_loaded; then
    pid="$(launchctl print "$USER_DOMAIN/$SERVER_LABEL" 2>/dev/null |
      awk '$1 == "pid" && $2 == "=" { print $3; exit }' || true)"
    echo "LaunchAgent: loaded${pid:+ (pid $pid)}"
  else
    echo "LaunchAgent: not loaded"
  fi

  if health="$(curl -fsS --max-time 3 "${base_url}/health" 2>/dev/null)"; then
    echo "health: $health"
  else
    echo "health: unavailable (${base_url}/health)"
  fi
  if build="$(curl -fsS --max-time 3 "${base_url}/build-info.json" 2>/dev/null)"; then
    echo "build-info: $(printf '%s' "$build" | tr -d '\n')"
  fi
}

start_prod() {
  if launchd_loaded; then
    echo "生产 LaunchAgent 已加载；如需重启请运行: pnpm yep restart-prod"
    return 0
  fi
  require_plist
  "$REPO_ROOT/scripts/deploy.sh" --server-only --restart-only "$@"
}

stop_prod() {
  if ! launchd_loaded; then
    echo "生产 LaunchAgent 未加载"
    return 0
  fi
  launchctl bootout "$USER_DOMAIN/$SERVER_LABEL"
  echo "已停止生产 LaunchAgent（自启动 plist 保留）"
}

rebuild_prod() {
  "$REPO_ROOT/scripts/deploy.sh" --server-only "$@"
}

restart_prod() {
  require_plist
  "$REPO_ROOT/scripts/deploy.sh" --server-only --restart-only "$@"
}

enable_autostart() {
  "$REPO_ROOT/scripts/install-launchagents.sh" --server-only --no-start "$@"
}

disable_autostart() {
  if [[ -f "$SERVER_PLIST" ]]; then
    rm -f "$SERVER_PLIST"
    echo "已删除持久 LaunchAgent：$SERVER_PLIST"
  else
    echo "未找到持久 LaunchAgent：$SERVER_PLIST"
  fi
  echo "当前已加载的生产实例未被停止。"
}

main() {
  local command="${1:-help}"
  if [[ $# -gt 0 ]]; then
    shift
  fi
  case "$command" in
    rebuild) rebuild_prod "$@" ;;
    start-prod) start_prod "$@" ;;
    restart-prod) restart_prod "$@" ;;
    stop-prod|stop) stop_prod "$@" ;;
    status) status "$@" ;;
    enable-autostart|enable-launchd) enable_autostart "$@" ;;
    disable-autostart) disable_autostart "$@" ;;
    menu|help|-h|--help) usage ;;
    start-dev|stop-dev|restart-dev)
      echo "开发模式请直接运行 pnpm dev；需要热重载切换生产端口请使用 scripts/deploy.sh --dev-server" >&2
      return 2
      ;;
    *)
      echo "未知命令: $command" >&2
      usage >&2
      return 2
      ;;
  esac
}

main "$@"
