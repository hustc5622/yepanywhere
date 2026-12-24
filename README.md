<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="site/public/branding/lockup-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="site/public/branding/lockup-light.svg">
    <img src="site/public/branding/lockup-light.svg" alt="Yep Anywhere" height="60">
  </picture>
</p>

<p align="center">
  <em>移动优先。自托管。开源。</em>
</p>

<p align="center">
  <a href="https://yepanywhere.com">yepanywhere.com</a>
</p>

Yep Anywhere 是 Codex、Gemini、Pi（以及兼容保留的 Claude Code）的远程操作界面。它自托管、无需云账号，让智能体继续在你的开发机上运行，你可以从手机上查看进度、处理审批并继续对话。

## 功能

- **跨工具衔接**：查看并继续 CLI、VS Code 或其他工具里启动的会话。不引入新数据库，直接复用 CLI 的会话持久化
- **文件上传**：从手机相册直接发送截图、照片、PDF 和代码文件
- **推送通知**：需要审批时收到提醒，并可在锁屏界面直接响应
- **远程访问**：通过 Tailscale、局域网 IP 或自己的反向代理访问服务器。可选启用基于 cookie 的认证。传输加密由你的部署方式提供（TLS 反向代理或 Tailscale 等可信隧道）；服务本身的 WebSocket 帧是明文，依赖 HTTP upgrade 层的信任边界
- **对话分叉/克隆**：从任意消息节点分出新对话，用来探索替代方案
- **分层收件箱**：需要关注、进行中、最近活动、未读分层展示，少在终端标签页之间来回切换
- **全局活动流**：跨会话查看所有智能体当前在做什么
- **远程设备控制**：通过 WebRTC 把 Android 模拟器和设备串流到手机，支持触控、导航按钮和自适应画质
- **服务端托管进程**：客户端断开不会中断正在运行的任务
- **语音输入**：通过浏览器语音 API 直接和智能体对话
- **移动端性能优化**：语法高亮和 Markdown 渲染在服务端完成

无数据库、无云服务、无账号。100% 开源，采用 MIT 许可证。

## 支持的提供商

| 提供商 | Diff | 审批 | 流式输出 | 说明 |
|--------|------|------|----------|------|
| Codex | 完整支持 | 支持 | 支持 | **默认提供商**，支持 diff 和审批 |
| Gemini | 支持 | 依 provider 模式 | 支持 | 支持 CLI 与 ACP 接入 |
| Pi | 完整支持 | 支持 | 支持 | 通过原生 RPC 与中性 LLM gateway 接入 |
| Claude Code | 完整支持 | 支持 | 支持 | 仅兼容保留：可读取和继续既有会话，但不参与 provider 自动发现 |

## 截图

<p align="center">
  <img src="site/public/screenshots/session-view.png" width="250" alt="会话视图">
  <img src="site/public/screenshots/conversation.png" width="250" alt="对话">
  <img src="site/public/screenshots/approval.png" width="250" alt="审批流程">
</p>
<p align="center">
  <img src="site/public/screenshots/navigation.png" width="250" alt="导航">
  <img src="site/public/screenshots/new-session.png" width="250" alt="新建会话">
  <img src="site/public/screenshots/mobile-diff.png" width="250" alt="移动端 diff 视图">
  <img src="site/public/screenshots/device-stream.png" width="250" alt="远程设备控制">
</p>

**桌面端也很好用。**

<p align="center">
  <img src="site/public/screenshots/desktop.png" width="400" alt="桌面视图">
  <img src="site/public/screenshots/desktop-diff.png" width="400" alt="桌面 diff 视图">
</p>

## 快速开始

如果你已经能安装任一受支持的 coding agent，就能安装 Yep Anywhere。项目不发布 npm 包；可以从本仓库的 GitHub Release 获取 bundle，或从源码运行：

```bash
git clone https://github.com/hustc5622/yepanywhere.git
cd yepanywhere
pnpm install
pnpm build
pnpm start
```

在浏览器打开 http://localhost:3400。应用会自动检测已安装的 CLI 智能体。

### Windows 登录自启动

本地分支保留 Windows 计划任务自启动支持：

```bash
pnpm yep rebuild
pnpm yep enable-autostart
pnpm yep status
```

如需关闭下次登录自启动，运行 `pnpm yep disable-autostart`；它不会停止当前实例。

Windows 部署脚本默认使用根路径 `/`，构建时会把 `YEP_DEPLOY_BASE_PATH`（或 `service-config.json` 的 `BasePath`）作为 `BASE_PATH` 传给前端构建；如需其他路径，请在执行 `pnpm yep rebuild` 前设置。Windows 生产服务的报告目录可在 `%USERPROFILE%\.yep-anywhere\service-config.json` 中通过可选的 `ReportsDir` 配置；也可用 `YEP_REPORTS_DIR` 环境变量覆盖。修改会在服务下次启动时生效。

## 远程访问

服务器运行在你的机器上，客户端会直接连接服务器的 WebSocket。你可以从手机通过自己的网络访问它，例如 Tailscale、局域网 IP，或者带 SSL 终止的反向代理/隧道（如 Caddy）。

如需密码保护，可在设置中启用基于 cookie 的认证；无头环境也可以运行 `yepanywhere --setup-auth "<password>"`。更多细节见 [远程访问文档](docs/project/remote-access.md)。

## 为什么不用手机终端？

当然可以在手机上用终端，但小屏幕阅读等宽文本很吃力，也没有文件上传、推送通知，更难同时查看所有会话。Yep Anywhere 提供更合适的 UI，同时保持自托管，并让代码仍然在你的本地机器上运行。

## 与其他工具对比

这个方向已有不少项目，我们在这里持续跟踪：**[docs/competitive/all-projects.md](docs/competitive/all-projects.md)**

## 开发

构建说明、配置项和更多开发信息见 [DEVELOPMENT.md](DEVELOPMENT.md)。

## TOS 合规

Yep Anywhere 使用 Anthropic 发布的官方 [`@anthropic-ai/claude-agent-sdk`](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk)。我们不处理认证、不伪造请求头，也不操作 OAuth token。你通过自己的 Claude CLI 登录，Yep Anywhere 只是这些会话的远程界面。

更多说明：[我们如何使用 SDK](https://yepanywhere.com/tos-compliance.html) | [2026 年 2 月认证说明](https://yepanywhere.com/sdk-auth-clarification.html)

## Star History

<a href="https://www.star-history.com/#kzahel/yepanywhere&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=kzahel/yepanywhere&type=date&legend=top-left&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=kzahel/yepanywhere&type=date&legend=top-left" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=kzahel/yepanywhere&type=date&legend=top-left" />
  </picture>
</a>

## 许可证

MIT
