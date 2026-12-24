# 部署模式说明

本机 macOS 生产部署使用上游 `scripts/deploy.sh` / `scripts/redeploy-server.sh` 与 `scripts/install-launchagents.sh` 管理；`yep.sh` 只是轻薄封装。Windows 端使用 `scripts/deploy.ps1`、`scripts/yep.ps1` 与 Task Scheduler 监督脚本（`scripts/run-yepanywhere.ps1` / `scripts/watch-yepanywhere.ps1`）管理。

## 模式对比

| 项目 | 开发模式 | 生产模式（macOS） | 生产模式（Windows） |
|------|----------|-------------------|---------------------|
| 启动方式 | `pnpm dev` | LaunchAgent 运行 `dist/npm-package` 的独立 Bundle（`--port` 取 `YEP_DEPLOY_PORT`） | 计划任务运行 `dist/npm-package` 的独立 Bundle（默认任务名 `YepAnywhereServer`，可用 `YEP_TASK_NAME` 覆盖） |
| 默认端口 | 3400 | 8022（本机通过 `.env.deploy.local` 设为 8030） | 8022（`YEP_DEPLOY_PORT`） |
| 默认 Base Path | `/yep` | `/yep` | `/`（`YEP_DEPLOY_BASE_PATH` 或 `service-config.json` 的 `BasePath`） |
| 本地部署入口 | `scripts/deploy.sh --dev-server` | `scripts/deploy.sh --server-only` / `scripts/redeploy-server.sh` | `scripts/deploy.ps1 --server-only` / `pnpm yep rebuild` |
| 自启动与常驻 | — | `scripts/install-launchagents.sh`（`RunAtLoad` + `KeepAlive` 崩溃自愈） | `scripts/install-task-scheduler.ps1` / `uninstall-task-scheduler.ps1`（登录触发器 + 看门狗） |

## 常用命令（macOS）

```bash
# 完整部署 / 重建并重启生产服务（上游部署链）
scripts/deploy.sh --server-only

# 只重启当前已部署的 Bundle（不重新构建）
scripts/deploy.sh --server-only --restart-only

# 写入/修复登录自启动 LaunchAgent（不启动当前实例）
scripts/install-launchagents.sh --server-only --no-start

# 移除全部登录自启动 LaunchAgent（会停止对应实例；当前 server 与 codex-bridge 都会移除）
scripts/uninstall-launchagents.sh
```

只移除 server 的持久 plist 且不停止当前实例可用 `bash yep.sh disable-autostart`（不会删除 `com.yueyuan.yepanywhere.codex-bridge.plist`）。

## 轻量封装 `yep.sh`

```bash
bash yep.sh rebuild          # 等价于 scripts/deploy.sh --server-only
bash yep.sh start-prod       # 启动已安装的生产 LaunchAgent
bash yep.sh restart-prod     # scripts/deploy.sh --server-only --restart-only
bash yep.sh stop-prod        # 停止当前已加载的生产实例（保留 plist）
bash yep.sh status           # LaunchAgent 状态与 /health、/build-info.json
bash yep.sh enable-autostart # scripts/install-launchagents.sh --server-only --no-start
bash yep.sh disable-autostart
```

开发模式请直接运行 `pnpm dev`；`yep.sh` 不再实现自己的构建、依赖安装、Bundle 交换或重启逻辑。

## 常用命令（Windows）

```powershell
# 完整检查、暂存构建、交换并重启生产任务
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/deploy.ps1 --server-only
pnpm yep rebuild             # 等价入口

# 只重启现有生产任务（不重新构建）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/deploy.ps1 --restart-only

# 服务生命周期与自启动
pnpm yep status
pnpm yep start-prod
pnpm yep stop-prod
pnpm yep restart-prod
pnpm yep enable-autostart
pnpm yep disable-autostart
```

`yep.ps1` 不带参数时只显示帮助，不再提供交互菜单；`pnpm yep` 通过 `yep.mjs` 转发到它。Windows 托管模式的生产服务配置存放在 `%USERPROFILE%\.yep-anywhere\service-config.json`，也可用 `YEP_SERVICE_CONFIG_PATH` 覆盖；日志与 `prod-process.json` 位于 `%USERPROFILE%\.yep-anywhere\logs`。上面这些 Windows 生命周期脚本按看门狗托管任务（`watch-yepanywhere.ps1` + `service-config.json` + `prod-process.json`）建模；如果机器上运行的是旧式直启 node 的计划任务（没有 `service-config.json` / `prod-process.json`，例如直接执行 `cli.js --port 8001`），不要直接执行 `deploy.ps1`、`enable-autostart` 或 `disable-autostart`（会按托管模式拒绝停止或重注册任务），应先停止服务后手工交换 Bundle，或单独迁移到托管任务。

## 配置与端口

macOS 部署脚本会加载仓库根目录的 `.env.deploy.local`（或 `YEP_DEPLOY_ENV_FILE` 指定的文件）；Windows 通过环境变量或 `service-config.json` 配置。本机 macOS 配置端口 `YEP_DEPLOY_PORT=8030`；未指定 `YEP_DEPLOY_BASE_PATH` 时默认使用 `/yep`，与 `build-bundle.ts`、Vite 构建客户端资源路径以及 `scripts/redeploy-server.sh` 的默认值一致。若确需根路径部署，请在构建与重启时显式传入 `YEP_DEPLOY_BASE_PATH=/`，不要在 `/yep` 实例上混用默认 `/` 构建。

Windows 部署脚本默认 `BasePath=/`；`deploy.ps1` 会把归一化后的部署 Base Path 作为 `BASE_PATH` 传给 `pnpm build:bundle`，并校验暂存 Bundle 的 `build-info.json` 与部署配置一致。`build-bundle.ts` 在未设置 `BASE_PATH` 时默认 `/yep`，因此不要绕过部署脚本直接执行裸 `pnpm build:bundle` 后替换 Windows 生产包。Codex bridge 默认端口 `4510`（`YEP_CODEX_BRIDGE_PORT`）；Claude bridge sidecar 已移除，配置中的 `ClaudePort`（默认 `4520`）仅作为兼容字段保留。BasePath 请始终以 `/` 开头（如 `/` 或 `/yep`），避免环境变量归一化与托管配置校验不一致。

LaunchAgent 由 `scripts/install-launchagents.sh` 生成：`RunAtLoad=true`，`KeepAlive` 仅在异常退出时重启（`SuccessfulExit=false`），并写入 `BASE_PATH`、端口、日志路径等环境变量。不要手工添加重复的 `KeepAlive` 键。

## 日志与状态

- 生产输出/错误日志（macOS）：`~/.yep-anywhere/logs/server-launchd.out.log`、`~/.yep-anywhere/logs/server-launchd.err.log`
- Codex bridge（4510）日志（macOS）：`~/.yep-anywhere/logs/codex-bridge-launchd.out.log` / `.err.log`
- 开发日志：`~/.yep-anywhere/logs/dev-console.log`、`~/.yep-anywhere/logs/server.log`
- Windows 托管模式（watchdog）日志：`%USERPROFILE%\.yep-anywhere\logs\server.out.log` / `server.err.log`，进程清单为同目录 `prod-process.json`；旧式直启 `cli.js` 的任务将应用日志写入 `%USERPROFILE%\.yep-anywhere\logs\server.log`
- `bash yep.sh status` 或在浏览器访问 `http://127.0.0.1:8030/yep/` 检查服务；Windows 用 `pnpm yep status`。
