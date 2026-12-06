# Cursor 接入

Cursor 使用本机 `agent acp`，账号来自 Cursor CLI 的现有登录。新建页显示账号、套餐、账期、套餐内用量、Cursor 模型/第三方模型用量，以及已启用的按量消费。刷新会重新检查登录和运行时状态；登录失效时显示 `agent login` 指引。

## 数据来源

- 身份：`agent status --format json`。当 CLI 拉取远端用户详情超时，使用与当前未过期 access token 的 `sub` 严格匹配的 `cli-config.json.authInfo` 恢复身份；无法确认时显示查询失败，不误报未登录。CLI 明确返回未登录时不使用此回退。
- 额度：`https://cursor.com/api/usage-summary`，这是 Cursor 控制台使用的内部接口，并非稳定的公开 API。只展示接口实际返回的指标；缺失数据不补零，也不根据套餐价格推算。
- macOS 凭据：只读 Keychain 中 `cursor-access-token` / `cursor-user`，不读取或轮换 refresh token，也不复制凭据到项目、响应或日志。Cookie 的用户标识来自 access token 的 JWT `sub`，不能使用 CLI 返回的数字 `userId`。
- 默认缓存 60 秒并合并并发查询。刷新失败时，仅为同一账号保留上次成功的用量并标明时间和过期状态；退出或换号会丢弃旧账号的数据。API key 登录无法提供控制台凭据时显示控制台入口。
- 前端账号请求遇到网络、服务端或登录状态查询的临时故障时，最多自动重试 3 次；重连、恢复页面或网络后重新查询，手动重试入口在用量区折叠时也可见。首次查询失败沿用 provider 列表里的账号身份，收到明确退出登录的结果后立即清除。

## 会话与部署

- 权限模式为“修改前先询问”“计划模式”“本会话自动允许”。后者由 Yep 对 Cursor 发来的工具请求逐次返回 `allow_once`，不写入全局规则，可随时切回询问；原生拒绝规则不会变成可批准请求，提问和计划确认仍交给用户。CLI 的 `--force / --yolo` 是 ACP 无法动态切换的启动参数，本接入不以该参数实现会话模式。
- 工具审批保留 ACP `options`；仅在 Cursor 提供 `allow_always` 时显示“始终允许”，用户选择后原样返回对应的 `optionId`，由 Cursor 保存命令、路径或工具的允许规则。普通“是”始终只返回 `allow_once`，不会扩大为永久批准；命令请求仅携带标题时也展示实际命令。

- 模型目录通过只读 ACP 扩展 `cursor/list_available_models` 获取，保留原生 `configOptions` 的参数名、默认值和支持选项，不再把思考强度、Fast 等组合展开成数百个模型。目录读取不创建会话或调用交互登录，15 秒超时并合并并发读取；旧 CLI 不支持该扩展时回退到 `--list-models`。
- 新建页沿用 Codex 的模型下拉和 Fast 开关样式，思考开关、强度、上下文仅在模型声明支持时出现。Cursor Fast 使用它自己的 `fast` 参数，不借用 Codex 的 `serviceTier`。完整选择以 CLI 原生表达式保存，例如 `gpt-5.6-sol[context=1m,reasoning=xhigh,fast=true]`，创建会话时原样传给 `--model`。“设为默认”保存在 `newSessionDefaults.byProvider.cursor`，与权限一起恢复；旧版组合 ID 保留到用户主动重新选择模型。

- 等待 ACP 完成初始化并返回真实会话 ID，最长 30 秒，避免把临时 ID 交给上传/发送流程。
- 回复、取消和失败都结束本轮；逐步转发正文，并复用已有提问、工具审批和计划审批面板。单次批准不会升级为永久授权。
- 历史同时只读支持三类本机原生会话存储：`~/.cursor/acp-sessions/<id>/store.db`（`agent acp`）、`~/.grok/agent-host-daemon/sessions/<id>/session.sqlite`（Cursor App 3.32+ Agents 界面 / Molten 守护进程，兼容 `manifestVersion: 1` 与 `manifestVersion: 2` 线性拆分根结构，自动过滤 `data.sqlite` 中记录的 `subagentChild` / `sideChat` 子会话及已归档会话）以及 `~/.cursor/chats/<md5(cwd)>/<id>/store.db`（终端交互式 `agent`）；保留工具调用、参数、结果和失败状态，缓存修订同时追踪 SQLite WAL 与 `meta.json`。在 Yep 中对来自 Cursor App 或交互终端的会话发送后续消息时，会在调用 `agent acp` `session/load` 前只读将其物化（或在未分叉时增量追平）到 `~/.cursor/acp-sessions/<id>/{meta.json,store.db}` 以完成无缝接管；若需在终端使用 `agent --resume <id>` 接管 Cursor App 会话，可执行 `npx tsx scripts/import-cursor-app-sessions.ts --session <id>`。Cursor 有些模型仅在历史里保存加密思考签名，不能从签名恢复思考正文。
- Cursor App 置顶只读同步：守护进程 `sessions/<id>/meta.json` 的 `pinnedAtMs`（Cursor App 侧栏 Pin，取消置顶写 `null`）透传为会话的 `isProviderPinned`，与 Yep 自己的置顶（`isStarred`，存于 `session-metadata.json`）完全独立：Yep 不写回 Cursor，Yep 内置顶/取消置顶也不改变 Cursor 的状态。会话被物化到 `acp-sessions` 后仍沿用守护进程记录的置顶。展示上，侧栏和全部会话页按 Yep 置顶 → Cursor 置顶 → 其余排序，旧的 Cursor 置顶会话与 Yep 置顶一样不受 24 小时/年龄窗口和首屏分页截断（`includePinned`），并用 Cursor 紫色描边徽标区分于 Yep 的绿色置顶；全部会话页仅在存在此类会话时出现「Cursor 内置顶」筛选，自动归档同样跳过它们。置顶只改写 `meta.json`、不改变 `updatedAtMs`，因此不会把会话当作新活动顶到列表最前；会话索引把置顶位并入缓存指纹（scope `multi-source-v3`）以便及时失效。
- 上下文用量从最新根节点 `ConversationStateStructure.token_details` 读取 `used_tokens`、`max_tokens` 和 `breakdown`，输入框显示用量，点击查看原生分类估算。现有展示流读取到新快照后推送用量，重连时重放最近值，不增加独立轮询或模型请求。只跟随最新根，压缩后允许数值下降，不累加历史根或子智能体。协议已对照本机 CLI `2026.10.01-e373342` 的 `index.js` 与只读数据库核实；缺失/不兼容时不虚构用量或窗口，不把 Desktop 的窗口配置直接套给 CLI。持久化分类快照必须与当前总量和窗口一致，否则只显示总量。
- 展开实时思考时按 ACP 消息 ID 读取有大小上限的正文缓存；Web 重启或缓存失效后，从保留期内的 runtime 日志恢复。原生数据库的哈希 ID 不用于查找实时消息。若日志也已淘汰，不推测或还原加密思考。
- 思考作为独立时间线条目展示，只有两段思考或正文之间的连续工具调用才合并成集合。历史补回思考时按具体 `toolCallId` 拆分集合；正文定位跟随同一流式消息的完整内容，不能固定在最早的短片段。思考恢复和详情读取使用会话范围的 `allProcesses` 日志查询，覆盖续聊前的运行进程；普通断线重放仍只使用最新进程及其序号。
- 原生历史通常不含工具起止时间。工具计时按 `turnId + toolCallId` 从实时状态和保留日志补齐，优先使用消息时间，缺失时使用日志接收时间；展示的是 Yep 观察到的调用至结果间隔，集合按各调用耗时求和（并行调用分别计入）。原生历史刷新后保留计时，重复更新不重置开始时间或延长结束时间；仅有结果或起止时间相同的记录不推算耗时。
- Cursor 会将部分后端错误输出为独立正文（例如 `Error: RetriableError: [resource_exhausted] Error`），再返回 `end_turn`。Yep 将这类已知错误记为失败，并从旧 runtime 日志恢复错误提示；不会因此自动续发可能带有写操作的任务。
- 手动归档移动完整 `acp-sessions` 会话目录，包含 `store.db`、WAL/SHM、`meta.json` 及附件；恢复同样按目录进行，原位置存在时拒绝覆盖。尚未物化到 `acp-sessions` 的 Cursor App 守护进程会话（`session.sqlite`）由 Cursor App 管理，Yep 不直接移动其目录。执行中的会话仍遵守通用归档限制。
- ACP 流式 UUID 与原生历史 ID 不同，通过原生会话内的回合序号限定对齐范围，避免把上一轮相同回答误认为本轮已经落盘。
- 外置 runtime 在状态接口公布已启用 provider 和 Cursor 接入版本。仅包含 provider 名称不能证明已加载最新修复；版本过旧时提示更新，API 返回带错误码的 503。需要在允许中断活跃会话的窗口更新 runtime，不能只更新 Web。
- 旧版 VS Code 侧栏聊天（`state.vscdb`）、Cloud Agents、会话分支和多账号切换不在当前接入范围内。

## 参考

- [Cursor 官方 ACP 文档](https://cursor.com/docs/cli/acp)：认证、会话、权限与扩展请求。
- [Brink 的 Cursor 实现](https://github.com/semihtalii/brink/blob/main/Sources/Brink/CursorProvider.swift)：CLI Keychain 凭据及控制台用量接口。Cookie 身份以本机实测结果修正。
- [CodexBar 的 Cursor 文档](https://github.com/steipete/CodexBar/blob/main/docs/cursor.md)：用量字段、账期与未知数据的处理。
- [Codeg 的 Cursor parser](https://github.com/xintaofei/codeg/blob/main/src-tauri/src/parsers/cursor.rs)：原生 store 与 WAL 的读取参考；本项目的工具结构使用本机真实 ACP 会话核对。
