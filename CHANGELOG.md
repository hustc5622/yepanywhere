# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this independent release line uses calendar versions in `YYYY.M.N` format.

## [Unreleased]

## [2026.12.0] - 2026-12-23

### Added
- Markdown 渲染接入 KaTeX 数学公式支持：服务端 `safe-markdown` 与流式分块器 `BlockDetector` 统一支持块级公式（`$$...$$`、`\[...\]`，含多行与段落/列表项内嵌写法）和行内公式（`$...$`、`\(...\)`），在 Markdown 解析前保护 LaTeX 反斜杠转义（如 `\!`、`\;`、`y_{i,<t}`）并通过安全占位符保留 `sanitize-html` 对非公式 HTML 的严格过滤，同时避开货币金额（如 `$5-$10`）、环境变量（如 `$HOME/$PATH`）与代码块误判；客户端引入 KaTeX 样式表与独立字体资源（兼容生产 CSP `font-src 'self'`），支持长公式横向滚动并随全局与报告字号缩放。
- 报告文档阅读页（`ReportsPage`）新增右侧目录收起、阅读排版调节（正文字号与行间距）以及划词一键触发 AI 分析功能：
  - **目录可收起与阅读排版调节**：桌面端右侧「目录」栏新增与左侧文档栏对称的收起/展开按钮并释放正文宽幅空间；阅读区头部新增 `Aa` 阅读排版设置浮层，提供 5 档正文字号（严格映射 `typography.css` 标准字号阶梯并联动标题与代码块）与 4 档行间距（紧凑 / 适中 / 舒适 / 宽松）实时预览、一键重置与本地持久化记忆。
  - **划词触发 AI 分析与侧边栏伴读**：选中文档中的任意段落或词句时，浮动操作栏除「添加评论」外新增「AI 分析」入口；点击后弹出**可拖动浮窗**（桌面端拖动标题栏自由移动、双击居中，透明背景不遮挡且允许继续滚动查看报告正文，评论弹窗同步支持），支持在系统已启用的任意 Agent（`codex`、`pi`、`agy`、`dsh`、`claude`、`mcode` 等）及其模型与思考强度之间自由切换（默认自动继承新建会话偏好），可直接留空一键发起全文上下文深入分析，也可附加具体追问；发起后会以报告根目录为工作区创建独立会话，并直接嵌入报告页右侧可拖拽调整宽度的 AI 分析侧边栏展示（不跳离报告页，支持收起/重新展开与一键在完整页面打开），便于一边阅读报告一边对照与追问 AI 分析结果。
- DeepSeek Harness（`dsh`）升级为全功能原生 provider，并移除早期的内嵌 `dsh web` 代理页面与只读会话限制：
  - 新增随包分发的 Cordis 桥接插件 `packages/server/resources/dsh-yep-bridge.mjs`（通过 `dsh --profile sdk --patch` 挂载）与服务端 `DshProvider`，完整支持逐 token 实时流式输出（思考 + 正文 + 工具调用与结果）、turn 内实时 `steer` 与优雅中断、工具审批与 `acceptEdits` 细粒度自动放行、结构化问答（`AskUserQuestion`）与计划审查（`ExitPlanMode`）、会话内动态切换模型与推理强度（`reasoningEffort`）、原生权限预设与计划模式、手动与离线上下文压缩（`/compact`）、目标控制（`/goal`）、斜杠命令与技能目录、图片/文件附件以及源保留式历史消息编辑分支（`session/fork`）。
  - 彻底移除内嵌 `dsh web` 进程管理、`/api/dsh/*` 与 `/apps/dsh/*` 代理路由、侧栏 `dsh` 页面入口及 `ReadOnlySessionBar`，并将 `dsh` 纳入 `activeProviders` 与常规 CLI 更新管理（支持静态识别固定 Node 24 版本的 `~/.local/bin/dsh` 包装脚本）。详情见 `docs/project/dsh-web.md`。
- 会话输入框工具栏新增「下一条消息的模型」按钮，显示下次发送将使用的模型和思考强度（如 `GPT-5.5 · high`），对齐 Codex、Pi、Cursor、agy 等 CLI 在会话中途切换模型的能力。默认就是这个会话上一轮使用的模型与强度；用户不改，发送内容与以前完全一致。选了别的模型或强度后按钮带一个「待生效」圆点，选择只记在本标签页（刷新不丢），下次发送（包括直接发送、排队等待发送、历史编辑分叉和进程退出后的自动恢复重试）时才生效，发送成功后成为这个会话之后的默认值；新建会话的默认模型不受影响。`/model` 改为打开同一个选择器，不再要求会话进程在运行。生效方式按 provider 区分：会话需要恢复时随恢复请求带上；进程在跑时 Claude、Pi、agy、MiniMax Code、Cursor 与 Codex 都在下一轮开始前或 `turn/start` 时生效（不重启线程、不干扰当前轮次；其中 Cursor 保留其他参数并一起切思考强度，Pi 覆盖全部已配置的 LLM gateway 与 Google AI Ultra 模型并同步清理过时的网关固定模型配置），其他不支持在线切换的 provider 在空闲时重启进程、运行中点排队则等当前轮结束后重启应用，不会强行打断正在运行的轮次。正在运行的一轮不受影响：切换后发送的消息不会 steer 进当前轮，而是单独开一轮。Codex 跨模型来源（如 OpenAI ↔ DeepSeek）的切换会重新绑定线程并记录新来源，需要当前轮结束后才能发送。
- Pi 可以使用本机官方 CLI 已登录的 Google AI Ultra，并在 Yep 里完成登录。设置了 `YEP_AGY_PROXY` 时，登录、额度检查和模型请求走 Antigravity 同一个本机分流代理，只把 Google 域名送出去，工具流量仍直连；launchd 不继承 shell 代理时不再因为刷新登录失败。新建会话的 Pi 凭据里多一项「Google AI Ultra」（Gemini 4 Hydrogen、Neon、Carbon 和 Gemini 3.5 Flash-Lite）；没有保存过其他 Pi 模型时默认选中 Hydrogen。这项额度与现有 LLM gateway 的 API key 分开，选中某把 key 时仍只列出那把 key 的模型。登录按钮在新建会话和设置 → 提供商里，跑的是官方 `pi auth login google-ai-ultra`，凭证留在 `~/.pi/agent/auth.json`，Yep 不读取。`YEP_PI_GOOGLE_AI_ULTRA=off` 可以隐藏这条订阅。
- Cursor（`cursor`）支持只读发现、展示并无缝接管新版 Cursor App（3.32+ Agents 视图 / Molten 守护进程，`~/.grok/agent-host-daemon/sessions/<id>/session.sqlite`）与终端交互式 CLI（`~/.cursor/chats/<md5(cwd)>/<id>/store.db`）的本机原生会话：
  - **多源只读解析与线性根结构还原**：支持解析 `session.sqlite` 的 `manifestVersion: 1` 与 `manifestVersion: 2` 线性拆分存储（`agentHost:{prompt,turns,archives}:*` + `agentKv:blob:*`），按位还原标准 `ConversationStateStructure` protobuf 并完整展示对话、思考（含 `[Previous conversation summary]:` 压缩摘要）、工具调用详情与上下文窗口用量；自动只读关联 `data.sqlite` 过滤 `subagentChild` / `sideChat` 内部子会话、待删除会话、空白未发送标签页及 `isArchived` 会话，保留迁移会话的真实 `updatedAtMs` 并忽略只读打开产生的 0 字节 `-wal` 侧车文件，同时补齐焦点监听与外部会话活跃度对 `session.sqlite` / `-wal` 的实时感知。
  - **按需物化续聊接管与终端导入工具**：在 Yep 中对来自 Cursor App 或交互终端的会话发送后续消息时，自动在 `agent acp` 调用 `session/load` 前只读物化（或在未分叉时增量追平）到 `~/.cursor/acp-sessions/<id>/{meta.json,store.db}` 完成接管，全过程零写入 Cursor App 自有数据库；另附 `scripts/import-cursor-app-sessions.ts` 支持一键导出至 `~/.cursor/chats/` 供终端 `agent --resume <id>` 直接接管。说明见 `docs/project/cursor.md`。
- Cursor（`cursor`）只读展示 Cursor App 侧栏中置顶的会话（守护进程 `meta.json` 的 `pinnedAtMs` → `isProviderPinned`），与 Yep 自身置顶区分：侧栏与全部会话页按「Yep 置顶 → Cursor 置顶 → 其余」排序，旧的 Cursor 置顶会话不再被 24 小时窗口或首屏分页截断，以 Cursor 紫色描边徽标标识；全部会话页新增「Cursor 内置顶」筛选（仅在存在时显示），会话页标题旁同步显示，自动归档跳过此类会话。Yep 不写回 Cursor，取消置顶在下次刷新时同步，且不会改变会话的更新时间。
- Antigravity（`agy`）完整支持原生 `/swarm` 多 Agent 协作模式与 `invoke_subagent` 子会话关联（适配 `agy` `1.5.21`）：
  - **实时 Swarm 协作看板与侧边抽屉**：主会话时间线在折叠过程块外置顶展示唯一的 `Swarm 协作` 卡片（`DisplaySwarmCard`）及可滑出的完整看板面板（`SwarmBoardProvider`），突出展示各业务 Worker 的名称、实际生效模型（如指定 Carbon + Neon 混编时的 `Gemini 4 Carbon (Low)` / `Gemini 4 Neon (Low)`）、配额耗尽提示、当前动作摘要与一键「查看对话 →」入口；系统观察角色（`narrator`、`monitor`）默认归入可折叠的「辅助角色」区；「留言板」页签实时展示 `#seq` 协作消息流并支持 `1.5.21` 多频道（`#main` / `#area`）过滤，同时将回复末尾仅对终端生效的 `Run /swarm board (default shortcut alt+s) ...` 提示转化为「打开 Swarm 实时看板」按钮。
  - **多级子会话树与派工上下文还原**：`AgySessionReader` 实现 `getAgentMappings`、`getAgentSession`、`getAgentSessionInTree` 与新增只读接口 `GET /api/projects/:projectId/sessions/:sessionId/swarm`，合并 `members.json`、工具调用回执与只读 `conversation_summaries.db` 校验多级 Worker helper 与常规 `invoke_subagent`（`Task`）子会话，提取子会话中的 `<SYSTEM_MESSAGE>` 初始派工 brief，并在右侧「会话索引 → 子代理」中同步列出子会话。
  - **结构化工具渲染与后台保活**：新增 `AgySwarmRenderer` 结构化展示 `swarm`（`add`/`status`/`models`/`kill`/`title`/`model`/`channel`）、`read_board`、`post_message`、`swarm_wait` 及子代理通信工具（将 `agy` 的 `send_message`/`manage_subagents` 独立映射以防与 Codex 同名工具冲突）；修复 `agyToolResultText` 在实时流中丢失 JSON 对象型 `rawOutput` 的问题，并在 `AgyProvider.hasPendingBackgroundWork()` 中纳入活跃 Swarm Worker 与未读留言板唤醒检查，防止慢速 Worker 运行期间主 `agy acp` 进程被空闲回收。说明见 `docs/project/antigravity.md`。
- 扩展「设置 → 提供商 → CLI 更新」能力，全面接入 Cursor CLI（`cursor`）、MiniMax Code（`mcode`）、Antigravity CLI（`agy`）并新增服务端托管的「全部检查」与「一键更新全部」：
  - 新增 `POST /api/harness-updates/check-all` 与 `POST /api/harness-updates/update-all`；「一键更新全部」在服务端串行队列执行所有当前可更新的 CLI（跳过忙中或不受支持的项，不自动停止 dsh Web，前一项失败不阻断后续项），断开连接或离开页面不受影响，返回后可查看排队、运行与完成日志。
  - Codex 支持静态识别 `codex-model-proxy.zsh`（`YEP_CODEX_REAL_PATH`）模型代理包装脚本，直接检查并更新底层真实 npm/Homebrew 安装；MiniMax Code 支持 npm 全局安装（固定 `https://npmmirror.xaminim.com/` 并保留原生 SQLite 扩展安装脚本）、Node 固定包装脚本（校验 Node ABI 一致性）及官方安装器自更新；Cursor CLI 与 Antigravity CLI 接入内置自更新器（`agent update` / `agy update`，`agy` 读取版本时禁用后台自更新，执行更新时自动复用 `YEP_AGY_PROXY` 分流代理）。详情见 `docs/project/harness-updates.md`。
- 新增反向代理站点门禁复用 Yep 登录态能力（`GET /api/auth/gate-verify`、`GET /api/auth/gate-bridge`）：在不扩大主会话 Cookie `Path` 作用域的前提下，签发独立低权限的根路径门禁 Cookie `yep-gate-session`（仅含会话公开 ID 与持久化 HMAC 签名，无法用于调用 Yep API，随设备踢出、改密、登出和会话滑动窗口实时联动）。配合 Caddy `forward_auth` 保护同域根路径落地页时，已在 Yep 登录过的设备自动无感放行，未登录设备跳至 Yep 登录页（支持密码与 `#pair=` 配对），登录页新增对 `?redirect=` 同源跨 `BASE_PATH` 路径的回跳支持。
- 右侧「会话索引」状态卡片新增当前会话操作栏（位于「会话 ID」下方）：提供一键「复制会话信息」按钮，以及与侧栏会话列表一致的「更多操作」菜单（置顶、复制标题、复制会话信息、复制项目目录、重命名、生成标题、克隆、分享链接、本会话资源、压缩上下文、目标、归档、标为已读/未读、终止进程等），打开不在左侧最近列表中的历史会话时也能直接复制信息或执行会话操作；同时优化固定定位下拉菜单在较矮视口（含移动端抽屉）内的贴边与滚动表现。
- 新增公网端到端 TLS 与低摩擦设备认证能力：服务端支持通过 `TLS_PORT`、`TLS_CERT_PATH`、`TLS_KEY_PATH` 开启与主 HTTP 端口并行的独立 HTTPS 监听（支持证书文件热重载与纯 IP TLS 1.3 透传 TCP frp，零影响本机脚本、部署与飞书运行），附带 `scripts/setup-private-tls.sh` 一键生成 10 年期私有根 CA 与 IP/域名证书，说明见 `docs/project/public-access-security.md`；认证系统升级为 30 天滑动窗口 / 90 天绝对上限的 `HttpOnly` 会话，新增一次性二维码 / `#pair=` 授权链接设备配对（`POST /api/auth/pairing/create|redeem`）与已登录设备会话管理（`GET /api/auth/sessions`、`DELETE /api/auth/sessions/:id`、`POST /api/auth/logout-all`），同时补齐防爆破登录限流、改密自动吊销其他设备会话、Cookie 按 `BASE_PATH` 隔离、未认证隐藏本机 `authFilePath`、拒绝 `Origin: null` 跨站凭证读取、WebSocket 鉴权失败返回 `401`，以及登录重定向保留完整 URL query 参数。
- 新增 Antigravity CLI provider（`agy`）。Google 已把个人账号（Free、Google AI Pro/Ultra）的官方终端 agent 从 Gemini CLI 迁到 Antigravity CLI。Yep 通过本机 `agy acp`（Agent Client Protocol）新建、续接和接管会话，并列出 `~/.gemini/antigravity-cli` 里的会话，包括终端 `agy` 跑过的会话。支持实时工具调用、Yep 内工具审批、`ask_question` 问卷、运行中插入消息（steer）、中断和图片输入。模型按家族显示（如 Gemini 4 Neon、Gemini 3.8 Flash），推理强度对应 agy 的 thinking level（low～medium～high～xhigh），可选模型来自本机账号。执行模式提供默认、自动接受编辑、Auto、计划和完全访问；账号不支持 Auto 时回退为默认模式。历史从 agy 的会话目录和 `transcript_full.jsonl` 只读加载，沿用 Pi 的渲染。归档只隐藏，不移动 agy 的文件。需要先在 Yep 主机上安装 `agy`。可以直接在 Yep 里登录：新建会话的「Antigravity 用量与账号」卡片和 设置 → Provider 里，点「用 Google 账号登录」，在当前设备打开 Google 授权页，再把授权码或落地页网址粘回去即可（服务端运行 `agy acp --login`，凭证只保存在主机钥匙串里）；也支持重新登录和退出登录。一轮里中途写给用户的报告（例如提问前的调研结论、等后台任务时的进度说明）会和最终答复一样留在「已完成」折叠外，不会被收进工具调用里。正文按步骤整段出现，不逐字流式显示。`ENABLED_PROVIDERS` 新增取值 `agy`。
- Antigravity 额度展示，与 Codex 用量卡片对齐：新建会话选中 Antigravity 时显示可折叠的「Antigravity 用量与账号」卡片（设置 → Provider 里默认展开），按额度组（Gemini 模型、Claude 与 GPT 模型、Gemini 4 Argon 等）列出 5 小时和每周限额的已用百分比、重置时间和组内共享额度的模型，另显示 AI Credits 余额和升级入口；原有的登录、重新登录、退出登录也收进这张卡片。数据来自 Yep 主机上 `agy -p /usage` 和 `agy -p /credits` 的 JSON 输出，这两个只读命令不发起对话、不消耗额度；Yep 还会校验 `num_turns` 为 0，防止误触发真实对话。卡片展开后才读取，成功结果缓存 5 分钟，「刷新」强制重读。新增接口 `GET /api/providers/agy/usage[?fresh=1]`。
- Antigravity 支持为 agy 单独指定模型出口，工具流量不跟着走：agy 的模型、登录和额度流量都在 Google 域名下，而 launchd 启动的 Yep 进程不继承 shell 里的 `HTTPS_PROXY`。现在在 `.env.deploy.local` 写 `YEP_AGY_PROXY=<http 代理>`（可选配 `NO_PROXY`）并重新部署后，Yep 会在本机起一个只监听回环地址的分流代理交给 agy：`googleapis.com`、`google.com`、`gstatic.com`、`googleusercontent.com` 走 `YEP_AGY_PROXY`，其他域名直连。agy 启动的 shell 命令和 MCP 即使继承了这个代理，访问其他站点也走本机网络，不会被一起带到远端出口；远端代理不可用时直接报错，不会改成直连。覆盖会话、登录和额度读取；其他 provider 继续用 runtime 自己的网络环境。不设这个变量时不改写任何东西。
- Antigravity（`agy`）新增旁路对话（`/side`、`/btw`），与 Codex、Pi 一致：主任务运行中或空闲时都能开一个独立的只读旁路，问完用「带回主任务」把结论带回输入框。旁路另起一个 `agy acp` 进程，用内嵌语言服务器把当前对话复制一份（`ForkConversation`；主任务还在跑时退到上一轮结束处，并把正在处理的请求原文作为参考附上），不动主会话进程；`_meta.antigravity.systemPrompt.append` 注入旁路边界和只读工具策略。只读靠 agy 自己的审批通道强制：`read_file` 放行，`run_command` 仅在整条命令是纯只读命令（`rg`/`grep`/`find`/`ls`/`cat`/`head`/`tail`/`wc`/`sed -n`/`git status|log|show|diff|blame` 等，可管道与 `&&`）时放行，其余（写文件、其他命令、联网、MCP、子 agent、消息、调度、workflow）一律拒绝并在回答末尾说明；agy 设置里允许跳过审批（`always-proceed`、`proceed-in-sandbox` 或非只读 `permissions.allow`）时直接不创建旁路。临时会话在存活期间对 Yep 的会话列表、详情、搜索和外部活动完全不可见（数据目录下的 `agy-side-sessions.json` 注册表，删除后保留 10 分钟等 agy 目录收尾），关闭或父会话结束时通过语言服务器 `DeleteCascadeTrajectory` 删除，不直接写 agy 的数据文件；异常残留由下次创建旁路时回收。`/` 菜单在 Antigravity 会话里新增 `/side`、`/btw`。说明见 `docs/project/antigravity.md`。
- Antigravity 会话支持编辑历史提问并分支，行为与 Pi、Codex 一致：在已落盘的提问上点「编辑」，Yep 把这条提问之前的历史复制成一个新的 agy 会话，在新会话里发送改写后的提问，原会话保持不变；两条分支在提问上显示切换器，会话列表把它们合并成一项。编辑第一条提问时没有可保留的历史，直接新开会话。ACP 没有暴露 agy 的 `/fork`，Yep 另起一个短命的 `agy acp`，用 `ANTIGRAVITY_SERVER_CSRF_TOKEN` 指定令牌，调用它内置语言服务器的 `ForkConversation`（与终端 `/fork` 同一实现），不写 agy 的数据文件，也不发起模型请求。和其他 provider 一样只分叉对话，不回退工作区文件。agy 不记录分叉来源，分支关系保存在 Yep 的会话元数据里。agy 消息 id 改为带会话 id 的 `agy-<会话 id>-step-<n>`，保证同一分支族里的 id 不重复。
- 修复项目会话列表里编辑分支族没有合并成一项的问题：分支族里某个旧成员的进程还在运行时（例如刚编辑完又再编辑一次），列表会把它当成「还没落盘的新会话」重新补回来，显示成一条无标题的会话。现在补回运行中会话时，也会识别已合并分支族里的成员。Pi、Codex、Antigravity 都受影响。
- 会话菜单的「复制会话信息」新增 `File:` 一行，写出这个会话在本机上的物理文件路径（如 Pi 的 `<timestamp>_<id>.jsonl`、Claude 的 `<sessionDir>/<id>.jsonl`、Codex 的 `rollout-*.jsonl`），不再只有项目目录、UI 链接和 HTTP 转录链接。路径由该会话所属 provider 的 reader 解析（新接口 `GET /api/projects/:projectId/sessions/:sessionId/source-file`），只在点击复制时按需查询，会话列表不为此逐行读文件系统；解析不到时整行省略，不会编造一个不存在的路径。属于远程执行器的会话，路径后面标注「(on <host>, not this machine)」，说明那是实际存放设备的路径而不是本机的。原来那一行 `Transcript:` 改名为 `Live transcript:`，避免和磁盘文件混淆（它一直是个 HTTP 导出链接）。
- 新增「文件」页面（侧栏入口，`/uploads`）：按会话列出从 Yep 或飞书发给会话的文件，以及会话生成的文件，显示数量和占用空间，可按来源和文件名筛选，并支持预览、下载、删除。从会话菜单的「本会话资源」进入时只显示这个会话的文件，另有「会话改动」页签，列出会话改动过的文件和保存的版本。删除没有被任何会话发送过的文件不需要确认；删除发送过的文件需要先确认，因为这些会话历史里的预览会失效。列表直接扫描上传目录，不另建索引；「哪些会话发送过这个文件」追加记录在上传目录下的 `.usage.jsonl`。新接口：`GET /api/uploads`、`GET /api/uploads/sessions`、`GET /api/uploads/entry`、`DELETE /api/uploads`。
- 新增会话只读分享链接：会话右侧「⋯」菜单新增「分享链接…」，选择有效期（1 天／7 天／30 天／永久）后生成带 token 的链接并自动复制，打开者无需登录即可查看。链接内容是生成时冻结的快照（与 ChatGPT 网页端分享一致），之后的新消息不会出现；想分享新内容就再生成一个。对话框同时列出该会话已有的有效链接，可复制或撤销，撤销与过期立即生效。分享页（`/share/<token>`）独立于主界面渲染，不触发登录跳转，只展示标题、provider、模型和项目目录名，不包含项目完整路径和会话 ID；页面提供「查看 Markdown」，即同一快照的纯文本版本（`/api/public/session-shares/<token>/transcript.md`），可以直接交给其他机器上的 agent 阅读。快照存放在数据目录的 `session-shares/` 下（仅所有者可读写），抓取方式是在服务端进程内重放会话详情接口，所以内容与所有者看到的一致，适用于所有 provider（包括只读的 dsh）；Codex 等分页加载的历史会一并取全，单个快照超过 40 MB 时会去掉内嵌图片后重试，页面会提示历史不完整或图片已省略。原有 Cloudflare R2 HTML 快照分享（需手动配置 `sharing.json`）保留，菜单文案改为「分享 HTML 快照」以便区分。
- 新增会话纯文本导出接口 `GET /api/projects/:projectId/sessions/:sessionId/transcript`（需登录）：默认输出 Markdown，工具调用及其结果放在对应的助手回合下，工具输出默认截断为 4000 字符；`?thinking=1` 包含思考内容，`?toolOutputLimit=0` 不截断，`?format=json` 返回规范化消息。「复制会话信息」新增 `Transcript:` 一行，粘贴给其他机器上的 agent 时，它可以通过 HTTP 读取会话，不再因为本机没有该 provider 的会话文件而读取失败。
- 侧栏项目的分支图标同时显示本地和远端的提交差异：图标颜色和圆点仍表示工作区是否有未提交改动；图标右侧的 `↑N` 是还没推送到上游的本地提交，`↓N` 是远端默认分支（如 `origin/main`）上还没合入当前分支的提交（在 `main` 上时即待拉取的提交；本地和远端都有新提交时 `↓` 显示为警告色）。点击「最近会话」旁的刷新按钮会对侧栏中可见的 Git 项目执行一次 `git fetch`（新接口 `POST /api/projects/git/fetch`），获取期间分支图标轻微闪动，完成后自动刷新，有人合入 `main` 后即可看到。fetch 只在手动刷新时执行，不会在轮询中联网；同一仓库（含多个 worktree）只 fetch 一次、15 秒内成功过的跳过，禁止交互式认证且 20 秒超时，不触发 gc/maintenance。悬停弹层分别列出与上游、与主干的差异、上次获取时间和获取失败原因，并说明侧栏箭头的含义。远端默认分支与当前分支没有共同历史时（例如托管平台建仓时在 `main` 上生成的占位「Initial commit」，实际开发在其他分支），不再拿它比较，`↓` 改按上游计算，弹层注明「与当前分支没有共同历史，不作比较」。

### Changed
- 优化会话「后台运行」状态展示，支持透传并展示具体后台任务详情与快捷操作：
  - 新增共享 `BackgroundWorkItem` 结构，由 `AgyProvider`、`agy-swarm` 与 `SideConversationSession` 采集后台命令（`run_command`）、工作流（`run_workflow`）、定时/周期任务（`schedule`）、后台子代理（`invoke_subagent`）、活跃 Swarm Worker / 讨论板唤醒以及旁路对话的标题、命令/cron 详情、开始或预计触发时间与跳转目标，并贯通 `Process`、`EventBus`、外置 runtime 及 `SessionDisplay` 实时同步（旁路对话打开/关闭即时刷新，旧版 runtime 自动降级兼容）。
  - 会话列表徽章在存在多条后台任务时显示数量（如 `后台运行 · 2`）并在悬停 tooltip 中直接列出具体任务摘要；当仅有旁路对话在保活主会话时，改以独立的「旁路对话」徽章展示，避免误以为有后台进程挂起。
  - 会话底部状态条升级为紧凑任务卡片（`BackgroundWorkBanner`），直接列出每项后台任务的类型、名称、已运行时长/倒计时、可展开的命令或调度详情，并提供「打开 Swarm」「查看子代理」「打开旁路对话」「关闭」快捷按钮；仅旁路对话保活时不再误导显示「完成后将自动继续」。
  - Swarm Worker 卡片按最新日志显示上次活动时间；Worker 尚无日志时省略计时。
- `NotificationService` 与 `SessionMetadataService` 支持感知并合并磁盘上对 `notifications.json` / `session-metadata.json`（及一次性 `*.pending.json` 补丁）的外部更新，避免本机维护脚本批量调整已读或归档状态时被内存快照覆盖。
- 附件改为以服务器上那份文件的受管引用（`/api/projects/<项目>/sessions/<会话>/upload/<文件名>`）作为身份。浏览器不再拿到服务器上的绝对路径；发消息时由服务端解析引用，只接受上传目录内不经过符号链接的普通文件。此前服务端会直接使用客户端传来的路径。旧客户端和本地草稿里只有路径的附件，会先换算成引用再走同样的校验。复制消息、粘贴回输入框、编辑历史消息都直接沿用原文件，不再下载后重新上传，跨会话、跨新建会话也一样。
- 飞书媒体和会话生成物不再自动过期删除（此前分别保留 7 天和 1 天），旧记录里的过期时间也不再生效。所有文件都保留到用户在「文件」页面手动删除；飞书语音转码的临时文件仍会自动清理。
- 会话索引里的 Cursor 模型徽章展开参数表达式，显示上下文窗口、思考强度，以及 Fast 是否开启（例如 `Grok-4.7 · 500K · 高 · Fast 关`）。窄栏里徽章会换行，不再被截成一行。
- 只有 stash、没有工作区改动的项目不再显示为「有改动」，stash 数量仍在 Git 弹层和项目卡片中显示。
- Codex 和 Pi 的 `/` 菜单改为与各自 CLI 的 `/` 列表一致（Codex 按 `codex-cli` 0.167 终端界面的顺序和说明列出内置命令，当前模型支持 Fast 服务档时在 `/model` 后列出 `/fast`，`/quit`、`/btw` 与终端一样只在输入前缀后出现，`/apps` 不在列表中；Pi 先列 Pi 1.5.0 的内置命令，再按提示模板、扩展命令、技能的顺序列出 Pi 报告的命令；两者都已与本机真实终端的 `/` 列表逐项核对一致），新建会话、运行中和空闲会话都显示同一份列表，最后附上 Yep 的 `/side`、`/btw`（Pi）。Yep 能执行的命令标为「Yep」，照常由 Yep 处理（Codex：`/compact`、`/model`、`/review`、`/goal`、`/side`、`/btw`；Pi：`/compact`、`/model`）；只在终端界面里有效的命令（如 `/vim`、`/theme`、Pi 的 `/tree`、`/settings`）标为「仅终端」，选中或发送时提示无法在 Yep 中执行，不再作为普通文字发给模型（Codex 的命令别名如 `/cwd`、`/clean` 同样识别；Pi 扩展命令与内置命令同名时仍交给 Pi 执行）。新建 Codex 会话时 `/fast` 切换 Fast（优先）开关（会话中途仍为仅终端）。手动输入 `/model` 现在也会打开模型切换，会话未运行时给出提示，不再静默无反应；新建会话中发送需要会话才能执行的命令（如 `/compact`）时提示先开始会话。
- Codex 的 `/goal` 与 Codex 终端行为对齐：新建会话输入 `/` 会列出 `/goal`（此前 Codex 新建会话的 `/` 菜单为空、工具栏也没有 `/` 按钮）。在新建会话中发送 `/goal <目标>` 会先创建会话（不发起普通回合），再设定 Codex 原生目标，由 Codex 自动开始第一轮目标回合；此前这段文字会作为普通提示发给模型，目标并没有设定。新建会话的 `/goal` 不接受附件，也必须带目标文字。会话进程未运行时（空闲、服务重启后）`/goal` 仍可用：会先在不发起回合的前提下恢复进程（只读 `thread/goal/get`），再打开目标对话框；此前会提示「请先发送一条消息」。新增 `/goal pause`、`/goal resume`、`/goal clear` 直接执行对应操作，`/goal edit` 打开对话框，与 Codex 终端一致；其他文字仍预填为目标描述。

- 会话消息底部的时间戳不再只显示「时:分」：当天的消息仍显示 `21:50`，更早的消息带上日期，规则与侧栏会话列表一致（昨天 → `昨天 21:50`，一周内 → `周一 21:50`，今年内 → `5月20日 21:50`，跨年 → `2024-05-20 21:50`）。悬停仍显示完整时间。

### Fixed
- 修复发布包构建时运行时依赖锁缺少 KaTeX 及其 commander 依赖、导致 `pnpm build:bundle` 失败的问题，确保发布的 bundle 可以正常渲染数学公式。
- 修复新建会话与报告划词 AI 分析对话框在默认 provider 尚未加载完成时就能点击开始的问题：provider 信息就绪前开始按钮保持禁用，提交入口也会拒绝空 provider，避免会话以未指定的 provider 启动。
- 修复直接通过 URL 冷启动或刷新打开新建会话（`/new-session`）、代理列表（`/agents`）、设置（`/settings`）、终端（`/terminal`）、文件查看（`/file`）、活动流（`/activity`）及无效会话定位（`/sessions/:sessionId`）页面时，因未调用 `useHideSplashOnReady` 导致 `#splash` 启动遮罩持续停留 6 秒安全兜底超时的问题。
- 从源头修复 Antigravity（`agy`）子 Agent 工具调用倒挂在主会话最终答复下方及会话结束后误挂「后台运行」的问题：
  - **识别并隔离桥接子会话工具流**：`agy acp` 在父会话 `session/update` 通道转发子会话（`invoke_subagent` / Swarm Worker）工具事件时使用 `<childConversationId>:<callId>` 复合调用 ID；现已在 `AgyProvider` 与 `markSubagent` 源头拆分该前缀，还原局部 `callId` 并标注 `isSubagent: true` / `agentId`（历史 runtime 事件日志回放同步归一化），使其不再混入父会话 `overlay`、不截断父会话流式文本，空闲期间到达的后台 Worker 工具更新也不再误触发父会话自主轮次。
  - **按 Transcript 步骤因果序核销后台任务**：移除原先将整轮 `turnBackgroundUnits` 一律保护跳过的限制，改用自适应扩窗的 `readAgyTranscriptStepsAfter` 按真实 `step_index` 顺序从落盘 `GENERIC` 回执补全实时流缺失的 `invoke_subagent` 子会话 UUID / 后台任务 ID 并记录启动步号，精准核销同一 `session/prompt` 回合内部或后续唤醒回合到达的 `<SYSTEM_MESSAGE>` 与 `manage_task` / `manage_subagents` 终止操作，消除长回合结束后残留的假「后台运行」状态。
- 修复 `SessionMetadataService` 在文件监听（尤其是 Linux `inotify`）与本地保存并发时复活已取消星标/已清除字段的竞态：新增保存中脏键追踪（`savingDirtySessionIds`）与局部变更代数校验（`stateGeneration`），丢弃在本地修改或写盘期间读到的过期磁盘快照，并补齐 `flush()` 供停机与测试等待写盘落盘。
- 修复「开始新会话」中 Cursor 提供商选项偶发加载不出来的问题：`CursorAccountService` 将 Keychain 中未过期 JWT 的有效登录判定与 `~/.cursor/cli-config.json` 的展示身份（`authInfo.authId`）解耦，`agent status --format json` 超时（由 8 秒收紧至 5 秒）时若本地存在未过期的合法 Keychain JWT 仍保持 `authenticated: true`（不匹配时不借用旧账号邮箱/昵称），不再误判为未登录并覆写缓存 60 秒；同时将成功认证缓存延长至 5 分钟并启用后台刷新（stale-while-revalidate），瞬时探测失败不再把已确认登录的 Cursor 藏进「显示未安装」。
- 修复 Antigravity（`agy`）首轮提问因异步 MCP server 尚未初始化完成而丢失 MCP 工具（如 `call_mcp_tool`）的竞态：预热与冷启动会话统一通过内嵌 Language Server 的 `GetMcpServerStates` 轮询检查仍处于 `PENDING` 状态的本机 MCP server（单次上限 5 秒，无 MCP 或已就绪时几乎零延迟，接口不支持或超时自动降级放行），避免慢启动 MCP 错过首轮系统提示词注入。
- 系统性修复 Antigravity（`agy`）与公共会话展示层的消息顺序、工具折叠、后台任务保活、时间戳与终态映射问题：
  - **消除 `UpdatePlan` / `TodoWrite` 幽灵工具组与已结算回合 overlay 工具倒挂**：修复 `SessionDisplayReducer` 将 `UpdatePlan`（`agy` 的 `update_steps`）/ `TodoWrite` / `TodoUpdate` 转为计划通知后未登记已忽略 `toolCallId`、导致紧随的 `tool_result` 在正文与最终总结之间生成孤立 `1 个工具调用`（`"Tool"`）卡片及虚增工具计数的问题；改进 `SessionDisplayService` 的 `dropSettledOverlayTools` 与过期轮询机制，当 `agy` / `pi` / `mcode` 已结算回合落盘末尾已是纯文本最终回复时立即淘汰未匹配 ID 的残留实时工具覆盖层（同时扩展 `agy-store` 多前缀调用 ID 识别与并行批次 `GENERIC` 前瞻交集对齐），防止残留工具倒挂在最终答复下方或阻碍整轮折叠。
  - **补齐后台命令 / 定时器 / 子 Agent 保活追踪与实时工具耗时兜底**：`AgyProvider` 新增对 ACP 已返回 `completed` 但仍在后台异步运行的 `run_command` / `run_workflow`（含 `task id` 与 `IsDaemon`）、`schedule` 定时器、`invoke_subagent` 子代理的保活登记（`hasPendingBackgroundWork`），在收到 `<SYSTEM_MESSAGE>` 唤醒完成或 `manage_task` / `manage_subagents` 终止后自动核销，同时识别回合结束 2 秒宽限窗内的真实 `<SYSTEM_MESSAGE>` 唤醒以免误当尾随残片丢弃；实时工具完成缺少 `rawOutput` 账本时间行（如快速 `read_file`）时用 `openCalls` 起始时间兜底填充 `durationMs`，避免整组退化为「已知耗时」。
  - **对齐消息底部完成时间、问卷回放、终态徽标与模型思考档位**：修复 `MessageList` 在多步折叠回合完成后将底部时间戳从回复完成时间切回首项提问开始时间的问题，并在 `SessionPage` 中将等待输入与外部运行态纳入动态时间更新；`agy-reader` 对已结算纯文本末步补齐 `updatedAt` 完成时间（保持原始 `PiSessionContent` 时间戳不变以兼容编辑分叉比对）；修复 `compactDisplayMessage` 裁剪丢失 `AskUserQuestion` 题目、`agy` 历史回放 `ask_question` 缺少结构化 `{ questions, answers }` 及宽泛权限规则自动放行无答案问卷的问题；接入 `CASCADE_RUN_STATUS_*` 与取消输出特征区分 `已中断`（`interrupted`）与 `未完成`（`incomplete`），消除 `swarm_wait` 正常让出控制权误报 `未完成` 及桌面端运行态探针盲区；统一拆分持久化模型家族与 `reasoningEffort`（保留 `gpt-oss-120b-medium` 等单档模型），补齐 `edit_file.Edits` 多段编辑映射、外置 Runtime 受管进程 PID 排除与原生会话来源标识。说明见 `docs/project/2026-12-06-agy-runtime-and-display-repair-plan.md`。
- 修复 Antigravity（`agy`）会话在已结束的情况下仍长期显示「进行中」及后续插入消息展示偏移的问题：
  - 修复 `agy-store` 提取 protobuf 工具调用 ID 时把 `call_mcp_tool` 等小写 snake_case 工具名或参数内嵌的 `call_*` 文本误认作 ACP `toolCallId`（导致并行调用批次后续工具 ID 整体错位丢失），并在 `PLANNER_RESPONSE` 未记录调用 ID 时向后扫描紧随的 `GENERIC` 步骤回补真实 ID；
  - 修复 `SessionDisplayService` 在 `agy` / `pi` / `mcode` 等磁盘正文型 provider 回合已落盘收尾后，未匹配到落盘 ID 的残留实时 `tool_use` 覆盖层仍触发 `SessionDisplayReducer` 将状态重新拉回 `running` 的放大链路，改为在回合收尾后安全裁剪陈旧覆盖层并标记回放；同时为 `refresh(entry, true)` 补充并发排队（防止 `poll()` 期间到来的 `result` / `status: idle` 强制刷新被丢弃）；
  - 修复 `Process` 与 `SessionDisplayService` 在 `agy` 回显相同 UUID 的 `user` 消息时覆盖掉乐观消息的 `tempId` / `clientUserMessageId`，以及 `claimLivePrompts` 发送相同文本追问（如「继续」）时错误认领早期历史回合的问题，并在 `waiting-input` 期间保留待处理追问；
  - 收紧 `AgyProvider` 的 `openCalls` 后台任务判定（仅保留 `run_command`/`schedule`/`invoke_subagent`/`run_workflow`/`swarm` 等可后台运行工具，同步工具在 `end_turn` 时清零并识别 `cancelled`/`canceled` 状态），以及在 `externalProcessProbe` 中排除 Yep 自有的 `yep-agy-warm-*` / `yep-agy-ls-*` 预热与语言服务池进程。
- 修复 Antigravity（`agy`）额度卡片未开启窗口误显 `1/1 08:00` / 漂移占位重置时间，并全面接入共享热 Language Server RPC 提速额度、账号/模型目录与编辑分叉：`AgyUsageService` 与 `AgyAccountCard` 统一过滤 `1970-01-01T00:00:00Z`（Unix 零点）及满额未开窗（`remainingFraction >= 1`）的占位 `reset_time`；抽取共享进程级热 `agy acp` 语言服务池（`agy-ls-pool.ts`，空闲 10 分钟自动回收，登录/登出与代理变更自动重建），让额度读取（`RetrieveUserQuotaSummary` + `GetUserStatus`，热复用 ~30～450 ms）、登录态/模型目录探测（`GetUserStatus` + `GetAuthStatus`，热复用 ~10～50 ms，免去每次冷启 4.3 秒的 `agy models`，并在账号卡片展示当前邮箱与订阅档位如 `Google AI Ultra`，不支持时自动回退原有 CLI 命令）共享同一热进程；前端点「刷新」并行触发账号与额度刷新；编辑历史提问命中 `agy-prepare` 预热进程时直接在其内嵌语言服务器上执行 `ForkConversation`（免去二次冷启 `agy acp`）。
- 优化 Antigravity（`agy`）的 `/` 斜杠菜单技能识别与新建 Skill 即时展示体验：`agy` 在 ACP `available_commands_update` 中将内置命令与工作区/全局技能一并上报且不带类型标记，且会话运行期间或读取 `agent-commands.json` 旧缓存时不会刷新中途新落盘的 `SKILL.md`。现已补齐 `skill-scanner` 对 `agy` 完整技能目录（工作区 `.agents`/`.agent`/`_agents`/`_agent`、`~/.gemini/config/skills`、`~/.agents/skills` 及排除 `disable-slash-command: true` 后的内置技能）的扫描，在 `AgentCommandService` 中为 `agy` 的技能条目补标 `source: "skill"`（「技能」角标，保留内置 `/goal`、`/plan` 等不变），并将修改时间晚于进程启动或缓存快照的新增磁盘 Skill 自动合并进 `/` 列表，同时在会话回合结束进入空闲时自动刷新输入框命令列表。
- 修复 Antigravity 实时会话中的 Swarm 看板与报告卡片投影、历史分页的看板位置、空闲时的执行模式同步，以及窄屏从看板打开子会话后的滚动锁定。文件读取保留尾部空行，Markdown 快照内的本地文件链接复用当前查看器。
- 优化 Antigravity（`agy`）长篇报告与带工具调用回复被折叠隐藏的会话展示体验：
  - 折叠外展示 `UserFacing` Artifact 报告卡片：`agy` 内置系统提示词规定生成深度报告或长总结时必须通过 `write_file`/`edit_file`（携带 `ArtifactMetadata: { UserFacing: true, Summary }`）写入 `brain/<id>/` 下的报告文件且不在最终回复中复述正文，此前 Yep 将该调用作为普通 `Write` 折入「已完成」工具组，导致主时间线只剩简短导引和文件链接。现已在 `agy-tools` 提取 `UserFacing` Artifact 标题与摘要，由 `SessionDisplayReducer`（及 `display-projection`）在「已完成」折叠块外生成独立的报告卡片（同一轮重复修订自动合并、失败写入自动移除），前端 `DisplayArtifactCard` 直接展示报告标题与 `Summary`，支持一键在对话内展开阅读渲染后的全文或一键在右侧文件面板打开。
  - 修复 `agy`「边长篇回答问题、边发起工具调用」被一刀切折进「已完成」的问题：`annotateAgyReplyPhases` 新增 `isSubstantiveAgyReply` 识别包含标题、表格、代码块、分隔线或多要点列表/多段落的正式长答复并标记为 `final_answer`，使其留在折叠块外展示，单句过渡进度播报仍保持折叠。
- 修复 Codex 网络/代理路由失败（如 `workspace routing discovery failed`、`Codex model routing failed`、`failed to refresh available models: Connection failed`）被归类为不可重试 `CODEX_UNKNOWN` 的问题，新增可重试的 `CODEX_NETWORK_ERROR`（`network`）错误类别与飞书中文排查文案；同时修复已初始化的 Codex 常驻进程退出或主动 `abort()`（如编辑重发/回退重启）时，`Process` 复用 `getProviderInitializationError()` 导致日志误报初始化堆栈及将历史回合错误当作进程崩溃终止原因的问题。
- 修复 Antigravity（`agy`）编辑分叉后的会话中，历史上传附件预览、编辑与复制粘贴失效（提示「未能还原粘贴的附件」）的问题：`agy` 执行原生 `ForkConversation` 时会将 transcript 中出现的旧会话 UUID 全局替换为新会话 UUID，连带把 `User uploaded files:` 里的 Yep 上传目录路径改指向新会话目录，而实际文件仍留在原始会话上传目录中。现已在 `AgySessionReader` 读取会话与分支树时自动检测缺失的当前会话上传路径，优先沿 Yep 记录的 `forkParentSessionId` 祖先链、必要时回退同项目其他会话上传目录还原真实归属路径，同时恢复分叉前缀文本的分支折叠匹配。
- 全面修复 Antigravity（`agy`）工具详情展示、新版内置工具适配、旁路只读隔离、持久审批与执行模式双向同步问题：
  - 修复 `Read` 工具外层显示成功（绿色 `✓` 与耗时）但点开展开却报红色 `Failed to read file` 的三层问题：`agy acp` 实时流 `read_file` 完成事件不携带文件正文（`content: ""`），而 `SessionDisplayService.detail()` 将该空结果永久缓存在 `entry.details` 中遮蔽了后续落盘的 `transcript_full.jsonl`，`ReadRenderer` 又把空字符串误判为读取失败；现已在 `SessionDisplayService.detail()` 对空文本 `tool_result` 自动回退读取磁盘持久化详情并回填缓存，修复 `ReadRenderer` 对空字符串 / 0 字节文件 / 空结果图片及 PDF 的正常展示，并补齐对 `agy` 分段读取头（`Showing lines X-Y of Z`、`Partial read (lines X-Y of Z). …`）的剥离、真实起始行号 `startLine` 与总行数 `totalLines` 解析，以及 `agy-store` 对 `GENERIC` 工具结果步骤 `media` 图片附件的加载。
  - 补齐 `agy` 新版内置工具适配与 `/side` 旁路安全拦截：`agy-tools` 新增 `edit_file`（`{ Path, Target, Replacement }` → `Edit` Diff 渲染、变更文件统计与「允许并自动接受编辑」按钮）和 `update_steps`（`{ steps }` → `UpdatePlan` 步骤清单进度视图，`UpdatePlanRenderer` 隐藏冗余 `"OK"` 尾注）以及无工具名时的参数形状回退推断；旁路对话 `AGY_SIDE_FORBIDDEN_TOOLS` 新增拦截新版 `"swarm"` 工具，防止跳过默认审批打破只读边界。
  - 打通 `agy` ACP 持久审批与权限模式双向同步：`AgyProvider.handlePermissionRequest` 透传 `approvalKind: "acp_tool_call"` 与 `acpPermissionOptions`，`convertAgyApproval` 按 `approve_always` 优先选择 `allow_always`，使 Web 审批面板与飞书卡片正常提供「始终允许」；`ACPClient` 与 `AgyProvider` 实时同步 `current_mode_update`、`config_option_update` 与 `setSessionMode` 缓存，`toAgyMode` 将空的 `availableModes` 视为未知而非禁用 `auto`，并在账号不支持 `auto` 回退 `default` 或 `agy` 内部切换模式时将真实生效模式回传 `Process` 与前端，避免模式显示失真或切回原模式时被旧缓存短路。
  - 优化 `readAgyStepCallIds` 按 protobuf 长度前缀提取 `call_*` / `toolu_*` 调用 ID（兼容非纯数字后缀模型）并增加按文件与 WAL `stat` 签名的只读缓存，同时更新过时的客户端 `AgyProvider` 说明与调研文档注记。
- 修复 Antigravity（`agy`）发消息卡在「发送中…」与新建会话启动慢，以及设置页导致 8022 服务端 100% CPU 的问题：
  - 修复 `Supervisor` 在发后续消息时误判思考配置变更并反复杀掉重启存活 `agy` 进程的缺陷：`supportsThinkingToggle = false` 的 provider（`agy`、`mcode` 等）不再拿全局 Claude `thinking`/`effort` 做启动参数对比；`reasoningEffort` 对比改为基于进程当前生效档位（含 `init` 回报与原地切换后的值），且对支持 `setReasoningEffort` 的 provider（`agy`、`pi`、`mcode`）优先通过 ACP/RPC 原地切换，不再强行重启；`SessionPage` 和 `SessionCommandService` 同步停止向不支持思考开关的 provider 传递全局 Claude `thinking`/`effort`。
  - 为 Antigravity 新增按项目预热的空闲 `agy acp` 进程池（`POST /api/providers/agy/warm`、`packages/server/src/sdk/providers/agy-prepare.ts`）：打开新建会话选择 Antigravity 或打开空闲 `agy` 会话页时，在后台提前完成 230MB 二进制加载、`initialize` 和只读 `session/list`（触发内嵌语言服务启动、钥匙串鉴权与 `loadCodeAssist`/`fetchAvailableModels` 缓存，且不落盘空会话），真实新建或续接会话直接复用该进程；登录成功、退出登录与 runtime 关闭时自动清理预热进程。
  - 修复打开「设置 → 开发」页后 8022 服务端持续 100% CPU、内存冲高甚至触发 EventLoopWatchdog 重启的根因：`useVersion` 每次渲染返回新的 `refetch`/`refetchFresh` 函数引用，触发 `DevelopmentSettings` 中 `refreshDeployment` 无限循环轮询 `GET /api/deploy/status`，而服务端 `deploy.ts` 在单次状态查询里重复读取并解码全部 20 份历史部署日志。现已用 `useCallback` 稳定 `useVersion` 返回函数、解耦 `DevelopmentSettings` 状态依赖，并优化 `deploy.ts` 仅对运行中任务读日志尾、按需扫描 APK 任务记录。
- 优化本地文件链接的展示样式并修复全站打开跳转 404 问题：会话消息内所有可解析的本地文件链接（`file://` 网址、绝对路径及项目相对路径，覆盖 PDF、Office、Markdown、代码、图片、视频等全部支持类型）改为渲染干净的标签芯片（完整路径与行号保留在悬停 `title` 中），不再整段露出 `[文件名](file:///...)` 原始 Markdown 语法，并新增对 `#L10` / `#L10-L20` 行号锚点的解析与嵌套 `<a>` 防护。前端统一把服务端渲染的 `.local-file-link` / `.local-media-link` 的 `href` 水合改写为带 `BASE_PATH` 的独立查看页地址（如 `/yep/file?path=...`），并把侧栏预览点击拦截覆盖到报告页、`FileViewer`（补齐修饰键新标签页）、`ExitPlanMode`、`Write`、`TaskOutput`、`SessionSavedFilePanel`、`TextRenderer` 及 Git 状态 Markdown 预览，左键在侧栏预览、中键／右键新标签页／复制链接均指向有效页面；同时 `/api/local-file` 对浏览器直接 HTML 导航改为 `302` 重定向至 `${basePath}/file`，避免访问 `/yep` 子路径或 PDF 等非文本文件时出现 404／400。
- 修复侧栏项目行看不到待审批、待回答会话的问题：此前项目行只统计「运行中」（`in-turn`）和未读，会话停在审批或提问时既不算运行中，也没有任何提示，项目折叠时很容易漏掉。现在项目行用与会话卡片相同的状态判定（`resolveSessionStatusBadge`）汇总，出现带脉冲的蓝色徽标：全是审批时显示「待审批」，全是提问时显示「待回答」，两者都有时显示「待处理」，多于一个时附带数量，悬停列出等待中的会话标题；重试中的会话也计入运行中。项目行的未读计数改用与会话卡片未读圆点一致的绿色，蓝色只留给需要你操作的状态。
- 修复会话明明由 Yep 持有、却显示「无法确认是否仍在运行」的问题（典型场景：Antigravity 把耗时命令转到后台后先结束本轮，侧栏既无「运行中」也无「未完成」，输入框空闲，工具还在转圈计时）。会话状态现在由服务端唯一的裁决器 `resolveSessionLifecycle` 统一给出，会话列表（全局、项目、侧栏）、会话详情、展示投影和归档限制共用同一套规则；各 provider 只负责提供证据（自有进程状态、外部进程与日志尾探测、持久化历史的末轮状态）。具体变化：自有进程空闲但仍有后台任务时，详情页显示「后台任务运行中，完成后将自动继续」、侧栏显示「后台运行」，输入框仍可发送，归档会被拦下（防止杀掉后台任务）；自有进程空闲、历史停在半截时如实显示「本轮未完成」，刚结束的一轮在转录落盘前的几秒内以进程自己观察到的结果为准；「无法确认是否仍在运行」只在运行态本身查询失败（如外置 runtime 不可达）时出现。判定为未完成的会话，残留的工具行不再一直转圈计时。Antigravity 一轮被取消、拒绝或出错时，不再把这一轮留下的未结束工具误当成后台任务。Claude、Cursor 和 Codex（rollout 读取）的会话摘要补上末轮状态（已完成／已中断／失败／未完成），Codex 原生历史中无人收尾的最新一轮也按「未完成」处理，不再落成未知。外部会话检测补齐 agy、Cursor CLI 和 MiniMax Code 的进程识别，日志尾探测从只支持 Pi、dsh 扩展到 agy、Codex 和 MiniMax Code：会话日志已收尾时，同目录里空闲的终端不再让它显示为运行中。
- 修复经 frp 访问时所有设备共用一个登录失败计数的问题。frpc 从本机 `127.0.0.1` 连接 Yep，服务端看到的来源 IP 全是回环地址，所以按客户端的登录限流实际上是全局的：公网上任何人连错 5 次，你的手机和浏览器也会被锁 60 秒，已登录设备里的 IP 也全是 `127.0.0.1`。现在 HTTP 和 HTTPS 监听接受可选的 PROXY protocol（v1/v2）头，只采信回环对端发来的头，所以无法从外部伪造；本机脚本、浏览器和飞书 runtime 不发这个头也照常工作。登录与配对限流、会话 `lastIp` 都改用真实客户端地址，格式错误的头直接断开。默认开启，`PROXY_PROTOCOL=off` 可关闭。frpc 需要在 Yep 隧道上加 `transport.proxyProtocolVersion = "v2"`，并且要在部署新版服务之后再改。说明见 `docs/project/public-access-security.md`。
- APK 的 home 节点改到新的公网入口 `8.137.212.122:5750`（此前已从 `47.95.254.240` 迁至 `39.104.66.49`，现继续随呼和浩特 frp 节点迁移至 `8.137.212.122`），连接面板、App 内切服列表和原生侧节点角标同步更新，已保存旧 home 地址的客户端会自动迁移到新入口；同时在连接面板「已保存地址」中内置 `https://air.yueyuan.uk` 并放开显式无端口 `https://` 域名输入校验，便于随时直连访问。
- 修复开启密码登录后 Android APK 内无法登录的问题：密码正确、服务端也创建了会话，但页面立刻又回到登录页。APK 外壳运行在 `https://tauri.localhost`，Yep 页面放在它的跨站 iframe 里。浏览器不会在跨站 iframe 里保存或发送 `SameSite=Lax` 的会话 Cookie，纯 HTTP 节点也无法改用必须带 `Secure` 的 `SameSite=None`。现在页面在 iframe 中登录、配对兑换或初始化账号时会请求 `tokenTransport`，服务端在响应里返回会话 token。之后 fetch 请求带 `Authorization: Bearer`，WebSocket 和图片、视频、下载等 URL 带 `?yep_auth=`。查询参数只在 GET/HEAD 上生效；token 认证的请求不刷新 Cookie；日志里的 token 会被打码。普通浏览器的行为不变，仍然只用 HttpOnly Cookie。APK 外壳会把 token 交给原生侧（只写不读），后台会话监听、通知栏审批、节点角标、原生日志上传和下载都会带上这个 token。服务端和页面改动部署后现有 APK 即可登录；原生侧的改动需要重新打 APK。说明见 `docs/project/public-access-security.md`。
- 修复开启密码登录后本地重新部署无法切服的问题。部署脚本探测 `GET /api/status/workers` 和 `GET /api/version` 时不带登录凭证，服务返回 401，脚本把正在运行的 Yep 当成未验证进程并拒绝停止；若只放行切服，随后的版本检查仍会把 401 当成进程没起来，并误拆 LaunchAgent。现在就绪检查改用无需登录的 `/health`。网页探测返回 401 且 LaunchAgent 为 external 时，用数据目录里的 runtime token 读取 runtime 控制端口的 `/workers` 判断有没有进行中的回合，token 不进入命令行参数。embedded 且开启密码登录时仍然拒绝切服，并提示 `--allow-yep-session-interrupt`。`/api/version` 返回 401 时，构建核对改为比对同一进程提供的 `/build-info.json`。
- Antigravity 会话的上下文用量改按 agy 实际触发压缩的上限计算，不再一律按 1M。agy 的 ACP `usage_update` 报的是模型原始窗口（`size: 1048576`），但 agy 按自带的每模型配置（`CASCADE_USE_EXPERIMENT_CHECKPOINTER.max_token_limit`）在远低于此的位置写入 `CHECKPOINT` 压缩上下文：本机 agy 1.5.16 核对 Gemini 4 Carbon（`M427` → `M417`）、Argon（`M417`）、Neon / Hydrogen 与 Orchestrator（含 `Orchestrator (Carbon)` `M667`）均为 512K（Argon 实测约 51 万压缩），Gemini 3.8 Flash（`M318`）为 256K（实测约 25.4 万压缩）。此前用量条按 1M 计算，Neon 用到 40 万时只显示 38%，离压缩只剩一步也看不出来。现在 Gemini 4 系列（Carbon、Neon、Argon、Hydrogen、Orchestrator）按 512K，Gemini 3.8 Flash 与 Claude 按 256K，GPT-OSS 120B 按 80K，未识别的模型按 agy 默认的 256K；新建会话的模型选择里也显示这些窗口。用量超出窗口时不再自动抬到 Claude 的 1M 档。同时在 LLM 网关默认上限表（`LLM_GATEWAY_MODEL_LIMIT_RULES`）中为 `gemini-4-carbon` 补上 1M 统一共享窗口与长解码输出上限（`1,048,576`），不再回退到 Gemini 2.5/3 的 64K 输出上限。
- 登录失败频控不再是「稍等片刻」式提示，且改密会清掉锁定。此前连续输错密码被限流时只返回 429 和 `Retry-After`，登录页只显示「尝试失败次数过多，请稍等片刻再试。」；密码错误时也不说还剩几次。现在限流响应带上触发的档位（`soft` 60 秒 / `hard` 15 分钟 / 全局 60 秒）、本次锁定时长和剩余秒数（`tier`、`lockoutSec`、`retryAfterSec`），密码错误响应带上「还能试几次」和「再错会锁多久」（`attemptsRemaining`、`nextLockoutSec`、`nextTier`）。登录页据此显示「再输错 N 次将锁定登录 X」和锁定期间的实时倒计时，锁定期间输入框与登录按钮禁用。同时修掉 `yepanywhere --setup-auth` 改密后运行中的服务仍用旧密码校验、锁定继续存在的问题：登录与配对兑换前会比对 `auth.json` 的文件签名并重载账号（只采纳 `enabled`/`localhostOpen`/`account`，不复活已吊销的会话），凭证变化时清空频控；`/enable`、`/change-password` 成功后同样清空频控。顺带修掉登录页输入框与按钮尺寸字体不统一的问题：隐藏的用户名字段用了从未定义的 `.visually-hidden`，因此以浏览器默认样式真实渲染，现在补上该无障碍工具类（`.visually-hidden`、`.sr-only` 一并生效），并补上此前完全没有样式的找回密码提示。
- 修复服务重启或会话索引版本升级后，侧栏项目只剩一两个会话的问题（例如 `api-testing` 有 300 多个会话，侧栏只显示 4 个；会话文件和数据都没有丢）。原因有三处：同一项目的多个并发请求各自新建一份空索引，后建的那份顶替了正在扫描的那份，结果扫描完把空索引写回磁盘，30 秒内的列表请求都直接返回空；打开单个会话会往还没扫描过的索引里写入这一条，之后的列表请求看到索引不为空，就把这一两条当成完整列表返回；全量扫描期间并发的列表请求还会读到扫到一半的结果。侧栏是增量更新，不会自动重拉，所以残缺的列表会一直留着。现在同一项目的冷加载只进行一次；索引新增「已完整扫描」标记，没有这个标记的索引（包括旧版本留下的索引文件）一律先等全量扫描完成，再返回列表；扫描结果在本地拼好后一次性替换，不再暴露中间状态。另外，单个会话解析失败不再清空整个列表，索引写盘失败也不再丢弃已经扫描出的结果，下次扫描时会重试写盘。全文搜索的内容索引修复了同样的并发加载问题。
- 修复 agent 自己继续工作时会话被显示成「已中断」的问题，涉及 Antigravity、Pi，以及侧栏和会话页的状态展示。agy 的后台命令或计时器结束后，agy 会在没有提问的情况下自己继续工作；Pi 的扩展（如 pi-subagents 异步子任务完成、goal 续跑）也会自己开始新的一轮。此前 Yep 只在提问期间读取 provider 事件，这些轮次进行时会话显示空闲，transcript 停在一半就被判成中断：侧栏出现 `Cont`，最后一段显示「已中断，用时 X」，底部显示「本轮已中断」，输入框提示「发送一条消息以恢复会话」。现在 provider 在两次提问之间也读取事件，把这样的轮次标成运行中，期间可以插入消息、中断，结束后照常收尾。Pi 下一次提问也不会再被上一轮残留的结束事件提前截断；扩展命令（如 `/goal`）不再一直等待一个不存在的回合结束。agy 还有后台任务没结束时，Yep 不再回收这个空闲进程，以免连带杀掉后台任务。
- 会话状态改用中文说清楚，「中断」和「没跑完」分开显示。「已中断」只用于确有停止记录的情况（手动停止、provider 的 abort 标记）。记录停在一轮中间、又没有进程在运行时显示「未完成」，表示 agent 进程中途退出了（例如服务重启），发送消息可继续；进程还持有会话时不再根据记录形状下结论。侧栏原来的 `Cont`、`Appr`、`Q`、`Hold` 缩写改为「待审批」「待回答」「重试中」「已暂停」「失败」「已中断」「未完成」，悬停时说明原因和可以做什么；中断、未完成和重试中的颜色也区分开。已经由 Yep 进程持有的空闲会话，输入框提示改为「发送消息继续对话」。会话索引版本升级，旧缓存会重建一次。
- 优化 Antigravity 用量查询性能与错误容错：查询用量（`agy -p /usage`、`agy -p /credits`）时注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，避免冷启动时向远端更新服务发出冗余探测请求；对代理抖动导致的 `Bad Gateway`（502）、`upstream proxy` 超时等瞬态网络错误增加自动退避重试；当强制刷新因网络或代理不可用失败时，自动沿用并展示上一次成功的有效用量缓存（标记为历史缓存），避免因单次网络抖动导致整个用量卡片崩溃报错；同时清洗底层生硬的 Go 进程堆栈与内部命令行路径，转义为人性化的网络与代理状态提示；在单次 credits 查询失败时自动继承之前已知的 credits 余额。
- 修复 `YEP_AGY_PROXY` 出口不可用时 Antigravity 被当成「已退出登录」的问题：agy 刷新 token 走这个出口，出口断了就报 `Authentication required` / `Please sign in`，此前 Yep 据此把 agy 标记为未登录，新建会话里 agy 消失，会话报错也提示重新登录（其实保存的登录仍有效）。现在本机分流代理会记住最近一次通过 `YEP_AGY_PROXY` 建隧道失败的原因（5 分钟内有效，有一次成功就清除，日志事件 `agy_upstream_proxy_failed`）；在此期间 `agy models` 的登录提示不再把 agy 标成未登录，会话报错改为说明代理出口不可用（`errorCode: agy.proxy_unavailable`）。
- 修复 Antigravity 在无法登录（或 token 刷新失败）时重试、编辑提问，每点一次就在会话列表里多出一条同名「未知」会话的问题：编辑分支会先调用 agy 的 `ForkConversation` 复制历史，再接入新会话，而此前登录检查要到接入那一步才报错，复制出来的会话已经落盘，又没有登记分支关系，于是作为独立会话显示。现在分叉前先等 `session/list` 的登录检查通过，失败时不会产生复制；分叉成功后如果接入、设置模型等后续步骤失败（例如出口不可用时 agy 拿不到模型配置，报「Antigravity does not offer model …」），也会先把分叉会话报告给 Yep 再报错，分支关系照常记录，错误显示在这条分支上，列表仍合并成一项。
- 修复 Antigravity 一次回复里发出多个工具调用时耗时显示错乱、不断跳变的问题：agy 把同一个 planner step 里的所有调用都记在这一步开始的时间上，结果步骤的时间又是调用发出而不是结束的时间，所以运行中的调用全部显示同一个耗时，已完成的调用在实时结果和落盘记录之间来回跳（例如 1m52s 变成 24s）。现在历史记录按 agy 结果里的 `Created At`/`Completed At` 计算每个调用的耗时，实时结果也带上同样的耗时；运行中的调用以实时事件到达的时间为起点，磁盘刷新不会再把它们拉回共同起点。agy 先把整段回复里的调用都列出来、回复写完后再依次执行，所以一次发出很多调用时，大部分会显示为运行中排队，这是 agy 的真实状态。
- 修复 Pi、Codex 会话的主进程已释放（闲置超过 60 分钟被回收、agent runtime 重启或部署后）时，旁路聊天一直显示「旁路聊天正在等待当前会话就绪」、无法发送的问题。旁路聊天依附于主会话的常驻进程；此前主进程不在时服务端只会回报「未就绪」，而轮询本身不会启动进程，只有先给主任务发一条消息才能恢复。现在主进程不在时旁路聊天可以直接发送：第一次发送时服务端会先在不发起回合的前提下恢复主会话进程（沿用会话记录的模型和思考等级，不会改动主任务），再创建旁路对话。轮询只报告可用状态，不会启动进程；由外部进程控制的会话不会被接管。
- 修复 Pi 会话在不发消息的情况下被恢复（例如空闲时执行压缩）时，思考等级被重置的问题：此前恢复时没有带上思考设置，Pi 会把会话写成 `off`（部分模型会改成 `minimal`），之后的回合沿用这个低等级。现在沿用会话记录的思考等级。
- 修复 Pi 及其他 provider 会话在长时间离开后重新进入或切回标签页时不自动刷新、仍停留在旧快照的问题：客户端不再因本地旧缓存的 `epoch` 不同而丢弃 HTTP 拉回的新视图（也不再因旧缓存跳过 409 冲突重试）；WebSocket 在长时间后台/休眠耗尽重连次数进入 `disconnected` 后，页面恢复可见或网络恢复时自动重新发起重连；服务端 `SessionDisplayService` 在订阅或读取快照命中内存缓存时会先校验一次文件 `stamp`（未变则不重读历史），避免返回过期投影；`PiSessionReader.getSessionFileStats()` 及单会话读取改为直接 `stat` 已知文件路径，不再受 5 秒全目录扫描缓存延迟影响。
- 修复 agent 回复里用 `file://` 网址写的本地文件链接（如 Codex 常用的 `[下载 xx.docx](<file:///Users/.../xx.docx>)`）只显示为纯文本、无法点击的问题。这类链接现在和绝对路径链接一样渲染为文件链接，点击打开文件预览，非文本文件（如 `.docx`）可在预览里下载；只接受本机的 `file:///` 和 `file://localhost/` 地址。
- Pi 与 MiniMax Code 的用户提问现在会随实时流一起出现在展示投影里（此前这两家只转发工具调用，插入或排队的消息要等会话文件重读才看得到）。运行中插入的消息立即作为新的提问出现；提供方把它落盘后，服务端按文本把落盘记录认领回同一个提问节点（沿用客户端 uuid 和 tempId），不会在读文件后多出一条重复提问。Pi 在回合中真正送达 steering 消息时，按落盘 entry id 补一条带客户端身份的用户回显，前端据此原地换掉乐观行。被中断而根本没送达的插入，在回合结束后的重读中清理掉，不再残留一条假提问。
- 修复 Pi 与 MiniMax Code 会话运行期间在输入框插入消息后（Enter 直接插入，或 Ctrl+Enter 排队）界面上看不到任何反馈、无法判断是否传达的问题。这两家的实时展示通道只转发工具调用，用户消息正文（包括服务端写入流的乐观回显）会被丢弃，而前端又把这条回显当成已送达，于是「发送中」气泡在消息真正可见之前就被移除；插入的消息还要等本轮工具调用执行完才会被提供方取用，等待期界面上是空的。现在运行中插入的那条消息在流里的回显不再用于确认送达（这两家的展示通道只转发工具调用，正文回显本来也不会成为可见内容）：气泡保留到落盘的历史（或展示投影里的同一提问）出现为止，运行中插入时注明「已插入当前轮 · 工具执行结束后送达」，回合结束时兜底清理，避免提供方展开提示词后气泡长期滞留。排队（Ctrl+Enter）成功后也不再先撤掉气泡：立即显示「已排队 · 本轮结束后发送」，等服务端的队列快照带上这条消息再换成可取消的队列卡片，不再出现排队后界面空白、分不清是否进队列的情况。
- 修复浏览器偶尔跑着旧版客户端、打开会话只显示一大段 `unrecognized_keys` 校验报错的问题。在同一个标签页里后退或前进，越过上次页面重新加载的位置时，Chrome 直接用缓存里的旧 `index.html`（`no-cache` 也不会重新校验），旧客户端因此复活。这个标签页部署后已经自动刷新过一次，防止反复刷新的标记一直留着，所以复活的旧页面不会再刷新。现在，从历史记录或往返缓存（bfcache）恢复的页面照常检查版本并刷新；防循环改为限时（同一版本 60 秒内只刷新一次，10 分钟内最多 3 次）。会话数据与客户端 schema 不符时，先检查版本：客户端过期就自动刷新，刷新被限制时提示手动刷新；版本一致则显示两端 buildId 和精简的字段差异，不再整段显示 Zod 原始报错。
- 恢复会话底部的「进行中」状态行（呼吸圆点和轮换短语）：会话运行时始终显示，结束或压缩上下文时隐藏，所有 provider 一致。此前只要这一轮出现过思考内容，状态行就整轮隐藏，Codex、Pi 等几乎每轮都有思考的会话因此长期看不到它。
- 修复 Cursor 后台任务结束后把这一问已经写好的回复收进「已完成」、外面只剩补答的问题。后台通知紧前面的那段助手正文留在折叠外，和「后台任务已结束」以及后面的短回复一起可见；工具和思考仍收在「已完成」里。同一段思考已经写在 Cursor 落盘里时，不再从 runtime 日志再补一条。
- 修复 Cursor 会话还在运行时，主会话里的「LLM 思考中 / 工具执行中」会晚出现或中途消失的问题。历史重读会把已经落盘的工具和正文看成这一轮已经结束，overlay 里残留的上一轮结果也会把当前回合收口；现在只要进程仍在这一轮里，重读之后会把展示活动恢复为运行中，空闲之后的刷新才允许收成结束。
- 修复通过 HTTP 加 IP 地址远程访问（如 `http://<ip>:<port>/yep/`）时复制消息丢图的问题：浏览器把这种页面视为非安全上下文，异步剪贴板接口不可用，此前只复制文字，复制按钮显示「部分附件未能包含」。现在在 `copy` 事件里同步写入带受管引用的 HTML，粘回 Yep 输入框时图片和文件都会带回来。在这种地址上粘贴到其他应用仍然只有文字，这是浏览器的限制。
- Cursor 新建会话可以直接打开还未落盘的聊天，首屏无需等待项目索引。启动超时覆盖预热进程交接，发送时复用已设置的会话模式，续聊时忽略 ACP 重放的历史更新。预热按项目和基础模型复用，斜杠命令与技能从会话所在项目发现。过程折叠保留直播时的展开入口，从 runtime 日志恢复本轮状态与起止时间，并把错误放回对应的提问下。
- Cursor 新建会话会在带参数的模型目录到达后，把已保存的模型表达式展开成模型、上下文窗口、Fast 和思考强度，不再停在一条原始字符串上。目录里已经没有的参数值会回到该模型当前的可选项。旧变体 id（如 `claude-opus-5-5-high`、`gpt-5.6-sol-high-fast`）在会话徽章里拆成模型和名字里实际带有的思考强度或 Fast，不会补上没有保存过的上下文。
- runtime 或主服务卡死后能自动恢复，不再一直打不开页面。之前进程活着但主线程被同步代码锁死时，launchd 认为它还在运行、不会重启，主服务调 runtime 的请求要等 Node 默认的 300 秒才失败，表现为页面一直转圈或连不上。现在 runtime 和主服务各带一个事件循环看门狗（独立 worker 线程）：主线程超过 30 秒没有转动时，先把卡住的 JS 调用栈写进 err 日志（`[EventLoopWatchdog] … main thread stack`），再结束进程，由 launchd 在 10 秒内拉起。阈值由 `YEP_EVENT_LOOP_WATCHDOG_MS` 控制，默认只在 `NODE_ENV=production` 下启用，设为 `0` 关闭。主服务调用独立 runtime 的普通请求 30 秒超时，新建/恢复会话、Cursor 预热、发送消息、切换模型等 120 秒超时，超时报错写明是哪个请求。`/btw`、压缩和 Codex 原生控制这类要等模型完成的请求改为心跳流式响应：runtime 立即应答并每 15 秒发一次心跳，超过 60 秒没有任何数据即判定 runtime 已失联；工作本身的上限为压缩 35 分钟、其余 10 分钟，不再被 Node 默认的 300 秒截断。codex-bridge 侧车同样带看门狗，其 LaunchAgent 补上了此前缺失的崩溃自动重启策略（需重新执行 `scripts/install-launchagents.sh` 生效）。
- 修复主服务启动时反复内存溢出（`JavaScript heap out of memory`）的主要原因：外置 runtime 形态下主服务每次启动都从 runtime 拉取整个事件日志（实测 167 个文件、439 MB、约 28 万条记录，只用到其中 1 条会话 ID 变更），单进程峰值堆达 2.4 GB，日志接近 512 MB 上限时还会因超出字符串长度而启动失败。现在 `/replay` 必须指定会话、进程或记录类型（runtime 控制协议升至 7，部署时需同时重启 runtime），只读取含该类型的日志文件并逐行流式解析，启动时的这一步从约 4 秒、2.4 GB 降到 4 ms、11 MB。
- runtime 卡住或重启时主服务照常启动并提供会话列表和历史，在后台退避重连 runtime，不再因连不上 runtime 而反复退出、整个页面打不开。runtime 的会话事件流新增心跳，主服务对两条事件流都做空闲检测（60 秒无数据即重连）并限制建连等待；runtime 重启后已打开的会话页会自动重新订阅，不再停在已断开的流上。
- 修复两处可锁死事件循环的同步死循环：Cursor `store.db` 中的 protobuf 长度字段第 5 字节溢出为负数时读取位置回退并原地空转（损坏或格式变化的 blob 即可触发）；Codex 推理流的 `summaryIndex`/`contentIndex` 为超大整数时同步填充数十亿个空槽。流式内容块索引统一限制在 10000 以内。
- Cursor 预热进程的认证与建会话限时 30 秒，超时即关闭进程，不再因卡在登录而让新建会话永久挂起；预热会话数上限 4 个并按 10 分钟定时过期，空闲期间已退出的预热进程不再被取用；runtime 关闭时一并关闭预热进程。
- 主服务调用 codex-bridge（4510）的控制请求限时 10 秒（取用量时 30 秒），bridge 无响应时会话列表、收件箱不再挂 300 秒；bridge 事件流增加空闲检测。runtime 与 bridge、bridge 与上游 app-server 的 WebSocket 握手限时 10 秒。
- Codex 回合中 app-server 超过 5 分钟没有任何事件时发一次 `thread/read` 探活，30 秒内仍无应答则关闭连接并结束回合，不再一直显示「进行中」。
- 关闭 Cursor/Gemini/MiniMax Code（ACP）和 Pi 进程时结束整个进程组并在 3 秒后升级为 SIGKILL，Cursor 的 `worker-server` 等子进程不再成为孤儿进程。
- 降低主服务内存与卡顿：Cursor 会话列表先按 `meta.json` 的工作目录过滤，不再为每个项目逐个打开全部 `store.db`，解析结果按文件状态缓存（重复读取 36 MB 的会话从约 100 ms 降到 1 ms），runtime 不再每发一条消息就整库重读；Codex 规范事件日志按会话读取，打开一个会话不再把整个日志常驻内存（实测 190 MB 日志由占用 270 MB 堆降到 2 MB）；Pi 会话解析缓存改为所有项目共享 96 MB 上限；Codex 会话清单扫描限制并发、只重读有变化的文件；文件监视的周期重扫改为异步。
- 修复索引写锁的过期锁删除失败（权限、只读卷）时无休止重试的问题；Codex 分支树遍历、飞书长文本切分增加防死循环保护；入站 WebSocket 压缩帧解压后上限 32 MB。
- Codex 模型路由启动失败时，错误日志写明失败阶段和原因（代理地址中的凭据会被隐去），不再只有一句笼统的 `Codex model routing failed`；配置探测总时限 25 秒。
- 修复同时使用三种 Cursor 模型后 runtime 卡死、页面打不开的问题：Cursor 预热池满了要淘汰最早的空闲进程时，默认模型的键是空字符串，被误判为「没有可淘汰的进程」而什么都没删，外层循环因此永远不结束，runtime 进程占满一个 CPU 核且不再响应任何请求，主服务调用 runtime 全部超时。现在按条目而不是键判断，淘汰不掉时也会立即退出循环。
- 修复 Cursor 会话把用户消息吞掉、回答折进「已完成」、以及思考和状态行错位的问题。后台任务结束时 Cursor 写进 user 的 `<system_notification>` 和 `Briefly inform the user...` 不再占用户气泡、回合号和右侧问题索引，改成一条「后台任务已结束」系统行。直播提问只在落盘原文一致时才收掉，编号对不上时不再插进上一问。最后一段真正的助手正文留在折叠外面，后面再跟上思考或工具也不会把回答收进去；耗时只用这一问自己的时间。思考对不上锚点时留在本回合工具或正文之前，短句也能对齐。进行中的回合已经有思考预览时不再叠一句 `Working on it.`；工具组不是每个调用都有可靠起止时间时，不再显示残缺的「累计耗时」。
- 修复 `GET /api/sessions/:sessionId/locate` 无法定位 DeepSeek Harness（dsh）和 MiniMax Code（mcode）会话的问题：最后一步「逐个 provider 扫描」没有传入这两个 provider 的 reader，因此只拿会话 ID 的跳转和 agent 永远返回「Session not found」。
- 修复设置了反向代理前缀（如 `/yep`）时登录鉴权的路径豁免失效的问题：鉴权中间件拿带前缀的完整路径去匹配 `/api/auth/*`、`/health`，导致开启密码登录后登录接口本身也要求已登录。现在会先去掉前缀再匹配。
- 修复会话内搜索（`Cmd/Ctrl+F`）搜得到却不跳转、长消息后半段搜不到的问题，同时把定位精确到命中的文字。
  - **跳转失效**：搜索索引返回原始消息 id，而默认展示链路中 assistant 正文的行 id 是派生的（如 `text:<id>:<块序号>`），两边对不上，命中 assistant 回复时既不滚动也没有标识。现在展示段落带上来源消息 id，折叠进「过程」的中间文字也会记录在过程段上；全局搜索结果跳进会话也因此生效。
  - **长消息搜不到**：每条消息原来只索引前 2000 个字符，现在放宽到 64000 个字符。旧索引在首次搜索时自动重建。
  - **按出现位置导航**：同一条消息出现多次时逐处跳转，计数按出现次数而不是消息条数。打开搜索后从最新的一处开始。
  - **命中标识**：搜索期间所有可见命中都用浅色标出，当前一处用强调色，并滚动到这一处，而不是把整轮回复滚到中间。搜索打开期间一直保留，关闭后清除；跨加粗、链接等格式的文字也能匹配。不支持 CSS Custom Highlight API 的浏览器退回到闪烁整条消息。
  - **默认只搜最终结果**：被折叠进「过程」的中间文字（工具调用之间的进度说明）默认不参与搜索，会话内搜索和全局搜索都是如此。会话内搜索框新增「包含折叠的过程内容」开关，每次打开搜索都默认关闭；打开后命中折叠内容时会自动展开对应的过程并标出命中文字。接口参数为 `GET /api/search?includeFolded=true`。
- 修复外置 agent runtime（`YEP_RUNTIME_EXTERNAL`）下 Codex 目标全部不可用的问题：runtime 控制服务缺少 `/processes/:id/goal` 路由，目标对话框的读取、设定、暂停、清除都返回 `Runtime request failed (404)`。
- 修复经 Yep 设定的 Codex 目标不被视为用户指令的问题：`thread/goal/set`、`thread/goal/clear` 现在带上 `origin: "user"`（Codex 0.16x 起的字段，旧版本会忽略）。缺少该字段时 Codex 不会把「用户设定了目标」写入模型历史，自动审批（Guardian）也不把目标当作用户授权。
- 修复 Codex 自行发起的回合（目标续跑、`/review`、空闲时的 `/compact`）期间会话仍显示空闲的问题：此前进程状态停在空闲，界面没有运行指示和停止按钮，空闲超过驻留时长（默认 60 分钟）时还可能在目标执行中途被回收。现在 Codex 开始这类回合时进程转为运行中，回合结束后回到空闲。
- Codex 记录为用户角色的内部上下文（目标续跑提示 `<codex_internal_context source="goal">`、用户目标变更 `source="user_goal"`、旧版 `<goal_context>`）不再被当作用户消息显示，也不再作为会话标题或提问列表项。
- 修复 Pi 会话编辑历史消息后看不到分支切换器、无法切回原分支的问题：会话页默认的展示链路只从 `/metadata` 读取分支信息，而该接口只为 Codex 生成编辑分支，Pi 的 fork 家族只出现在完整的会话详情接口中，切换器因此缺少候选分支而不显示。现在 `/metadata` 同样返回 Pi 的分支状态（只在存在 fork 关系的会话上计算，复用已解析的会话快照）；编辑后跳转到新会话时也会像 Codex 一样短暂轮询，直到分支信息就绪。同时修复编辑后的文本与原文完全相同（例如重新提交「继续」）时切换器消失或挂到错误消息上的问题：Pi 的 fork 会保留复制部分的原 entry id，分支边界改为按 id 判定，不再按文本比对。
- 修复新建 Pi 会话后侧栏同时出现两个相同会话、会话页显示「未命名」且需要刷新才恢复的问题。原因是 Pi 加载原生扩展后才返回会话 ID，启动超过 5 秒时服务端会先用临时 ID 登记并返回给客户端，真实 ID 稍后才到；而侧栏不处理 ID 变更事件，会话页的展示订阅和 `/metadata` 也一直返回请求时的临时 ID，于是临时会话一直留在侧栏并停在「思考中」，页面也停在临时地址上。现在新建 Pi 会话（含附件先建会话的流程）会等待 Pi 返回真实 ID（最长 30 秒，超时或启动失败直接报错并保留输入），不再暴露临时 ID。其他仍可能先返回临时 ID 的情况也一并兜底：后来打开的会话页会收到 ID 变更并跳到真实地址，`/metadata` 按别名返回真实 ID，侧栏收到 ID 变更后把临时卡片改名或合并到真实会话；在临时地址上记录的访问与已读状态也转到真实 ID，避免看过的会话仍显示未读。

## [2026.11.1] - 2026-11-12

### Added
- 新增会话只读分享链接：会话右侧「⋯」菜单新增「分享链接…」，选择有效期（1 天／7 天／30 天／永久）后生成带 token 的链接并自动复制，打开者无需登录即可查看。链接内容是生成时冻结的快照（与 ChatGPT 网页端分享一致），之后的新消息不会出现；想分享新内容就再生成一个。对话框同时列出该会话已有的有效链接，可复制或撤销，撤销与过期立即生效。分享页（`/share/<token>`）独立于主界面渲染，不触发登录跳转，只展示标题、provider、模型和项目目录名，不包含项目完整路径和会话 ID；页面提供「查看 Markdown」，即同一快照的纯文本版本（`/api/public/session-shares/<token>/transcript.md`），可以直接交给其他机器上的 agent 阅读。快照存放在数据目录的 `session-shares/` 下（仅所有者可读写），抓取方式是在服务端进程内重放会话详情接口，所以内容与所有者看到的一致，适用于所有 provider（包括只读的 dsh）；Codex 等分页加载的历史会一并取全，单个快照超过 40 MB 时会去掉内嵌图片后重试，页面会提示历史不完整或图片已省略。原有 Cloudflare R2 HTML 快照分享（需手动配置 `sharing.json`）保留，菜单文案改为「分享 HTML 快照」以便区分。
- 新增会话纯文本导出接口 `GET /api/projects/:projectId/sessions/:sessionId/transcript`（需登录）：默认输出 Markdown，工具调用及其结果放在对应的助手回合下，工具输出默认截断为 4000 字符；`?thinking=1` 包含思考内容，`?toolOutputLimit=0` 不截断，`?format=json` 返回规范化消息。「复制会话信息」新增 `Transcript:` 一行，粘贴给其他机器上的 agent 时，它可以通过 HTTP 读取会话，不再因为本机没有该 provider 的会话文件而读取失败。
- 侧栏项目的分支图标同时显示本地和远端的提交差异：图标颜色和圆点仍表示工作区是否有未提交改动；图标右侧的 `↑N` 是还没推送到上游的本地提交，`↓N` 是远端默认分支（如 `origin/main`）上还没合入当前分支的提交（在 `main` 上时即待拉取的提交；本地和远端都有新提交时 `↓` 显示为警告色）。点击「最近会话」旁的刷新按钮会对侧栏中可见的 Git 项目执行一次 `git fetch`（新接口 `POST /api/projects/git/fetch`），获取期间分支图标轻微闪动，完成后自动刷新，有人合入 `main` 后即可看到。fetch 只在手动刷新时执行，不会在轮询中联网；同一仓库（含多个 worktree）只 fetch 一次、15 秒内成功过的跳过，禁止交互式认证且 20 秒超时，不触发 gc/maintenance。悬停弹层分别列出与上游、与主干的差异、上次获取时间和获取失败原因，并说明侧栏箭头的含义。远端默认分支与当前分支没有共同历史时（例如托管平台建仓时在 `main` 上生成的占位「Initial commit」，实际开发在其他分支），不再拿它比较，`↓` 改按上游计算，弹层注明「与当前分支没有共同历史，不作比较」。

### Changed
- 只有 stash、没有工作区改动的项目不再显示为「有改动」，stash 数量仍在 Git 弹层和项目卡片中显示。
- Codex 和 Pi 的 `/` 菜单改为与各自 CLI 的 `/` 列表一致（Codex 按 `codex-cli` 0.167 终端界面的顺序和说明列出内置命令，当前模型支持 Fast 服务档时在 `/model` 后列出 `/fast`，`/quit`、`/btw` 与终端一样只在输入前缀后出现，`/apps` 不在列表中；Pi 先列 Pi 1.5.0 的内置命令，再按提示模板、扩展命令、技能的顺序列出 Pi 报告的命令；两者都已与本机真实终端的 `/` 列表逐项核对一致），新建会话、运行中和空闲会话都显示同一份列表，最后附上 Yep 的 `/side`、`/btw`（Pi）。Yep 能执行的命令标为「Yep」，照常由 Yep 处理（Codex：`/compact`、`/model`、`/review`、`/goal`、`/side`、`/btw`；Pi：`/compact`、`/model`）；只在终端界面里有效的命令（如 `/vim`、`/theme`、Pi 的 `/tree`、`/settings`）标为「仅终端」，选中或发送时提示无法在 Yep 中执行，不再作为普通文字发给模型（Codex 的命令别名如 `/cwd`、`/clean` 同样识别；Pi 扩展命令与内置命令同名时仍交给 Pi 执行）。新建 Codex 会话时 `/fast` 切换 Fast（优先）开关（会话中途仍为仅终端）。手动输入 `/model` 现在也会打开模型切换，会话未运行时给出提示，不再静默无反应；新建会话中发送需要会话才能执行的命令（如 `/compact`）时提示先开始会话。
- Codex 的 `/goal` 与 Codex 终端行为对齐：新建会话输入 `/` 会列出 `/goal`（此前 Codex 新建会话的 `/` 菜单为空、工具栏也没有 `/` 按钮）。在新建会话中发送 `/goal <目标>` 会先创建会话（不发起普通回合），再设定 Codex 原生目标，由 Codex 自动开始第一轮目标回合；此前这段文字会作为普通提示发给模型，目标并没有设定。新建会话的 `/goal` 不接受附件，也必须带目标文字。会话进程未运行时（空闲、服务重启后）`/goal` 仍可用：会先在不发起回合的前提下恢复进程（只读 `thread/goal/get`），再打开目标对话框；此前会提示「请先发送一条消息」。新增 `/goal pause`、`/goal resume`、`/goal clear` 直接执行对应操作，`/goal edit` 打开对话框，与 Codex 终端一致；其他文字仍预填为目标描述。

### Fixed
- 修复 Yep 自动／手动归档移动 Codex 源文件，导致 Codex 桌面端历史报 `missing source rollout` 的问题：Codex（含 `codex-oss`）归档与取消归档只修改 Yep 元数据，保留原路径、内容和空闲进程，不再发送文件删除事件。新增已恢复旧归档的校验／备份迁移工具；清除旧清单与隐藏标记时保留归档副本，并在新版首次启动时重放待完成迁移，避免旧进程缓存覆盖磁盘修复。说明见 `docs/project/codex-archive-safety.md`。
- 修复 `GET /api/sessions/:sessionId/locate` 无法定位 DeepSeek Harness（dsh）和 MiniMax Code（mcode）会话的问题：最后一步「逐个 provider 扫描」没有传入这两个 provider 的 reader，因此只拿会话 ID 的跳转和 agent 永远返回「Session not found」。
- 修复设置了反向代理前缀（如 `/yep`）时登录鉴权的路径豁免失效的问题：鉴权中间件拿带前缀的完整路径去匹配 `/api/auth/*`、`/health`，导致开启密码登录后登录接口本身也要求已登录。现在会先去掉前缀再匹配。
- 修复会话内搜索（`Cmd/Ctrl+F`）搜得到却不跳转、长消息后半段搜不到的问题，同时把定位精确到命中的文字。
  - **跳转失效**：搜索索引返回原始消息 id，而默认展示链路中 assistant 正文的行 id 是派生的（如 `text:<id>:<块序号>`），两边对不上，命中 assistant 回复时既不滚动也没有标识。现在展示段落带上来源消息 id，折叠进「过程」的中间文字也会记录在过程段上；全局搜索结果跳进会话也因此生效。
  - **长消息搜不到**：每条消息原来只索引前 2000 个字符，现在放宽到 64000 个字符。旧索引在首次搜索时自动重建。
  - **按出现位置导航**：同一条消息出现多次时逐处跳转，计数按出现次数而不是消息条数。打开搜索后从最新的一处开始。
  - **命中标识**：搜索期间所有可见命中都用浅色标出，当前一处用强调色，并滚动到这一处，而不是把整轮回复滚到中间。搜索打开期间一直保留，关闭后清除；跨加粗、链接等格式的文字也能匹配。不支持 CSS Custom Highlight API 的浏览器退回到闪烁整条消息。
  - **默认只搜最终结果**：被折叠进「过程」的中间文字（工具调用之间的进度说明）默认不参与搜索，会话内搜索和全局搜索都是如此。会话内搜索框新增「包含折叠的过程内容」开关，每次打开搜索都默认关闭；打开后命中折叠内容时会自动展开对应的过程并标出命中文字。接口参数为 `GET /api/search?includeFolded=true`。
- 修复外置 agent runtime（`YEP_RUNTIME_EXTERNAL`）下 Codex 目标全部不可用的问题：runtime 控制服务缺少 `/processes/:id/goal` 路由，目标对话框的读取、设定、暂停、清除都返回 `Runtime request failed (404)`。
- 修复经 Yep 设定的 Codex 目标不被视为用户指令的问题：`thread/goal/set`、`thread/goal/clear` 现在带上 `origin: "user"`（Codex 0.16x 起的字段，旧版本会忽略）。缺少该字段时 Codex 不会把「用户设定了目标」写入模型历史，自动审批（Guardian）也不把目标当作用户授权。
- 修复 Codex 自行发起的回合（目标续跑、`/review`、空闲时的 `/compact`）期间会话仍显示空闲的问题：此前进程状态停在空闲，界面没有运行指示和停止按钮，空闲超过驻留时长（默认 60 分钟）时还可能在目标执行中途被回收。现在 Codex 开始这类回合时进程转为运行中，回合结束后回到空闲。
- Codex 记录为用户角色的内部上下文（目标续跑提示 `<codex_internal_context source="goal">`、用户目标变更 `source="user_goal"`、旧版 `<goal_context>`）不再被当作用户消息显示，也不再作为会话标题或提问列表项。
- 修复 Pi 会话编辑历史消息后看不到分支切换器、无法切回原分支的问题：会话页默认的展示链路只从 `/metadata` 读取分支信息，而该接口只为 Codex 生成编辑分支，Pi 的 fork 家族只出现在完整的会话详情接口中，切换器因此缺少候选分支而不显示。现在 `/metadata` 同样返回 Pi 的分支状态（只在存在 fork 关系的会话上计算，复用已解析的会话快照）；编辑后跳转到新会话时也会像 Codex 一样短暂轮询，直到分支信息就绪。同时修复编辑后的文本与原文完全相同（例如重新提交「继续」）时切换器消失或挂到错误消息上的问题：Pi 的 fork 会保留复制部分的原 entry id，分支边界改为按 id 判定，不再按文本比对。
- 修复新建 Pi 会话后侧栏同时出现两个相同会话、会话页显示「未命名」且需要刷新才恢复的问题。原因是 Pi 加载原生扩展后才返回会话 ID，启动超过 5 秒时服务端会先用临时 ID 登记并返回给客户端，真实 ID 稍后才到；而侧栏不处理 ID 变更事件，会话页的展示订阅和 `/metadata` 也一直返回请求时的临时 ID，于是临时会话一直留在侧栏并停在「思考中」，页面也停在临时地址上。现在新建 Pi 会话（含附件先建会话的流程）会等待 Pi 返回真实 ID（最长 30 秒，超时或启动失败直接报错并保留输入），不再暴露临时 ID。其他仍可能先返回临时 ID 的情况也一并兜底：后来打开的会话页会收到 ID 变更并跳到真实地址，`/metadata` 按别名返回真实 ID，侧栏收到 ID 变更后把临时卡片改名或合并到真实会话；在临时地址上记录的访问与已读状态也转到真实 ID，避免看过的会话仍显示未读。

## [2026.11.0] - 2026-11-04

### Added
- Pi 会话支持上下文压缩：输入框发送 `/compact` 即调用 Pi 原生压缩，`/compact <说明>` 把说明作为摘要指引（与终端 Pi 的用法一致，最多 4000 字符），不再把这段文字当作普通消息发给模型；会话菜单中的「压缩上下文」对 Pi 会话同样可用，`/compact` 也出现在 Pi 的命令补全中（Pi 的命令列表不再混入 Claude 专属命令）。压缩在回合之间执行：当前回合进行中时会等它结束再压缩，不会像终端 Pi 那样中断回合；压缩期间显示「正在压缩上下文…」，完成后时间线出现「上下文已压缩」标记（与刷新后读取的记录一致），失败时提示 Pi 给出的原因。Pi 达到阈值或上下文溢出时的自动压缩也会实时显示同样的状态和标记。历史会话的进程已退出时，会恢复原会话后直接压缩，无需先发送普通消息。压缩后、下一次回复前，上下文用量显示为「?/窗口大小」（与终端 Pi 一致，提示用量将在下一次回复后更新），不再沿用压缩前的数值。
- 新增统一文件预览接口 `/api/fs/preview` 与 `/api/fs/raw`：同一套实现处理项目内与项目外文件，`path` 可为绝对路径，或配合 `projectId` 相对项目根解析（允许 `../` 离开项目），可带 `:行[:列]` 后缀；预览返回文件元数据、预览类型 `kind`、1 MB 内的文本内容、可选语法高亮与 Markdown 渲染。原有 `/api/projects/:id/files`、`/files/raw`、`/api/local-file`、`/api/local-image` 地址与响应保持兼容，内部改为调用同一实现。原始文件下载改为流式传输并支持 `Range`（视频拖动、PDF 分段加载），不再整文件读入内存；HTML／SVG／XML 以原始内容打开时附加沙箱 CSP 与 `nosniff`，避免在 Yep 域名下执行文件中的脚本。
- 新增 DeepSeek Harness（`dsh`）只读接入：侧栏项目与「全部会话」列出 `~/.dsh`（或 `DSH_HOME`）中的 dsh 会话，支持查看完整对话、思考和工具调用（Bash／Read／Edit 等沿用现有渲染），显示标题、模型、上下文用量与未读状态；dsh Web 或 dsh CLI 正在运行时显示「运行中」，等待工具审批或提问回答时显示「等待输入」。会话页底部以「在 dsh 中打开」按钮代替输入框，直接打开内嵌 dsh 页面中的同一会话继续对话；Yep 不写入 dsh 文件、不启动或续接 dsh 会话，归档只隐藏不移动文件，子 agent 会话暂不关联。可用 `ENABLED_PROVIDERS` 中的 `dsh` 控制开关。
- 新增会话打开耗时诊断：`display/view` 返回分阶段 `Server-Timing`（attach、resolve、stamp、read、reduce、replay、wait、total）和缓存命中状态 `displayCache`（hit／miss／wait），只含耗时与固定标记，不含路径或会话内容；服务端冷读达到 500 ms 或失败时写入 `session_display_cold_read` 日志；客户端每次打开会话记录一行 `[SessionLoad]`（是否命中缓存、连接状态、首个新快照到达及其来源、HTTP 往返和服务端阶段），开启开发者模式远程日志后可在客户端日志中查看。

### Changed
- 新建会话模型默认选择改为使用 provider 返回的模型目录顺序；Codex 模型名称保留 provider 返回值，不再由前端或服务端重新格式化。
- 侧栏的页面入口（全部会话、搜索、报告、项目、终端、dsh、cURL 请求、设置）收进可折叠的「导航」分组，展开后按侧栏宽度排成多列（默认宽度两列，8 行压缩为 4 行）。手机等窄屏的侧栏抽屉默认收起，打开后第一屏直接显示最近会话；桌面默认展开。两种布局分别记住展开／收起状态。「新建会话」保持常驻，桌面侧栏收成图标栏时仍显示全部入口图标。
- 旁路聊天的记录改用与主会话相同的消息列表渲染：思考、读文件／搜索等工具调用（含结果）、进度说明和最终回答按主会话的样式与时间线显示，用户问题以主会话的消息气泡显示（附图为附件标签），运行中显示与主会话相同的思考指示和计时。修复 Pi 旁路每个工具步骤都留下一条只有「助手」标签的空回复的问题。「带回主输入框」改为每轮回答一个，只带回最终回答，不含中间进度说明；Codex 旁路保留 `commentary`／`final_answer` 阶段标记，只有进度说明而没有最终回答时不显示带回按钮。旁路快照新增按顺序的内容块（`blocks`，工具结果最多保留 8000 字符），旧服务端只返回文字时客户端仍按文字显示。桌面端旁路面板与主会话之间的分栏可拖动左边缘调整宽度（与文件详情面板共用同一套分栏逻辑：方向键微调、双击或 Home 恢复默认，宽度记在浏览器本地，主会话至少保留 360 px）；手机仍为全屏。文件详情面板双击重置后不再固定保存默认比例，效果不变。
- 已完成的回答默认收起中间过程（参考 dsh）：一轮回答结束后，思考、进度说明、工具调用和计划等中间步骤合并为一行「已完成，用时 1分 8秒 · N 个工具调用」，只直接显示最终回答，点击展开后才加载并按原样显示这些步骤；Codex、Pi、Cursor、MiniMax Code、Claude 等走统一展示路径的 provider 都适用。正在进行或等待审批／回答的一轮保持展开；Codex 的中途提问（「向你提问」）、错误、警告、上下文压缩与中断标记始终可见，中途提问前后的步骤分别收起。回答之后才出现的标记（如两轮之间手动压缩产生的「上下文已压缩」）仍排在回答之后，其耗时也不计入这一轮的用时。收起发生在服务端：会话快照与实时增量只携带这一行摘要，展开时经新接口 `GET /api/projects/:projectId/sessions/:sessionId/display/process/:processId` 读取，较早的历史页通过记录的分页游标重建，远程打开长会话时首屏数据显著变小（本机实测 Pi 长会话节点数 511→59、gzip 82K→37K）。中断或失败且没有最终回复的一轮显示「已中断／失败」，可展开查看原因。Codex 原生历史中的条目只带轮次开始时间，用时改用 app-server 记录的轮次完成时间。
- 续聊输入框的焦点边框与发送按钮改为跟随当前会话 provider 的主题色（Claude 橙、Codex 绿、Pi 青、Gemini 蓝等，与会话头部 provider 标识一致），不再统一显示 Yep 绿色，避免误以为在和其他 agent 对话；未知或已退役 provider 仍使用默认绿色。
- 新建会话中尚未上传的附件改为保存在浏览器本地（IndexedDB），刷新页面或离开再回来后与文字草稿一起恢复，恢复完成前暂不允许发送，避免只发出 `@[名称]` 标记；单个超过 25 MB 或合计超过 100 MB 的文件只保留到离开本页并会提示，7 天未使用的草稿文件自动清理，会话启动成功后立即删除。所有输入框（新建会话、续聊、编辑历史消息、旁聊）支持把文件拖入编辑区，附件插入到落点位置，拖动时编辑区显示虚线高亮；旁聊仍只接受图片。续聊的附件上传改用与旁聊共用的上传逻辑（`useComposerUploads`），行为不变。
- 旁路聊天（Codex、Pi）改用与主输入框相同的输入框组件，并支持附加图片：可在旁聊面板中选择、粘贴图片或从其他 Yep 输入框粘贴带图片的内容，图片上传到主会话的上传目录后随问题一起发送（Codex 以内联图片发送，桥接模式的 app-server 不必与 Yep 共享磁盘；Pi 由旁路子会话直接读取），旁聊记录中显示附图名称。仅接受图片（其他文件会提示后忽略，不留下 `@[名称]` 标记），每个问题最多 8 张、单张不超过 20 MB；服务端只接受 Yep 上传目录内的文件，图片校验失败时问题不会进入旁聊、草稿保留。旁聊输入同时获得复制含附件、语音输入（含 Ctrl+Space）和统一的回车规则（移动端回车换行，中文输入法组字时不发送）。旁聊仍是只读快照问答；主输入框里的 `/side` 仍只发送文字。
- 新建会话与续聊改用同一套输入框组件（`useComposer` + `ComposerEditor` + `ComposerToolbar`），两处行为一致：新建会话也支持 Ctrl+Space 开关语音输入，语音转写同样去掉首尾空格；新建会话中未在正文内引用的附件卡片改为显示在输入框正下方（与续聊一致），紧凑模式下的思考强度按钮移到复制按钮之后；附件、复制、思考、语音、命令按钮在两处按相同顺序排列。
- 复制带上全部附件：已发送的用户消息、输入框中的选区（Ctrl/⌘+C、剪切）以及输入框新增的「复制输入内容（含附件）」按钮，都按原顺序复制正文和所有附件（图片与普通文件），粘贴到任意 Yep 输入框（新建会话、续聊、编辑历史消息）时全部还原为附件。单个不超过 5 MB、合计不超过 20 MB 的附件直接写入剪贴板；更大的已上传文件只携带受管上传地址，粘贴时经当前连接重新读取（仅接受受管上传路由）。读不到的附件会提示文件名，粘贴后其 `@[名称]` 标记一并移除，不留下孤立标记。粘贴到其他应用时只有正文和图片（浏览器剪贴板无法携带任意文件）。剪贴板格式升级为 v2，仍能读取旧版复制的内容；已发送消息的复制改为与编辑历史消息相同的读取路径。
- Skills 与命令列表统一由服务端新接口 `GET /api/projects/:projectId/agent-commands?provider=&sessionId=` 提供，新建会话和空闲会话也能用：优先读运行中的 provider 进程，其次读该 provider 最近一次为该项目目录报告的列表，都没有时按各 provider 自己的规则扫描 skill 目录（`SKILL.md`）。Codex 不需要会话进程，直接用短时启动的 `codex app-server` 调 `skills/list`（与 Codex 自身一致，含插件 skills 与启用配置，按目录缓存 60 秒），`$` 菜单在新建会话与空闲会话中都可用，新建会话发送 `$skill` 时也会作为结构化 skill 输入提交；Pi 未运行过的目录按 Pi 的目录规则扫描并以 `/skill:名称` 列出；MiniMax Code、Cursor 新增 `/` 命令菜单，读取 ACP `available_commands_update`（含各自内置命令与 skills，按项目目录缓存在数据目录的 `agent-commands.json`），MiniMax Code 的 skill 标注为技能来源，Cursor 列表中与本机 skill 同名的条目同样标注；去掉经 Yep 无效的 MiniMax Code `/new` 与 Cursor `/copy-request-id`。输入 `/` 或 `$` 时会按需刷新列表（15 秒节流）。Claude 行为不变。
- 输入框命令统一由同一份命令目录生成，新建会话与续聊一致：新建会话也支持在输入框中键入 `/`、`$` 弹出补全（方向键／Tab／Enter／Esc），工具栏命令菜单显示命令说明与来源。Codex 的 `/` 菜单只保留 Yep 实际能执行的命令——`/compact`、`/model`、`/review`、`/goal`、`/side`、`/btw`；其余 Codex 终端界面专属命令（如 `/vim`、`/theme`、`/quit`）经 app-server 发送只会被当作普通文字，不再列出。新增 `/review`（调用 Codex 原生 `review/start`，单独发送审查未提交改动，后跟文字作为自定义审查要求）和 `/goal`（打开会话目标对话框，后跟文字预填目标描述），二者需要 Codex 会话正在运行。Claude 会话空闲时（未运行进程）也显示命令菜单，发送即恢复会话；Codex 空闲会话保留可恢复执行的 `/compact`；`/side`、`/btw` 仅在会话进程运行时显示；Pi 的 `/compact` 对可恢复的历史会话也显示，`/model` 仍需进程运行。新建会话不再显示需要现有会话才能执行的命令。
- Pi 会话的 `/` 补全改为动态读取 Pi 的命令：Pi 进程启动时通过 RPC `get_commands` 读取扩展命令、提示模板和技能（`/skill:xxx`），随会话初始化消息推送到已打开的页面，新建会话或进程重启后不必刷新页面就能看到；补全菜单和工具栏 `/` 菜单显示命令说明与来源（扩展／提示模板／技能，Yep 自己处理的 `/model`、`/compact` 标注为 Yep），Claude 会话的命令说明和 Codex 技能说明也一并显示。选中后原样发给 Pi，由 Pi 执行。Pi 进程尚未就绪时读取命令失败不再导致整个会话加载失败。Pi 最近一次报告的命令列表按工作目录记录在数据目录的 `pi-commands.json`，会话空闲、没有 Pi 进程时（如服务重启或部署后）输入 `/` 仍会显示该列表，发送命令即恢复会话并由 Pi 执行。Pi 自带的终端命令（`/tree`、`/fork`、`/settings` 等）在 RPC 中不存在，仍不显示。
- 侧边预览打不开相对路径时说明原因：回复中的相对路径（如 `src/app.ts`）按当前会话的项目解析，找不到时提示“按 某项目 解析，未找到，可能属于其他项目”，并提供“在其他项目中查找该文件”按钮；点击后才在其他本地项目里查找同一路径（新接口 `GET /api/fs/locate`），列出找到的项目，点选即在面板内打开。绝对路径或非“不存在”类错误不显示该按钮。
- 文件侧边预览新增类型：CSV／TSV 默认以表格显示（可切回源码）；Word（docx）、Excel（xlsx）、PowerPoint（pptx）在服务端提取文字后预览——文档显示标题、段落、列表与表格，表格按工作表分页签显示（每表最多 500 行 × 50 列），演示文稿逐页显示文字；不含格式、图片和图表，加密或损坏的文件会说明原因并提供下载。转换不引入新依赖。
- 更多路径可以直接点开预览：助手回复中纯文本出现的文件路径、只包含一个路径的行内代码（如 `` `src/app.ts:12` ``）都会变成链接（相对路径需包含目录且是已知文件类型，避免把 `src/utils`、`and/or` 之类误判为文件）；Glob／Grep 结果的每个文件、Grep 匹配行的 `文件:行号` 可点开并定位；`cat`、`sed -n '1,80p'`、`nl -ba … | sed -n …`、`head -n` 等只读单个文件的 shell 命令在展开后显示“读取文件”链接并定位到对应行，所有 provider 通用；包含变量展开或无法确定原文件行号的管道不会误生成链接。Pi、MiniMax Code、Cursor 的文件工具参数统一补齐 `file_path`，由同一个共享函数处理。
- 会话内的文件预览统一为一个侧边面板：消息正文里的文件／图片／视频链接、Read 工具结果（含 Pi 等把图片压成占位文本的读取）、View Image、Codex 命令输出图片、会话检查器文件列表都打开同一个查看器，统一走 `/api/fs/preview`，项目内外文件表现一致（项目外的源码也有语法高亮）。查看器按类型显示文本／Markdown、图片、视频、音频、PDF（侧栏内嵌，不再另开标签页），其他类型提供下载；带行号的链接和部分读取会标出并滚动到对应行（语法高亮模式下也生效）；Read 结果可在“当前文件”和“工具结果”（工具读取时的内容）间切换，文件已不存在时自动显示工具结果；Markdown 预览里的文件链接在面板内跳转。原先居中弹窗形式的图片预览改为同一侧栏。新增独立文件页 `/file?path=…`，项目外文件也能在新标签页打开。
- 文件类型识别统一到 `packages/shared/src/file-types.ts`（`classifyPreview`、`getFileMimeType`、`isTextFilePath`、`getMediaPreviewKind` 等），项目文件预览、本地文本／媒体预览、Markdown 中的路径链接、消息里的路径识别和客户端查看器不再各自维护扩展名列表。随之扩大的范围：项目外的本地文本预览（`/api/local-file`）从只支持 `.md/.txt/.json` 扩展为全部文本与源码类型（如 `.ts`、`.log`、`.csv`、`Dockerfile`）；消息中的 `pdf`、Office 文档（`docx/xlsx/pptx` 等）、音频、压缩包路径也会被识别为文件路径；本地媒体额外支持 `avif`、`ico`。
- Pi 会话的时间线区分思维链与阶段性输出：工具调用之间的中间叙述按“进度”样式显示（左侧色条、浅底、标签），末尾回复保持正文样式；思维链改为空心节点加灯泡图标，展开后以虚线缩进、斜体小字呈现，不再与输出堆在一起。

### Removed
- 移除本地图片／视频预览接口 `/api/local-image` 的目录白名单：会话正文或工具调用中出现的任意可读绝对路径（不再限于 `/tmp`、`~/Downloads`、uploads 与已知项目目录）都能在侧边预览中打开，与 `/api/local-file` 一致，只依赖 Yep 的登录认证。`ALLOWED_IMAGE_PATHS` 环境变量不再生效，部署脚本也不再写入或检查它；已有 LaunchAgent 中残留的该变量会被忽略。
- 移除 Kimi provider 及其全部逻辑：`kimi acp` 接入、`~/.kimi-code/sessions` 会话扫描与读取、该目录的常驻文件监听、Kimi 专属的消息快照校验与子 agent 目录重试、goal 内联卡片、`ReadMediaFile` 渲染器、计划审批「保持当前权限模式」选项、Kimi 权限模式文案，以及 `~/.kimi-code/sessions` 的本地图片白名单（`KIMI_SESSIONS_DIR`／`KIMI_CODE_HOME` 不再生效）。旧数据中的 `kimi` 会话不再出现在列表中，按已退役 provider 处理（相关接口返回 410）；Kimi 原始数据仍保留在 `~/.kimi-code`。MiniMax Code 原先与 Kimi 共用的思考等级选择器保持不变。
- 移除 ZCode provider 及其全部逻辑：app-server 接入、`~/.zcode` SQLite 会话读取与变更监视（每 15 秒轮询）、会话归档写回、ZCode TUI hook bridge（`/api/zcode-bridge` 与「全部会话」页的审批卡片）、新建会话页的 MCP 状态面板，以及 `test:zcode-app-server-smoke` 脚本。旧数据中的 `zcode` 会话不再出现在列表中，按已退役 provider 处理（相关接口返回 410）；Yep 从未修改的 ZCode 原始数据仍保留在 `~/.zcode`。曾安装 hook 插件的用户可删除 `~/.zcode/plugins/yep-bridge` 与 `~/.zcode/yep-bridge.json`。仅被 ZCode 使用的 SQLite 查询 worker 一并删除；Pi 与 Codex 共用的编辑分支推导迁至 `sessions/copied-prefix-branch.ts`，行为不变。

### Fixed
- 修复反向代理带有 `BASE_PATH`（如 `/yep`）时认证中间件拦截登录及状态接口的问题：对请求路径做 base path 前缀规范化剥离，避免启用密码认证后登录接口（`/api/auth/login`）自身被鉴权中间件拦截导致无法登录。
- 修复添加项目路径选择器的返回上一级在 Windows 路径下可能跨级跳转的问题，按当前目录逐级返回；修复添加按钮因引用不存在的主题变量而显示为透明的问题。
- 修复 Pi 会话 `/compact` 期间不显示「正在压缩上下文…」，只显示普通的「Cooking…」与「LLM 思考中」：Pi 的压缩状态行没有 id，展示层在恢复进程等触发的历史刷新后会丢掉它；现在每次压缩（手动与自动）的开始／结束状态共用一个稳定 id，刷新后仍保留，结束时原位撤销。输入框发起压缩时也像 Codex 一样立即显示压缩提示（等待当前回合结束的排队压缩仍在真正开始后才显示）。
- 修复会话已空闲时发送「排队」消息仍停留在队列、等待不存在的回合结束的问题：服务端接收时按实际状态立即启动下一条，后续消息仍按顺序逐轮发送，并保留停止后插入的优先级与连接关闭时的待发消息。
- 修复流式回答中途切回会话或重新连接后丢失开头、直到回答结束才恢复全文：运行进程独立保留当前文本及消息／回合标识，补发不再依赖页面订阅或短期回放缓存；同时修复 Codex 空起始消息挡住首批增量、多个订阅互相清理文本的问题。
- 修复中文加粗紧邻标点和后文时无法正确渲染的问题，并保留原始文字。
- 修复 macOS 上工作目录位于符号链接路径（如 `/tmp/...`）的 Codex 会话无法打开、无法归档：Codex 在 rollout 中记录原始 cwd（`/tmp/x`），在 state DB 中记录解析后的路径（`/private/tmp/x`），侧栏按后者分组列出，但打开和归档时按项目查找 rollout 只比对原始 cwd，于是返回“会话不存在”，归档报“Session file not found”。Codex 会话清单现在为每个 rollout 额外记录同一目录的解析路径（目录已被清理时按最近的现存上级目录解析），按项目查找时两种写法都能命中；项目分组与项目 ID 不变。
- 修复 Pi 历史会话的进程退出后 `/compact` 从补全与会话菜单消失：压缩现在按会话 ID 执行，必要时恢复原会话，保留原模型、权限、推理设置与附加摘要指引，不注入额外用户消息；已有任务仍等回合结束再压缩，恢复失败或运行槽位不足时返回明确错误。
- Pi 会话中 Claude 模型的思考档位改为按模型提供，并与网关实际行为一致：Opus 5／5.5、Opus 4.7／4.8、Sonnet 5／5.5、Fable 5 在新建会话和会话中切换模型时提供 `low`／`medium`／`high`／`xhigh`／`max` 五档，Opus 4.6、Sonnet 4.6 提供到 `max`；此前所有 Pi 模型一律只有前三档。走 OpenAI 兼容端点的 Claude 模型此前会把 `xhigh`／`max` 静默降为 `high`，现在原样发送。Opus 5.5 与 Fable 5 一样不接受关闭思考：此前在 Anthropic 端点上选择「关闭」会被网关以 400 拒绝，现在改为低强度自适应思考；在 OpenAI 兼容端点上选择「关闭」时仍然不发送思考参数。
- 修复 Pi 会话在编辑历史消息（原生 fork）后「文件」面板一直为空的问题：Pi fork 时会重新加载 Yep 扩展，而文件操作记录目录的环境变量在首次加载时已被清除，导致 fork 后的 `write`／`edit` 不再被记录；目录现与 provider 配置一样在进程内保留。fork 前已发生、未被记录的改动无法补回。
- 消息中的文件路径识别支持中文等非 ASCII 文件名和目录名（如 `docs/退款链路串讲.md`），全角标点（`：`、`，`、`。`、括号、引号等）也视为路径边界；中文直接粘连在相对路径前（如 `修改src/a.ts`）时不生成链接，避免指向错误文件。
- 修复 MiniMax Code 模型列表一直保留已删除模型、看不到新模型的问题：查询目录时跳过因旧模型退役而不返回模型选项的会话；本机配置变更立即使缓存失效，旧活跃会话不再覆盖目录；新建页选中 MiniMax Code 后会接收刷新后的模型列表。
- Pi 进程启动尚未就绪时查询命令列表（会话加载、输入框命令菜单）不再抛错并在 runtime 日志里打印完整堆栈，改为返回该目录最近一次记录的命令列表；进程就绪后照常返回实时列表。
- 修复 Codex 会话切换到轻量目录后，侧栏及项目会话列表不再显示累计 token 用量的问题。只为实际返回的会话补齐用量，复用按文件变化校验的摘要缓存，并保留压缩、回退后的统计口径。
- 修复外置 agent runtime（`YEP_RUNTIME_EXTERNAL=true`）下会话中途切换思考等级与上下文压缩请求返回 404：runtime 控制端口补上 `/processes/:id/reasoning-effort` 与 `/processes/:id/compact`。
- 修复 Pi 等 provider 读取图片后侧边预览只显示 `Read image file [image/png]`／`[Image]` 两行文本：这类图片字节在转录中被压成占位文本的 Read 结果，现在按文件路径打开图片——项目内文件走项目文件预览，其他路径（如 `/tmp`）走本地图片接口，摘要显示为“(image)”而不是“2 lines”。
- Yep 中的 Pi 会话改为直接使用本机 Pi 的原生配置：此前 Yep 以 `--no-extensions` 和隔离的 `PI_CODING_AGENT_DIR` 启动 Pi，`~/.pi/agent` 中安装的扩展包（如 `pi-mcp-adapter`）、`mcp.json` 中的 MCP（如飞书 `feishu-mcp`）、技能等都不会加载。现在 Yep 只额外挂载自己的扩展，其余与终端 `pi` 一致；Yep 的数据目录 `pi-agent` 变为覆盖层，以符号链接指向 `~/.pi/agent`，仅 `settings.json` 每次启动时复制一份，Yep 的模型／思考等级切换不会改写终端 `pi` 的默认设置。每次启动 Pi 进程都会重新同步，终止会话后继续发消息即可加载最新配置。设置 `YEP_PI_NATIVE_CONFIG=false` 可恢复原隔离模式（原有隔离文件保存在 `pi-agent/.yep-isolated-backup/` 并在回退时还原）。
- 会话消息里的链接（Markdown 链接、本地文件链接、外链）现在可以拖动选中文字并复制：链接不再被当作可拖拽对象，选中文本后松开鼠标也不会触发跳转或打开文件预览；普通单击仍照常打开。
- 修复本地部署在切服检查前替换 LaunchAgent bundle、连续部署删除仍被 external runtime／bridge 占用的旧目录：仅构建不再发布运行目录，web 切服先验证 workers 并在停止旧 shell 后发布；旧目录仅在确认无进程占用后清理，无法确认时保留。workers 探测失败最多尝试 10 次，并拒绝把无效状态 JSON 当作空闲。
- 加快 Cursor 会话的冷打开（及服务重启后多个页面同时重连）：runtime 事件日志按会话建立增量索引，查找会话对应的进程不再每次读取并解析全部日志（本机 266 MB 日志上从约 0.8 s 降至约 1.5 ms，多个会话同时打开不再各扫一遍）；未变化的文件直接复用，追加只读新增部分，轮转与清理自动跟进；索引在 runtime 启动后于后台预热，冷建约 0.24 s。
- 减少 Codex 等会话活跃时打开会话的等待：任意 provider 文件变化都会让项目快照失效，打开会话时不再同步等待一次完整的项目扫描（约 0.3 s，服务重启后可达数秒），已知项目直接使用上一份快照并在后台刷新，找不到会话时再用最新快照重试；同一次冷读中只查询一次运行状态（此前 external runtime 下会经 HTTP 重复查询 4–5 次）。
- 减少服务重启后重新打开会话的等待：服务端把最近一次项目列表保存到 `indexes/project-snapshot.json`（24 小时内有效），重启后首次扫描完成前，打开会话可直接定位已知项目，不再等待数秒的首次全量扫描；首次扫描完成后即改用新结果，项目列表等需要最新数据的请求不使用该缓存。
- 切回已看过的会话不再重新读取历史：已结束且没有实时订阅的会话视图在无人查看 30 秒后转入有界休眠缓存（最多 32 个、约 64 MiB），再次打开时若会话文件与运行状态未变且没有进程在运行，直接复用原视图（同一视图版本，客户端缓存可继续接续增量）；任何变化都按原流程重新读取。`Server-Timing` 的 `displayCache` 新增 `revived`。
- 修复订阅一个已不存在的会话时整条 WebSocket 反复断开重连（约每 2 秒一次，连带中断同一连接上的其他实时订阅）：服务端对订阅失败返回实际状态（如会话不存在返回 404，而不是一律 500）；客户端单个订阅失败时只按退避重试该订阅（1 s 起、最长 30 s，4xx 不再重试），不再重连整个连接。
- 打开会话时不再重复传输完整视图：WebSocket 已连接时先等待订阅返回的视图（最多 1.5 s，超时或连接断开时仍走 HTTP），不再并行发起一次相同的 HTTP 读取；订阅携带客户端已持有的视图版本，与服务端一致时只回一个很小的 `display-current` 确认（与休眠复用配合，切回已看过的会话几乎不传输数据）。
- 修复右侧文件预览面板打开较长的 Markdown 文件时，标题下方的文件路径行被压扁、只露出文字下半截：路径行（以及加载中／错误提示）不再随正文收缩。
- 放宽页面切回前台时的心跳超时（2 s → 5 s），减少远程隧道或手机唤醒时把仍正常的连接误判为断开并重连。
- 修复未匹配的 `/api/*` 路径返回页面 HTML（200）：现在返回 JSON 404（`API_NOT_FOUND`），客户端不再在生产环境反复请求不存在的 `/api/dev/status`；开发环境的 2 秒状态轮询在页面隐藏时暂停。
- 直接打开会话页面（PWA 重新打开、通知点击、刷新）时，入口脚本立即并行请求会话视图与元信息并开始加载会话页面代码，不再等待路由和页面代码加载完成后才发起请求；预取结果只使用一次，10 秒内有效，失败时按原流程重新请求。
- 修复 Cursor 在任务进行中追加消息后，当前任务的思考和工具调用闪现在新提问下方又被挪回上方，新提问下只剩「思考中」直到上一轮结束：Cursor 只在当前回合结束后才读取下一条输入，这类消息现在进入服务端排队并在队列中展示，当前回合结束后再作为新提问发出，当前任务的过程继续在原提问下实时展示。
- 新增 Codex 模型专用代理启动入口：仅将 OpenAI Responses 推理、压缩和摘要请求送往远端代理，MCP、命令工具和同源非推理接口使用本机网络；保留内置 provider、登录方式和流式/WebSocket 传输，避免通用代理环境导致内网飞书 MCP 初始化超时。
- 修复经模型专用代理启动的 Codex 会话在任务已完成后仍一直显示运行中：代理启动器的转发模块首次处理请求时会触发 Node 初始化 `process.stdout`，把与 Codex 共享的协议 stdout 改为非阻塞；Codex 写出较大的事件（如飞书文档等大体积 MCP 结果）时遇到 `EAGAIN`，写线程随即退出，之后的事件和 `turn/completed` 都不再送达。启动器现在不会在协议 stdin/stdout 上打开句柄。

## [2026.10.0] - 2026-10-21

### Added
- 新增 MiniMax Code provider（`mcode`）：通过本机 `mcode acp` 新建、续接和接管会话，列出 MiniMax Code CLI 与桌面 App 共享的 `~/.minimax` 会话（App 会话可直接继续）；支持实时文本与工具调用、Ask／Plan／Auto／完全访问权限模式、模型与推理强度选择、工具审批、多步骤问卷（`ask_user`）、中断与 steer。历史从 `messages.jsonl` 只读加载并复用 Pi 渲染，归档只隐藏不移动 MiniMax 文件；编辑／回退与会话分支暂不支持。
- cURL 请求支持实时接收和展示流式响应：发送 JSON 时可切换 `stream: true`，SSE 支持 AI 文本、推理、工具参数和用量预览，并保留原始事件；取消、超时或连接中断保留已收到的内容，切换页面后可继续查看同一次请求。
- 侧栏新增 cURL 请求页：支持粘贴命令、表单编辑 URL／Bearer API Key／请求头和请求体、服务端执行与取消，查看状态码、耗时及响应内容；服务端保存最近 100 条请求，可编辑、另存、搜索、删除和复用，支持 `--noproxy`、代理、重定向及中英文界面。
- 设置页的「CLI 更新」支持 dsh：只跟随 npm 官方 latest 渠道（可能包含 RC），正确比较候选版本且不降级，更新当前实际使用的安装目录；提供单独的停止／启动 dsh Web 操作，停止前确认任务中断影响，运行期间拒绝覆盖安装，更新与启动互斥，更新完成后由用户启动新版。
- 侧栏新增 dsh 入口：按需启动并复用本机 dsh Web，在 Yep 内打开原生页面；HTTP、流式响应和 WebSocket 共用 Yep 的访问地址与认证，支持反向代理路径前缀。侧栏入口简写为 `dsh`，移除内嵌页面上方的标题和「在新标签页打开／重新连接」工具栏；桌面端内容直接从顶部开始，移动端保留侧栏按钮。
- Cursor 会话输入框旁显示原生上下文 token 用量与窗口上限，点击可查看系统提示词、工具、规则、技能、MCP、子智能体和对话等分类；读取 CLI 最新持久化快照，随 SQLite WAL 更新，并保留 CLI 实际窗口，不推算或混用账号额度。
- 开发设置支持选择会话运行服务（runtime），可随服务端重新部署或单独重启；默认保留会话，勾选后明确提示活跃任务会中断。生产环境从 worker 状态独立获取运行形态，避免开发接口不可用或会话活动更新导致选项消失。
- 新增 Cursor provider：通过本机 `agent acp` 创建和续接会话，直播文本、思考、工具调用和审批，并在 `~/.cursor/acp-sessions` 里重新打开已经落盘的会话。IDE 侧栏聊天和 Cloud Agents 不在这次范围内。
- 补齐 Cursor 新建页的账号、套餐、账期用量及按量消费展示，支持刷新、登录指引和控制台入口；用量读取复用 CLI 登录凭据，查询失败保留带时间的旧数据。
- 修复 Cursor CLI 用户详情查询超时被误判为未登录：仅使用与当前有效登录令牌严格匹配的本地账号缓存回退，无法确认身份时显示查询失败提示。
- 修复 Cursor 回复结束后未回到空闲、正文流式更新延迟和历史工具调用丢失，历史缓存跟踪 SQLite WAL；接通提问与计划审批交互，并在外置 runtime 尚不支持 Cursor 时提示更新、阻止无效启动。
- Codex（含 bridge 外部会话）与 Pi 新增独立旁路聊天：默认读取主任务上下文快照，支持连续追问、单独停止、收起恢复和带回主输入框；旁路事件、权限、草稿与主消息链路隔离，兼容 embedded/external runtime，并限制并发、历史大小和存活时间。
- 本地文件预览支持 `.json` 文件，点击项目目录外的 JSON 链接可在侧栏查看原始内容与行号。
- 设置中的 CLI 更新支持本机 Codex／Pi 检查新版、后台更新、状态恢复和失败重试；识别 npm 全局安装位置及 Codex Homebrew cask，更新后复查原路径版本，保留已有会话和 bridge 进程，拒绝 Yep 中同一 harness 有活动任务时更新。

### Changed
- 文件预览工具栏在「复制标题」旁新增「复制完整路径」，复制本机绝对路径；没有绝对路径时复制当前预览路径。复制标题仍只复制文件名。
- cURL 请求模板与执行历史分开管理：手动保存／更新模板，发送仅新增历史；模板可载入修改后重复发送，发送与历史清理不覆盖或淘汰模板。兼容拆分旧混合记录，历史保留最近 100 条，模板独立保留。
- cURL 请求页统一展示命令与参数详情，粘贴和编辑双向同步，重新进入页面保留详情，连接选项默认展开；请求区顶部提供「复制完整 cURL」，包含完整凭据、请求体、代理及超时配置，并保留流式输出和 URL 字面值语义。
- 手机端底部手势条改为浮在页面上：页面背景和滚动内容一直铺到屏幕底，不再留出一块颜色不同的空带；输入栏、底栏和弹层只在手势条上方留一小段空隙，其余高度还给内容。键盘弹起时页面仍停在键盘上方。
- cURL 请求的超时可由用户设置：1–3600 秒，或选择不限制。未指定时仍为 120 秒；命令中的 `--max-time 0` 表示不限制。
- cURL 表单将 `--noproxy` 移至 URL 下方常驻展示，支持从当前 URL 填入域名、修改后保存及恢复服务器默认配置；清空输入保留显式空值，避免误删参数后重新继承服务器的代理绕过规则。
- 加快重新部署：查找 LaunchAgent Node 时只检查 NVM 各版本的 bin/node，避免递归扫描全局依赖；仅构建阶段不再重复刷新 bridge/runtime 配置。前端和服务端在 shared 完成后并行构建，前端类型检查复用增量缓存，构建日志记录各步骤耗时。
- 工具合集折叠标题在成功／失败数量旁显示累计耗时，无需展开或加载详情；并行调用分别计入，部分工具缺少时间时标注已知耗时。接通 Codex 原生命令、MCP 和动态工具的历史 durationMs，历史重读后仍可恢复已记录的工具耗时。
- 工具调用步骤在完成后保留调用至结果的耗时，普通工具行同步显示运行中计时与完成耗时；沿用现有合集和中间结果布局，错误结果也保留耗时，缺失时间或无法确定起止的历史记录不推算。
- 调整深色与极暗主题：压暗主画布、区分侧栏和内容区、提亮正文，统一输入框与用户气泡的表面颜色并减轻边框；自动深色共用同一套配色，启动画面、PWA 默认背景、手机壳背景和主题预览同步更新，修复旧背景变量未定义与启动默认主题不一致。
- 精简设置：移除旧模型设置页，统一使用新建会话按 provider 保存默认配置，并保留旧模型偏好的兼容读取；移除空置的全局指令注入和设备桥接子系统（含串流、设备端 APK、专用协议与 CI），保留手机访问、通知、浏览器设备管理、终端及输入偏好。旧设置链接返回设置首页，持久化设置迁移清理已退役字段。
- 修复 Cursor 会话上下文压缩后历史顺序错乱：压缩前的提问、工具调用和中间说明排到最终回复之后，看起来像停在半路。现在先展示压缩前的历史，再显示「上下文已压缩」分隔，最后是压缩后的继续工作和最终回复；压缩时重复带上的提问不再重复显示，摘要也不再算作用户提问。
- 修复 Cursor 新建和续接会话时，上下文窗口、推理力度和 Fast 只写进 `--model`、实际仍落到默认档（例如 Grok 4.7 的 256K High Fast）的问题。启动时声明 parameterized model picker，会话建立后用 `session/set_config_option` 写入并核对每一项；CLI 未保持所选值时会话启动失败，不再静默使用默认窗口。
- Cursor 选好项目和模型后预先完成认证并创建会话，发送时直接提问；表单关掉且还没发送时，只删除没有 `store.db` 的预备目录。续接复用已经认证的空闲进程。模型目录在后台刷新，不再挡住整个 provider 列表；只有选中 Cursor 且目录为空时，模型选择器才等待加载。
- Cursor 会话写入 `~/.cursor/acp-sessions` 后，侧栏会更新标题和消息数。回合结束后保留本轮思考正文，日志还在时重新打开可以恢复；落盘签名无法解密，过期后不再补写思考内容。
- Cursor 的待办、子任务和生图通知显示为现有工具卡片。子任务没有子会话记录，因此不能点进子会话。
- Cursor 模型选择改用原生参数化目录，基础模型、Fast、思考开关/强度和上下文窗口独立配置；“设为默认”完整保存并恢复这些选项及权限，保留其他 provider 的默认设置和旧模型 ID。
- Cursor 的 Auto 模式增加说明：自动选择模型时不提供手动参数，选择具体模型后显示它支持的 Fast、思考和上下文选项，避免误以为部署未生效。
- Cursor 新建会话页沿用 Codex 的账号摘要、默认折叠的用量区和紧凑操作按钮；统一字号、边框、间距及用量条，保留紫色标识与可见的异常提示。
- 修复部署任务在 runner PID 尚未写入时被误报失败、结束结果不能纠正旧状态的问题，并修正失败状态徽标被通用成功样式覆盖的颜色。
- Codex 默认 legacy + lifecycle 下，不落盘的流式 delta 只提取 threadId 做子线程过滤，不再深拷贝 payload；`full`、shadow、primary，以及仍会写入 journal 的事件保持原路径。重复打开未变化的 Codex rollout 复用按 revision 缓存的 summary；文件变化、rollback 和扫描过程中被改写仍会重扫或失败。
- 展示快照缓存按结构估算字节做淘汰，仍保存调用方传入的快照，上限仍是 5 条和 32 MiB。会话页把转录和输入框拆开，流式 token 不再重渲染输入框；回合计时仍随流更新，已读标记合并到大约 1 秒一次。
- Pi 新建会话按网关和 Key 数量提前显示骨架，刷新失败保留已有 Key；搜索页后续查询保留结果并原位提示进度，搜索及会话筛选入口固定显示；报告页、归档统计和常用设置页补齐对应结构的加载占位，减少异步加载时的布局跳动。
- 新建会话页提前渲染账号区域骨架，项目、设置和账号加载阶段沿用同一表单结构；按当前服务器记住账号数量，复用账号快照并合并选择器与用量面板的读取请求，后台刷新失败时保留已有内容，减少移动端输入框的位置跳动。
- 新建会话页的 Codex 用量与账号管理默认收起为一行，点击后展开详细用量、重置额度及登录操作；保留上方账号选择与用量摘要，减少移动端加载后输入框被挤出首屏的问题，并同步中英文提示。
- 最近会话侧边栏按 session 增量更新状态、标题、未读和置顶／归档；缺失信息定向补取摘要并合并密集事件，避免会话类型筛选触发全量重拉及无关卡片重渲染，保留手动刷新和断线恢复校准。
- 附件文本卡片前的图片图标改为不撑高文字行的小缩略图，新建、续聊和已发送消息统一显示；保留文件名与原有操作，缩略图懒加载，读取或解码失败时回退到图标。
- 输入框附件统一为与正文基线对齐的高亮文本卡片，显示图标、文件名、上传进度和删除入口，点击再加载原图；新建会话与续聊共用附件粘贴、选区替换、顺序、删除和撤销规则，新建／续聊／快速入口共用 Enter 与中文输入法策略。
- Codex 子会话详情提供默认折叠的「继承的上下文」，展开时按需加载子线程创建时保存的父会话内容；与子任务自身对话、状态和最近结果分开展示。
- 输入框中的图片附件改为紧凑预览卡片：放大缩略图、底部显示文件名、右上角保留删除入口，多图自动换行；新建会话、续聊与旧草稿统一样式，保留图文顺序和点击查看原图。
- 重做 Codex 子智能体入口：在父会话内按父子关系打开详情，移动端可返回父会话，桌面并排查看对话与最近结果；卡片区分活动事件与实际状态，修复误跳普通会话导致的 Session not found，并补齐新版子智能体的持久化关联。
- 移动端与 Web 输入框改用单层原生编辑和不可拆分的附件卡片，图片支持缩略图预览及常驻删除按钮，长文件名不再铺满文本选区；保留图文顺序，并避免中文输入法组字时误触发送或附件删除。
- 输入框插入图片／附件标签时，前后与正文统一保留至少两个空格，避免标签紧贴前面的文字；保留已有换行、制表符和更宽间隔。
- Codex 子智能体活动展示具体名称、中文／英文事件说明和子会话入口，便于查看任务、协作消息与结果；修复已完成子智能体仍显示「进行中」，发送消息不再被误判为重新运行。
- Codex 用量卡片的重置额度统一为单行展示，多份额度可下拉选择，默认选中最早到期且未过期的一份；左右账号卡片等高、底部登录操作对齐，保留重置前的账号与到期时间确认。
- Codex 当前用量按容器宽度自适应排列，宽屏一行展示两个账号，窄屏及单账号保留单列；账号内用量条铺满可用宽度，长邮箱与操作按钮自动换行，减少多账号占用的纵向空间。
- Pi 的网关模型目录改为「返回旧缓存 + 后台异步刷新」：此前列表接口（`/api/providers`、`/api/providers/:name`）都以 `waitForRefresh: false` 调用，命中缓存时直接返回且不触发刷新，导致进程启动后抓到的第一份目录被长期钉死——网关新增的模型（如 `claude-opus-5-5`）要等重启或手动 `?fresh=1` 才出现。现在缓存过期后仍立即返回旧目录（不阻塞请求），同时在后台重新拉取全部 channel，下一次请求即可见；并发刷新共享同一次请求，刷新失败回退到上一次成功的目录并记 warn。
- Codex／Pi 新执行的会话文件记录改为工具驱动，移除执行前后及每 15 秒的工作目录快照：Codex 保存原生成功 FileChange，并从 rollout 的 item_completed 恢复 code-mode 子工具；Pi 在原生 edit／write 的读写接口保存实际操作版本。文件列表展示当前分支内已确认操作的累计增删行数，支持只有 patch 的记录、内容按需读取及旧快照只读兼容；失败、未知和二进制统计不伪造零值。
- 旧版会话快照索引显示最近一次保存执行的 `+新增 / -删除` 行数，统计使用持久化快照并复用索引缓存；覆盖不全提示说明总量、单文件大小等具体原因，区分工作区覆盖不足与单个文件差异的完整性。
- 收敛会话检查器的按需工作：仅在可见 Git 标签轮询仓库状态，隔离关闭、切项目后的迟到响应；隐藏检查器或浏览器页面时停止详情翻页和派生计算，重新打开后按展示版本刷新。
- 文件索引与会话快照选择合并同版本并发扫描，隔离项目、会话和分支；旧扫描不会覆盖新缓存，失败可重试，关闭面板后的迟到响应不再更新界面。
- 展示快照缓存按条目记录大小，更新时不再序列化其他缓存会话，保留原有 5 条／32 MiB 估算上限和淘汰顺序，并提供可复现的合成成本基准。
- 消息渲染通过会话层注入嵌套 renderer，解除运行时依赖环；纯摘要聚合与工具元信息不再依赖 JSX 注册表，并增加架构回归门禁。
- 归档阻塞优先级和公开产物文件名校验收敛为前后端共享规则，保持既有边界行为。
- 附件改为插入到输入框光标位置的内联 chip，而不是固定挂在输入框下方：在会话输入框和新建会话页选择 / 粘贴文件时，会在光标处写入 `@[文件名]` 标记（输入框内以高对比 chip 呈现，点击可直接预览图片），发送后用户气泡里也按同一位置内联渲染成可点击的附件 chip，从而保留“图片和文字的先后顺序”这一上下文信息。标记与服务端 prompt 清单（`User uploaded files:`）使用同一套文件名规范化规则，服务端行为不变；删除标记文本即移除对应附件，未被标记引用的附件（历史草稿、飞书等渠道消息）仍按原样显示在气泡下方，排队中的消息同样内联展示。会话列表和页面标题不再把 `@[文件名]` 当正文显示（只有图片、没有文字时回退到文件名）；从 Yep 复制消息再粘贴回输入框时复用文本里已有的标记，不再重复插入第二个。输入框里的标记按整体处理：Backspace / Delete 一次删掉整个 chip 并同步移除附件，插入后光标用 rAF 恢复（不再被受控 value 冲到末尾），镜像高亮层只改绘制、不改字形度量（此前 chip 加粗导致光标与文字逐渐错位），并跟随 IME 组合实时同步，拼音输入过程中不再闪烁。会话草稿里的附件元数据也随草稿文本一起持久化（`draft-attachments-<sessionId>`），切走会话再切回来时 chip 与附件都还在，不会退化成纯文本标记。
- 新建会话页的 `网关 API Key` 选择器改为始终列出全部 gateway channel 的 Key（按网关分组），不再因为「还没选模型」而只显示默认网关的 Key——此前给非默认网关新增的 Key 在未选模型时会直接从列表消失。Key 与模型的关系也改为以 Key 为主导：选中某个 Key 后，下方模型下拉自动收敛到该 Key 所属网关且探测可达的模型，当前模型不匹配时自动切到第一个可用模型；Key 不再因为「覆盖不到当前模型」而置灰（只有探测不通的 Key 仍不可选），避免模型与 Key 互相锁死。UI 同步收拾：分组标题标注「当前模型」所属网关，卡片内右侧悬浮删除按钮（不再溢出到卡片外），新增/刷新按钮移到标题行，添加表单在多网关时可显式选择归属网关，状态与告警文案分行展示。
- 收紧新建会话页 Codex 用量卡片的留白：账号块、用量窗口、进度条、额外限额等区块的间距和内边距整体下调一档，多账号时卡片高度明显降低，信息密度更高，不影响布局结构与移动端单列回退。

### Fixed
- 修复 Cursor 会话发送新消息后，用户消息要等很久才出现：会话显示层在新进程（空闲后续接或设置变化重启）启动后才重新订阅，此前缓冲的提问被当成已看过的回放丢弃，只能等 Cursor 晚些把提问写进原生历史。现在对新进程的缓冲事件按实时消息处理并立即与原生历史对账；同一进程重连仍按已看过处理。另外 Cursor 的推理档位写在模型参数里，不再因客户端回传的 thinking／effort 与进程记录不同而每次发消息都重启进程。
- 修复 Cursor 工具集合全部显示“耗时未知”：按同一轮次与工具 ID，从实时状态及保留的 runtime 日志恢复每次调用的起止时间，原生历史刷新后继续保留计时；重复事件不延长耗时，缺少起止记录的调用仍明确显示未知或部分耗时。
- 修复 Cursor 思考与工具集合的时间线关系：思考保持独立展示，仅合并两段思考或正文之间的连续工具调用；历史恢复按具体工具拆分集合，并跟随完整流式正文定位思考。重新打开、强制刷新和跨进程续聊时，从保留的会话日志恢复各轮思考，避免错位、堆积或丢失。
- 修复 Android 壳在原生层避让底部导航栏／键盘后仍向 WebView 下传原始遮挡尺寸的问题：下传尺寸改为相对缩小后的内容区域，避免新版 WebView 重复扣减底部空间；保留顶部、侧边安全区和键盘收起时的更新通知。此修复需要更新 APK。
- 修复会话索引全量校验命中缓存时丢失失败、中断及 fork 来源字段；流式用户消息确认统一使用时间戳和消息身份保护，并清理乐观消息的提交记录，避免历史回放误消除待发送消息；Codex OSS 失败或异常退出保留失败状态，不再被回合结束消息覆盖为成功。
- 修复 Yep 内嵌 dsh 点击「添加工作区」无反应：启动时固定使用网页目录选择器，避免 macOS loopback 环境误选服务器原生目录对话框；同时加载目录浏览后端和网页交互组件。
- 修复项目目录内生成的图片／视频预览返回 `403 Path not in allowed directories`：本地媒体接口动态允许已知本地项目，保留目录边界与符号链接校验；预览失败时长路径和错误详情在移动端自动换行。
- 修复外置 runtime 下 Cursor 新建会话仍然冷启动、容易撞上 30 秒初始化超时：新建页的预备和登录预热原来发生在 web/API 进程，真正的 `startSession` 在 runtime 进程，两边的进程池互不可见。现在 `prepare`、`discard`、`warm` 都转到 runtime 里执行；没有预备好的会话时，新建会领用该模型已经登录的空闲 `agent acp`，只补一次 `session/new`。旧 runtime 会提示需要更新（Cursor 集成版本 3）。
- 修复 Cursor 选了带参数的模型（如 Grok 4.7 500K High 非 Fast）后新建会话发送失败、报 `Provider initialization timed out after 30000ms`：之前每次启动固定写 7 次 `session/set_config_option`（每次约 2–3 秒），加上认证和建会话超过 30 秒初始化上限。现在只写和当前值不一致的选项，全部对上就停，并直接用 `session/new`／`session/load` 返回的配置跳过多余的模型写入；本机实测启动从约 28 秒降到约 6 秒。
- 修复会话结束后 provider 常驻进程（Codex app-server、Claude、Pi、Kimi、ZCode、Cursor 等）只增不减、要等 runtime 重启才释放的问题：会话闲置超过 60 分钟后自动释放对应进程，之后再发消息会冷启动续接。运行中、等待审批或暂停的会话不受影响。可以用 `RESIDENT_IDLE_TTL`（秒）调整时长，设为 `0` 恢复为永久保留。
- 修复 Cursor 会话开头用户原文要等原生记录写入后才出现：在 `<user_query>` 可读之前保留已注入的用户消息，并放在该回合的工具和回复之前；原生记录对齐后去掉重复气泡。
- 修复 Cursor 思维链在回合结束后落到正文下面：原生历史只保留加密签名时，按 runtime 日志把每条思考放回它后面的回复或工具调用之前。

### Added
- 恢复会话索引中的项目仓库浏览与会话内文件工作台：目录按需展开，文件点击会复用“对话 + 多文件标签页”而不覆盖会话页；文件预览支持源码、PDF、DOCX、Excel、CSV/TSV 等，并保留独立新标签页入口。
- 当前回复轮次的计时旁新增“LLM 思考中 / 工具执行中”状态，支持折叠工具组和并行工具调用，轮次结束后自动隐藏；同步提供中英文文案。
- 会话菜单新增“复制项目目录”，可直接复制该会话所属项目的完整路径，并提供中英文成功与失败提示。
- Codex 用量卡片展示每份重置额度的到期时间，并支持选择额度、确认账号后兑换重置；保留请求幂等键以防重试重复消耗，兑换后刷新用量，明确区分期限未知和长期有效。
- Codex／Pi 文件面板接入服务端快照记录：按当前分支筛选真实落盘变更，默认预览会话保存版本，可切换执行版本、查看对应 diff 或显式打开当前工作区文件；删除文件仍可查看保存的旧内容，Markdown 支持预览，二进制明确提示暂不支持预览。列表不再依赖客户端路径猜测，新记录到达后自动刷新；Pi 同步绑定原生用户 entry ID，避免分支筛选时丢失关联。
- 文件快照接入本机 Codex（含 bridge）与 Yep 管理的 Pi 执行生命周期：请求放行前持久化基线，结束后保存文件变化与执行身份，失败／中断同样收尾；重复请求不重置基线，bridge 与 provider 不重复采集，中途接入和断线明确标为覆盖不完整；bridge 继承线程级远端环境配置，避免后续 turn 省略环境字段时误采本机文件。采集失败记录诊断而不打断 agent；不回填历史，也不改 ZCode／Kimi。
- 新增供 Codex／Pi 后续接入的服务端文件快照基础层：有界采集 Git dirty/untracked 文件及普通目录，按内容哈希保存文件版本，并持久化带 session／分支／轮次身份的前后差异；显式记录忽略、超限及读取不完整，避免误报删除。不回填历史数据。
- 会话右侧栏「文件」面板新增改动量与 diff 查看，全部由会话自身的编辑记录推导，不依赖 git：服务端解析每次编辑工具调用的实际载荷——Claude 的 `old_string/new_string`、MultiEdit / Pi 的 `edits[]`、Codex `apply_patch` 的 `changes[].diff`、`Write` 的整文件内容，以及 tool_result 里回传的 `originalFile`——按文件累加出 `+N/-M` 和编辑次数，失败的工具调用不计入。点击有改动的文件打开 diff 面板：会话起始内容优先取 tool_result 的 `originalFile`，否则从当前工作区内容倒推（逆向替换、按内容而非行号反向套用 patch hunk、最早的 `Write` 视为新建文件），倒推不完整时标注「基线不完整」而不是伪造结果。新增 `POST /api/projects/:projectId/sessions/:sessionId/files/diff`（只接受项目相对路径，拒绝绝对路径和 `..`；该文件没有编辑记录时返回 404）。因为完全基于 session transcript，会话开始前就存在的未提交改动、以及会话期间的 commit，都不会污染这份 diff。
- 会话右侧栏「文件」面板改为服务端派生并可直接打开文件：新增 `GET /api/projects/:projectId/sessions/:sessionId/files`，由服务端扫描整个 session（不再只统计客户端当前已分页加载的那段 transcript）产出文件索引，因此长会话里早期轮次改过的文件不会再从列表中消失。索引来源是结构化的工具入参（`file_path`、`changes[].path` 等），并额外从 shell 命令中恢复 `sed -i`、重定向、`tee`、`mv/cp/rm` 这类没有任何工具字段暴露的写操作（标注为「可能改动（shell）」的低置信行）；绝对路径会相对化到项目根，项目外的文件单独标注。面板 UI 同步重做：按 修改 / 读取 / 搜索 分组（组标题带计数、每组超过 25 条可展开全部），行点击直接打开文件查看器而不是只滚回消息，悬停时出现独立的「跳到消息」按钮，服务端扫描被截断时给出提示。服务端结果按 session 文件 mtime/size 缓存，接口不可用时自动回退到原有的客户端派生逻辑。
- 新增一次性热叠加命令 `pnpm hot-apply`：把当前工作树按“最小中断层级”叠加到正在运行的部署上，解决“8022 挂着不能打断的会话、但想立刻用上一波改动”的场景。档位由变更文件自动推导而非参数决定——`client` 档（`packages/client/src` 等）重建浏览器包并原子替换运行目录的 `client-dist`，不重启任何进程，已打开的页面靠 `useBuildRefresh()` 比对 `build-info.json` 的 `buildId` 自动刷新；`shell` 档（`packages/server/src` 非 runtime 部分）委托 `redeploy-server.sh` 重启 web/API；`runtime` 档（`supervisor/`、`runtime/`、`sdk/providers/`、`packages/shared/`、`packages/server/resources/`）会打断活跃 turn，必须显式 `--allow-runtime`，否则以退出码 2 拒绝。叠加只改运行目录产物、不改部署形态，下一次正常 deploy 自动回归，也可 `--revert` 提前撤销；状态与备份存放在 `<dataDir>/hot-apply/`。配套 `--check`、`--status` 和 `docs/project/hot-apply-and-external-runtime.md`。
- 支持把 agent runtime 拆成独立进程部署（`YEP_RUNTIME_MODE=external`），使 8022 web/API 重启不再中断活跃会话。新增 CLI 入口 `yepanywhere --runtime-only [--runtime-port N]`（默认 `PORT + 3`，仅监听回环并用共享 bearer token 鉴权），新增 `com.yueyuan.yepanywhere.runtime` LaunchAgent，`scripts/deploy.sh --external-runtime` 一次性完成切换，`scripts/redeploy-server.sh --restart-runtime` 才会重启它。切换后普通 server 部署默认保留 runtime 与其持有的 provider 子进程，`/api/status/workers` 的 `runtimeMode` 变为 `external`；provider 相关环境变量由 `install-launchagents.sh` 的 `build_provider_env_args()` 统一写入 runtime 与 server 两个 plist。此前 external runtime 只在 `pnpm dev:8022` 可用。外置形态是 opt-in：命令行 flag、交互式向导的 `Agent runtime placement` 问题，或 `.env.deploy.local` 里的 `YEP_RUNTIME_EXTERNAL=true` 三选一，普通部署不会擅自改变部署形态。
- 新建会话页可以选择本次 Pi 会话使用哪个网关 API Key：`网关 API Key` 选择器按当前所选模型所属的 gateway channel 列出全部可用 Key（服务端环境变量里的默认 Key + 用户自行添加的 Key），展示脱敏预览、可访问模型数和余额；网关只回无限哨兵值（`hard_limit_usd = 1e8`）时明确显示「网关未提供额度信息」而不伪造余额。Key 打不通或覆盖不到当前模型时置灰不可选，避免第一轮才失败。选择随新建会话默认值保存，会话启动时只对该 channel 覆盖 `YEP_PI_LLM_API_KEYS` 中的凭据，续聊、重启、fork 跟随创建时记录的 Key（`llmGatewayKeyId` 存入 session metadata），Key 被删除后自动回落环境 Key。卡片内可直接添加 / 删除 Key（添加前先向网关校验），存储在 `<dataDir>/llm-gateway-keys.json` 并在运行时热读取；新增 `/api/llm-gateway-keys` 系列接口，完整 Key 永不返回给客户端。
- 新建会话页可以选择本次会话使用哪个 Codex 账号：`Codex 账号` 选择器列出全部已登录账号（邮箱、套餐、5 小时 / 每周用量），未登录的账号置灰，只有一个账号时自动隐藏；选择会随新建会话默认值一起保存，下次进入沿用。会话启动时按账号注入独立 `CODEX_HOME`，续聊、重启、fork 都跟随创建时记录的账号（`codexAccountId` 存入 session metadata，客户端无法把已有会话搬到别的账号），非默认账号的会话不再走 4510 bridge 复用路径。非默认账号的 `CODEX_HOME` 会把 `sessions/`、`archived_sessions/`、`session_index.jsonl`、`history.jsonl` 软链回 `~/.codex`，因此会话列表、展示、watcher 与 resume 全部照常；thread-history SQLite 保持各账号独立（避免跨路径 WAL 损坏），这类会话的原生分页历史会自动回退到 rollout JSONL 读取。
- 新建会话页的 Codex 用量卡片支持多账号：每个账号独立 `CODEX_HOME`（默认账号仍是 `~/.codex`，新增账号落在 `<dataDir>/codex-homes/<id>`），并排展示邮箱、套餐、5 小时 / 每周窗口和额外限额，可区分「当前会话使用中」的账号。卡片内可直接添加账号并登录：默认使用设备码方式（移动端也能完成，显示 `auth.openai.com/codex/device` 链接与一次性验证码），也可在服务器本机浏览器走 OAuth 链接；登录状态自动轮询，支持取消、退出登录、移除账号，以及把某个账号一键切换为会话实际使用的凭据（切换前自动备份并回写原账号的 `auth.json`）。后端新增 `/api/codex-accounts` 系列接口和复用的 `codex app-server` JSON-RPC 客户端。新增 `scripts/codex-usage.ts` 可在命令行查询任意 `CODEX_HOME` 的额度。
- 助手回复新增整轮耗时展示：在回复末尾的操作行显示从用户发话（或回答提问）到该轮内容结束经过了多久（如 `45s`、`3m12s`、`1h05m`），小于 1 秒不显示；进行中的那一轮复用工具步骤的共享一秒 ticker 实时跳动（标签页隐藏时暂停），不依赖消息事件，长时间无输出的 Bash 等调用期间也不会停止计时；适用于全部 provider。
- 运行中的工具步骤展示实时计时：Bash/Shell 等长耗时调用在步骤行尾显示已运行时长（如 `4m00s`、`1h05m`），悬停显示开始时间，一秒一跳且标签页隐藏时暂停；适用于 Pi、Codex 等全部 provider。实时步骤缺少源时间戳时由服务端在创建步骤时补齐起始时间，历史回放不再伪造起始时间。
- 飞书用户授权由 Yep 独立管理：新增 OAuth + PKCE 授权入口、后台续期、跨进程刷新锁、令牌失效分类、飞书授权卡片和中英文设置页。原生 Lark MCP 保留 38 个工具入口并随 Yep 打包，不再运行 MLB 或读取旧机器人 token 文件；渠道会话使用受管配置，Desktop/CLI 提供显式迁移工具。授权等待只发生在业务请求发送前，取消后不重放写操作。
- Codex 的 DeepSeek 模型源新增 DeepSeek V4.1 Flash（`deepseek-flash`），支持图片输入、1M 上下文与 low/high/max 推理档位，并作为新建会话时的首选 DeepSeek 模型。已下线的 `deepseek-v4-flash`、`deepseek-v4-flash-vision-exp` 从选择器移除，但仍保留在模型目录中，旧会话续聊仍能正确路由到 DeepSeek 而不是 OpenAI；`deepseek-v4-pro` 保留并标注将于 2026-09-14 起由 V4.1 Flash 承接。Pi 等走 LLM gateway 的 provider 在网关上架该模型后即可直接选用。
- Codex 会话执行中新增“回复并继续”作为默认发送操作（桌面 Enter），通过现有 steering 通道提交异步问题的回答或补充；保留独立的“打断并发送”和“排队”（Ctrl+Enter），同步更新中英文提示及移动端按钮换行。
- APK 侧边栏新增 Home、Mini 服务快捷切换，分别显示最近 24 小时已结束且未读的会话数；打开侧边栏时独立查询两端并每 15 秒刷新，区分离线与需要登录，切换服务不清除未读。Inbox 新增分页截断前的完整计数，兼容旧服务时对可能截断的计数显示 `+`。

### Fixed
- 修复上游会话文件快照在 Windows 上误判存储目录位于工作区内、并发写入同一不可变记录时重命名失败，以及会话文件索引无法合并 Windows 绝对路径与项目相对路径的问题。
- 修复 Cursor 思考详情用实时 ID 查询原生历史而误报“会话已变化”：从实时正文缓存及 runtime 日志恢复完整思考，避免连续流式更新取消同一次展开请求；补齐 Cursor 整目录归档/恢复，保留 SQLite WAL、元数据及附件。
- 识别 Cursor 以正文报告的 `resource_exhausted` 等后端错误，将回合标为失败并保留错误展示；修复旧日志中错误被误记为完成的问题。外置 runtime 增加 Cursor 接入版本校验，避免新前端继续使用缺少修复的旧运行进程。
- 修复侧栏项目时间已更新但顺序不动的问题：最近与更早分区均按各项目最新会话更新时间倒序排列，实时更新后自动上移，并保留组内置顶和展开／折叠状态。
- 补齐 Cursor 工具审批中的原生“始终允许”和命令内容，按请求实际提供的选项展示并持久化到 Cursor；新增可实时切换的“本会话自动允许”，仅自动批准本会话工具请求，提问、计划确认及显式拒绝规则保持有效。
- 修复 Cursor 账号请求在重新部署或短暂断网后一直停留在“无法获取”：增加有限次数的自动重试、重连恢复和折叠区外的重试入口；查询失败保留已知账号与用量，不误报退出登录。
- 修复 Codex 会话正文和历史消息偶发出现 `�` 乱码：stdio 接收端使用连续 UTF-8 解码，避免中文、emoji 等多字节字符跨数据块时损坏；同步覆盖 bridge 辅助客户端、模型列表和错误输出。
- 移除遮挡旁路输入框的全局悬浮新建会话按钮，保留侧栏新建入口；最近项目记录移到导航层，兼容尚未消费的旧入口草稿；旁路不可发送原因移到发送按钮附近。
- 客户端字体和字号收敛到统一入口：修复旁路面板继承浏览器默认字号而偏大的问题，统一表单与新页面基础字号，合并零散字体栈和硬编码字号；用户字号只缩放一次，并以 lint、构建和 CI 检查阻止新增页面引入字体漂移或未知字号变量。
- 旁路聊天改为主输入框工具栏中始终可见的纯图标按钮，尺寸、间距与现有工具按钮一致；后端未就绪或未更新时也能打开独立面板写草稿，明确显示不可发送原因，避免入口被能力探测结果隐藏。
- 修复 Codex 工具增量输出覆盖名称、刷新后显示为 `Tool` 的问题；后台长命令不再因后续工具完成而误标为状态未知。补齐 `CodexExec` 脚本摘要，详情缺少对应原生条目时回读原始会话记录，避免展开为空。
- Codex 编辑历史消息后，实时新增、摘要刷新与 bridge 补入统一按分叉家族合并侧边栏，保留原消息处的分支切换及旧分支选中态；分支索引改用分页用户摘要、精确补取插话编辑边界并复用并发读取，避免重复遍历完整工具历史和串行加载。
- 修复流式正文在工具执行、重试、等待输入、轮次完成／失败／中断后仍残留光标的问题：区分临时文本与活跃流式状态，按消息和内容块结束指示；替代进度落盘后及时清理被放弃的草稿，重连与迟到事件不再复活旧流。光标跟随正文实际末尾，避免 Markdown 外层容器造成空白行；同步修复旧通道末批文字丢失、正式消息接管时重复正文、思考状态错误，以及主会话／子任务交错输出互相串流或清空的问题。
- 修复会话完成后侧栏时间和运行状态未单条刷新的问题：结束或释放进程时定向补取会话摘要；外置 runtime 活动流增加心跳、断线重连及重连后的状态校准，恢复断线期间漏掉的结束事件。
- 修复打开 Codex 会话偶发的 `Session display revision or cursor is stale` 整页错误：子任务消息在首次读取期间变化时重新读取，持续变化则回退到历史读取；客户端对展示版本冲突有限重试，并在会话恢复后清除旧错误。
- 修复 Codex 协作消息在历史分页交界处丢失的问题：保留页外相邻原生条目的定位，将消息归入唯一页面，兼顾轮次首尾消息且避免跨页重复。
- 优化 Codex 子智能体流程展示：主会话在真实派工位置保留任务入口，派工正文、来往通信和结果统一收进子任务详情；主智能体等待单独显示实时转圈和实际耗时，结束后保留等待结果与用时，避免把通信、等待误画成新子任务。
- 修复 Codex 同一子智能体本轮启动与完成被展示为两张任务卡的问题，按任务轮次汇总活动并保留后续派工边界；补齐主子智能体派工、消息与结果回传展示，加密正文明确标注不可见。子任务详情先显示派工再展开继承背景，新任务开始后不再把上一轮回答当作本轮结果，完成状态改为“本轮已结束”。
- 修复代码块复制时带上 Markdown 渲染器额外添加的末尾换行，避免单行 URL 粘贴后出现多余空白；保留原始代码的缩进、空格和空行。
- 编辑历史图文消息时同时恢复正文与全部附件，支持受管上传和原生图片；附件恢复失败保留当前草稿，避免只带文字重新发送。草稿在快速发送失败、切换项目及发送期间继续输入时保留正确内容，附件状态按草稿作用域隔离。
- 修复子智能体详情关闭、切换或停止更新后，旧状态缓存仍覆盖父会话后续完成／中断事件的问题；状态覆盖随详情读取生命周期释放。
- 修复 Codex 子智能体详情混入父会话历史：按原生 `subagent_history_start_ordinal` 与每条记录的 `ordinal` 区分继承上下文和子线程自己的对话；最近结果、运行状态及下级任务关联同样只读取子线程自身记录，保留旧版无边界会话的兼容行为。
- 修复移动端导入视频等附件后，文件名与正文高亮层偏离输入框、覆盖底部工具栏的问题：新建会话和会话输入框共用容器定位，避免键盘弹出及页面滚动时使用过期坐标。
- 修复 Codex 多账号会话正文缺失：历史读取按会话绑定账号选择独立 CODEX_HOME，并复用各账号自己的只读 app-server，避免默认账号的空历史库覆盖完整对话；不同账号的读取、并发请求和失败退避相互隔离。
- 修复 Codex 多账号会话因默认账号索引标题为空而显示 New session／未命名：从共享 rollout 的首条真实用户输入补齐标题，跳过初始化指令并限制读取量；修复无消息 ID 的回合结束通知在历史刷新时丢失、最终答复后一直显示「正在收尾…」的问题，保留按回合关联的完成状态并隔离后续新回合。
- 修复 Pi 会话正常结束后侧栏仍显示「Cont」（继续）标记的问题：Pi 会话文件的每次追加都把所有 Pi 索引作用域标成整目录脏，会话列表的 stale-while-revalidate 路径因此继续返回 turn 中途的快照（末尾是 toolResult，被判定为 interrupted），并覆盖掉客户端已收到的 completed 推送。现在对已索引会话的追加只增量刷新该会话，新建、删除或无法识别的文件仍走整目录校验。
- 修复 Markdown 文件预览（文件查看器、本地文件弹窗、Read／Write 工具预览、Git 变更、会话文件记录及报告）受会话链接渲染改动波及的问题：预览恢复标准 Markdown 链接文字，不再显示 `[文字](地址)` 原文；相对路径链接不再被改写成缺少项目上下文、点击即跳到 400 错误页的 `/api/local-file` 链接，而是保留为普通文字。会话消息内的链接原文展示和项目相对路径打开行为保持不变。
- 修复续聊初始化更换临时 session ID 后丢失旧 ID 映射和元数据迁移通知的问题，保留初始化失败及时返回和独立分支语义。
- 修复只部署 8022 时外置 runtime 配置可能丢失：同步 LaunchAgent 配置保留已有运行形态，备用 nohup 启动继承 runtime 地址、端口和 token 文件，部署后核对实际形态；server-only 不再顺带安装或启动 runtime。Codex 续聊等待初始化成功后才确认发送，写入锁冲突直接返回失败并走客户端草稿恢复流程，避免永久停在“发送中”。
- 修复会话 Markdown 相对文件链接被渲染成普通文字、丢失目标路径的问题：支持的链接保留完整原始 Markdown（标签、目标地址及标题）并标蓝可点击，文件链接按会话项目目录打开文件查看器，支持相对路径、行列号和修饰键新窗口；流式与完成后的链接共用解析器，无法识别或不支持的链接／图片保留原始 Markdown 文本，不再吞掉目标地址。
- 修复同一次多文件操作在实时通知与历史记录中文件顺序不同而被误判为冲突的问题：去重时按路径规范化比较，避免已确认文件从列表消失，仍隔离内容不同的真实冲突。
- 修复 bundle 构建把 Pi 扩展与文件操作模块的文件名拼成嵌套目录而失败：两个模块分别复制到产物的同一 resources 目录，并纳入产物完整性校验。
- 修复 Codex 输出断线重试后，完整答复下方仍残留半截文字和流式光标的问题：持久化历史确认同一轮已完成且最终答复已保存后，清理被重试替代的流式草稿；历史同步滞后、新一轮输出及已完成的其他消息继续保留。
- 修复 Codex 切换账号后原账号从列表消失、上下列表重复显示新账号：替换默认登录前将原凭据保存为可切回的独立账号，按认证身份匹配而非邮箱；合并默认登录与已保存账号的重复显示，并在账号操作后同步刷新会话账号选择器。
- 修复已有 Pi 等会话的项目新建 Codex 会话后立即显示 `Session not found` 的问题：首批历史尚未落盘时，详情展示按运行中的 provider 选择读取源，不再遗漏项目原 provider 之外的会话，并兼容共享存储的 provider 别名。
- 附件标签插入后默认预留两个空格，并将光标放到间距之后，避免继续输入的文字紧贴标签；新建会话和会话输入框统一生效，保留已有换行和更宽间距。
- 修复长会话执行中文件面板一直为 0、且文档和测试被审计日志挤出快照配额的问题：绑定原生轮次后每 15 秒采集执行中检查点，列表只保留同一次执行的最新观测，结束后以最终记录替代；未变化时复用快照。默认优先采集源码、文档和配置，再分配日志、构建产物与二进制文件的配额，仍明确标记超限，不回填历史快照。
- 移除 `$` 开头标题的命令会话分类规则，调用 `$impeccable` 等 skill 的会话正常显示在最近会话中；已有会话按新规则自动恢复展示。
- 修复消息和新建会话输入框中附件标签遮挡输入光标的问题：原生输入层置于附件高亮之上，光标跟随主题保持清晰，保留附件点击预览与悬停反馈。
- 修复新建会话输入框含附件时，滚动页面导致高亮文字脱离输入框并覆盖下方选项的问题：完整与紧凑表单统一为输入框和附件高亮层提供独立定位容器，账号卡片高度变化时也保持对齐。
- 修复飞书新建 Codex 空会话后首条消息报 `CODEX_NO_ROLLOUT`：首次注入飞书 MCP 配置触发进程重启时，保留“尚未接收用户轮次”的来源证明，允许缺失 rollout 的空线程安全重建；已有对话和其他 provider 不启用此兜底。
- 修复外置 agent runtime（`YEP_RUNTIME_MODE=external`）下 Codex bridge 把 runtime 持有的会话误报为「external session」。`createApp` 安装给 bridge 的 ownership resolver 直接查询本地 Supervisor，而 external 形态下进程由独立 runtime 进程持有、本地 Supervisor 始终为空，于是 resolver 恒返回 false：bridge 每次 poll 在会话 active 翻转时都会发出 `ownership: external`/`none`，客户端出现无法消除的「external session」横幅，同一个审批也可能既由 runtime 又由 bridge 提供。resolver 改为经 `runtimeController` 查询，因此 embedded 与 external 两种形态得到同一答案。ownership resolver 相应允许返回 Promise（外置形态下答案在另一个进程），`BridgeHttpClient` 在发出事件前先解析完 ownership，保证单个会话的 `session-created` → `session-status-changed` → `process-state-changed` 顺序不被 await 打断；resolver 抛错（runtime 不可达）按「非自有」处理，不再中断整个 poll 周期。embedded 形态行为不变。
- 启动诊断不再把完整的 gateway API key 写进日志。`[LLM gateways] Active channels:` 这行此前把 `channel.apiKey` 原样拼进 `console.log`，经 console 拦截转发给 Pino 后落盘，并随日志导出 / 集中采集扩散；现在改为复用既有的 `maskApiKey()` 输出脱敏指纹（前 6 位 + `…` + 后 4 位），仍能回答「这台服务是否已经用上轮换后的 Key」，但完整凭据不再跨越日志边界。渠道 id、apiBase 和 overlay 路径的输出保持不变。
- 修复部署脚本重载 LaunchAgent 时偶发 `Bootstrap failed: 5: Input/output error` 的问题：`launchctl bootout` 是异步的，返回后 launchd 仍在拆服务，此时立刻 `bootstrap` 会被拒绝。`scripts/redeploy-server.sh` 与 `scripts/install-launchagents.sh` 现在都会先等 label 卸载、旧进程退出，再带重试地 bootstrap，最后一次失败仍原样抛出真实错误。
- 修复 Pi 会话跑着跑着就悄悄换回默认网关 Key 的问题（表现为一段时间后突然报 `403 budget_exceeded`，而会话选的其实是另一把有额度的 Key）。有两条路径会丢掉会话创建时记录的 `llmGatewayKeyId`：一是续聊消息触发的进程重启（切换 thinking / reasoning effort、变更飞书 MCP 授权都会重启 provider 进程），`queueMessage` 组装的 `modelSettings` 漏带凭据，重启后回落到环境默认 Key；二是编辑消息 / 回滚产生新 session id 时，只迁移了 provider、executor、gateway 配置，没有迁移凭据，分支会话之后每次续聊都用默认 Key。现在两条路径统一走同一份「线程固定凭据」逻辑，Codex 的 `codexAccountId` 同样受影响、一并修复（此前重启后会静默切回默认账号）。另外 Pi 启动时若 `llmGatewayKeyId` 无法解析到凭据（Key 被删或归属别的 channel），不再无声回落，会记录 `pi_gateway_key_unresolved` 警告。
- 修复新建会话页点「保存为默认」时 Pi 的网关 API Key 选择不会被保存的问题：服务端 `PUT /api/settings` 的 `newSessionDefaults` 校验漏了 `llmGatewayKeyId` 字段，客户端正常上报但被静默丢弃，下次进入表单总是回落服务端默认 Key（Codex 账号 `codexAccountId` 不受影响，现已补上两者的回归测试）。该字段仅允许在 Pi 下保存，写到其他 provider 会被 400 拒绝。
- 修复会话里被中断的工具调用永远卡在「此前仍在运行的步骤」并一直显示 `Computing diff...` 的问题。展示层只在收到工具结果或明确的轮次终态时才结束一个步骤，两者都缺失时步骤就会永远转圈：上游流在 `message_stop` 之前断开时，Pi 会落盘一条 `stopReason: "error"`、`arguments` 为空的残缺 `toolCall` 并在新消息上重试，Codex 则会在 app-server / bridge 在 `turn_complete` 前重启时丢掉整个轮次；没有原生 turn id 的 provider（Pi、Kimi）更严重，所有步骤归到同一个 run，只有整个会话空闲时才可能被关闭。现在分三层治理：展示层对所有 provider 统一做兵底——工具批次是严格顺序的，比最新已结束步骤更早的批次里仍在 running 的步骤会被判为 `unknown`（同一批次内的并行调用互不判定，真正在跑的并行批次不受影响，迟到的真实结果仍会覆盖回正确状态）；Pi 的实时 RPC 路径和持久化会话转换额外为被放弃的调用补一条失败的终态结果（日志里已有真实结果时不补）；Edit 渲染器把参数不完整、不可能生成 diff 的调用显示为终态文案而不是加载中。
- 修复报告页图片在移动端加载失败后只剩一个裂图图标、且无法自行恢复的问题：所有环境下原生 `<img>` 加载失败都会自动改走带鉴权的 `fetch` 重试（失败原因如 `HTTP 404` 直接显示在图片位置，并提供「重试」按钮），此前只有桌面 iframe（带 desktop token）才有错误处理。图片 URL 附带资源 mtime 版本参数，避免报告先于图片资产生成时被 `Cache-Control: private, max-age=3600` 缓存住失败状态；图片 404 响应改为 `no-store`。失败提示与重试按钮全部用 CSS 伪元素绘制，不引入文本节点，保证报告评论的文本偏移锚点不偏移。
- 移动外壳默认 TCP 节点从已停服的 `43.226.60.75:46789` 换为 `39.106.189.88:18022`（mini，同一台机器的当前 frps 入口），退役地址归入迁移列表，已保存该地址的客户端自动回落默认节点，不再在冷启动时先吃一次连接超时；连接面板节点列表、输入框占位和 DNS 预解析同步更新。此项需重新打包 APK 才生效。
- 修复 Pi 会话被手动中断后在会话列表被标成红色「失败」的问题。UI 的停止按钮走 `interrupt`（RPC `abort`），但当取消发生在首个流事件之前时，Pi 记录的最后一条 assistant entry 是 `stopReason: "error"` + `errorMessage: "This operation was aborted"`（Node `AbortError` 原文）而不是它自己契约里的 `"aborted"`；`derivePiSession` 把所有 `error` 一律映射为 `lastTurnStatus: "failed"` 并回填 `lastErrorMessage`，而 `SessionStatusBadge` 中 failed 分支（含“有任何错误文案即失败”）优先于 interrupted 分支，于是中断显示为失败、且看不到「继续」入口。现在按已知取消文案的白名单把这类 `error` 判为 `interrupted`，并且不再把中断文案写入 `lastErrorMessage`；提到 abort 的真实 provider 报错仍报失败（本机 237 个 Pi session 命中 1 条，另外 27 条真实失败不受影响）。
- 修复思考行折叠时把 `Thinking` 字面量拼在推理正文前、容易被误读成思维链内容的问题：折叠行只展示推理首行预览（斜体、弱化配色），标签只在展开或没有预览文本时出现，并改为随界面语言显示（英文 `Reasoning` / 中文 `思考过程`）。
- 修复 Codex `/compact` 缺少会话内进度的问题：触发后立即展示压缩提示，空闲期间实时消费原生压缩通知，轻量会话流同步压缩状态，完成后保留时间线记录，失败或中断时清理进度。
- 修复长会话生成标题时只读取尾部历史、遗漏最初用户需求而偏向提交和发布进度的问题：生成前补齐全部历史分页及 Codex 分支继承的原始需求，按时间顺序合并去重，并在标题上下文中明确保留首条用户输入；历史读取不完整时不再使用片段生成标题。
- 修复排队消息同时残留“发送中”占位、切换会话后展示变化的问题：实时队列及重连快照按消息 tempId 清理已确认入队的本地占位，保留同文案的其他独立提交。
- 修复 ZCode 长会话索引加载失败：为转换后的工具结果补齐稳定消息 ID，确保分页从工具结果开始时仍能生成游标并读取完整历史。
- 修复终端取消订阅 Codex 会话后 Yep 续聊误启独立 app-server、触发 `already has an active writer`：保留并持久化原 bridge profile；Codex 执行流退出后立即清理无效进程，入队失败展示具体原因。
- 修复展开已折叠工具组或翻页时出现“无法加载工具列表”：优先复用生成当前展示的轻量工具索引，避免长任务迟到完成后历史重建顺序变化导致原分组找不到；工具正文继续按需加载。
- 修复切换 ChatGPT 账号后 Codex bridge 继续复用旧登录状态而无法续聊：检测登录身份变化，在接收新轮次前等待旧 writer 进程退出并恢复原本地 session；保留正在执行的旧连接，空闲连接后续请求自动恢复，普通 token 续期不触发切换，已提交轮次不自动重放。
- 修复非 Codex provider（Pi、Kimi 等）点击“设为默认”时返回 `Invalid newSessionDefaults setting`：客户端会把未设置的字段序列化为 `null`，服务端 `serviceTier` 校验此前未容忍 `null`，导致整份 newSessionDefaults 被判定非法。
- 修复 Codex 续聊携带 provider/推理强度时意外回退到全局默认模型：未指定模型时沿用最近一轮的模型，更新历史摘要及索引缓存；修复警告经轻量展示转换后只显示“Warning”，保留完整正文。
- 修复 Codex 查看图片时多个历史工具调用显示同一张截图：实时与历史预览按调用 ID 按需读取 rollout 中当次返回的图片，不再读取被覆盖的源文件；无法确定对应图片时明确提示不可用。本地可变图片接口取消一小时缓存。
- 修复移动端键盘弹出后外层框架可被拖动、发送按钮随之滑到键盘下方的问题：导航文档与 APK iframe 外壳锁定为可视视口，跟随键盘高度更新，清除外层文档滚动偏移；仅消息区、输入框等内部区域保留滚动，消息滚动不再传递到外框。APK 外壳部分需更新 APK。
- 修复移动端终端页面高度约束与标题渐变遮挡状态栏，快捷键区在键盘弹出或横屏低高度时支持内部滚动；随页面尺寸变化重新适配终端。内置 JetBrains Mono Nerd Font Mono，字体加载后重新计算行列，补齐 Oh My Zsh / Powerline 提示符图标，无需在手机安装字体。
- 修复 Android APK 键盘与底部发送按钮重叠：原生层完整避让 IME / 导航栏两者中的较大高度，不再错误扣除网页未补偿的导航栏高度；键盘收起后仍保留底部导航安全区。该修复需更新 APK。
- 优化移动端会话输入区：缩短发送操作文案、将上下文状态移到工具行、增加停止按钮触控面积，并限制输入框高度与页面高度，为键盘弹出后的消息和操作区留出空间；缩小项目名占宽以优先展示会话标题。
- Pi 运行中的 Bash 命令现在跟随明确重定向的日志文件（执行机器上有界读取，命令结束自动停止），预览同时保留终端输出和日志路径；补接原生 RPC 工具进度，修复等长或变短的滚动输出无法刷新。
- 修复大尺寸生成图片的 Base64 正则校验触发服务端栈溢出、Codex 事件接收中断及排队续轮失败：事件摘要、附件落盘和飞书图片校验改为线性扫描；连接失效时排队消息明确显示未发送。新增 8 MB 图片后自动启动带附件的下一轮并返回回答、连接异常不误报发送的完整协议链路回归测试。
- 修复 Codex 异常退出时把排队消息误当成已发送后丢弃的问题：关闭 provider 前停止接收新消息，退出后的队列消息保留待处理状态。
- 排队消息现在展示图片预览和文件附件信息；服务端同步队列时保留附件元数据，重新连接后也可确认待发送附件。
- 修复 Codex 子会话事件被误记为主会话输出、旧审阅结论在后续对话末尾反复出现的问题：按原始线程 ID 隔离实时事件，并依据已加载的原生历史范围清除缺失线程归属的旧展示缓存；保留尚未落盘的新一轮输出。

## [2026.9.0] - 2026-09-08

### Added
- 执行中的 Bash/Shell 步骤展开后优先展示最近 12 行终端输出；完整详情首次展开加载，后续通过独立接口刷新最多 2,048 字符的内存尾部，版本未变化时不重复传输输出正文、不回读历史，不重置已打开的详情分页；收起或切到后台暂停刷新。无输出时明确提示可能正在缓冲或写日志。
- 新建 Codex 会话的模型选择旁新增 Fast（优先）开关，按模型能力启用，可保存为默认；开启请求 `priority`，关闭显式请求 `default`，同时覆盖带附件的两阶段创建流程；会话状态和列表徽标将 `priority` 显示为 Fast（优先），与创建页保持一致。
- Pi 会话的 thinking 现在是 display 时间线上的一等行，并承担工具合并的分割点。此前 Pi 的推理只存在于实时 WebSocket 流里：display 路径固定 `deferThinking: true`，normalization 直接丢弃 thinking 块（不留占位、也没有按需详情），所以刷新或重进会话后所有 thinking 行凭空消失。更严重的是结构塌陷——Pi 的叙事几乎全由 thinking 承担（实测一个会话 146 个 thinking / 329 个 toolCall，assistant text 只有 19 段），Codex 靠 commentary 分割工具组的机制在 Pi 上没有对应物，于是重进后整段历史被压成 18 个巨型工具组（最大一组 63 个工具）。现在 Pi 解析在 defer 模式下保留 240 字符预览（`deferred` + `thinkingLength`）而不是清空，display 协议新增 strict 的 `thinking` segment（预览 + `truncated` + `detailRef`），投影为每个推理行 flush 当前工具批次；同一会话变成 174 个推理行 / 182 个工具组（单组均值 2.3、最大 23）。预览只够折叠行的单行摘要，展开时通过新的 `display/thinking/:detailRef` 路由按需取全文；该路由用「完整推理」重读会话再重建同一份投影，因此推理行无论预览还是全文读取都必然存在并消耗 detail index，detail ref 在两种读取下逐字节一致（真实会话验证），既能解析推理全文，也不会让既有 tool-group ref 错位。行默认折叠、复用现有 ThinkingBlock，展开失败或 revision 过期会显式提示；实时流路径不变，raw 尾部与 display 的推理行按消息身份去重，避免同一段推理渲染两次。范围限定 Pi：其他 provider 的 reasoning 仍不进入轻量页，等这一版观察后再扩。
- Pi 会话现在能在工具运行期间看到实时输出。Pi 的 RPC 事件流不含任何工具进度事件，一条跑几分钟的 `Bash` 只能显示 `IN` 命令行，要等到 `toolResult` 落地才一次性出现结果——同样的场景在 Codex 下早已有滚动的 exec 预览（`partialOutput`）。Pi 内核其实会把 `tool_execution_update`（携带累计快照 `partialResult`，bash 工具自身按 100ms 节流）发给扩展，只是 RPC 协议没有把它导出，所以 Yep 收不到。现在 `pi-yep-extension.mjs` 订阅该事件，并通过 Pi 既有的 fire-and-forget `ui.notify` 通道回传带 `__YEP_PI_TOOL_PARTIAL__` 前缀的快照（尾部 8000 字符、按 200ms 合并、内容未变则不发），provider 侧把它投影成所属 assistant 消息上同一个 `tool_use` 块的 `partialOutput`。快照复用该消息的 uuid 与全部块，因此客户端的块合并不会丢 `usage`/`stopReason`，也不会新增一行工具；客户端已有的 `LiveOutputPreview` 直接生效，无需改动。中转帧是累计快照而非增量，丢帧或乱序最多损失一帧预览（客户端只保留更长的快照），真实结果仍走正常 RPC 流；格式错误的中转、非本机制的 notify 和未知 tool id 一律忽略。
- 飞书 Codex 渠道支持订阅额度故障转移：账号可配置 `codexUsageLimitFallbackModel`；当 OpenAI Codex 原生返回 `usageLimitExceeded` 且该 turn 尚未产生文本、工具或审批副作用时，Yep 会在同一 Codex CLI/app-server 执行链内移除失败 turn，并以 DeepSeek model source 重派原消息及图片附件。所有飞书账号复用“新建会话”页同源的 `account/rateLimits/read` 用量与 `resetsAt`，耗尽期间共享 DeepSeek 路由；窗口重置并刷新确认后，下一条消息自动切回账号的 `defaultModel`。上下文超限、session budget、普通 429 和已有副作用的失败不会自动重放；`/new` 创建但尚未写入 rollout 的 provisional thread 会在首条消息或切源时安全替换，不再以 `CODEX_NO_ROLLOUT` 失败。
- 新增只读 session display API 与客户端请求契约：`display` 按 40 个真实用户 turn 分页，`display/questions` 独立分页并显式报告 `complete`/`partial` coverage，`display/tool-groups/:detailRef` 仅在展开时恢复目标组且按 50 个 renderer 工具分页；opaque cursor/detailRef 均绑定 session、branch 与 revision，过期引用返回明确的 409 stale。Codex app-server 使用 `turns/list(itemsView="summary")` 保留 turn 身份与 cursor，并以有界并发逐 turn 读取 items：display 投影保留完整语义，问题目录立即丢弃非用户 item，确保同一原生 turn 内后续 steer 问题不会被 summary 的“仅第一问”规则漏掉；Codex rollout 复用 byte-offset cursor，Pi 等 provider 复用 normalized fallback。Codex 原生 `turn_id` 现在也进入轻量问题元数据，确保目录跳转到正确的 display turn。
- 新增 session 轻量展示的 strict 共享契约与服务端只读投影器：按真实用户 turn 保留问题和 assistant 文本，将连续工具调用压缩为只含状态、数量、文件/检查计数及不透明详情引用的工具组，保留审批、提问、错误与必要的 provider 时间线通知，并把用户媒体降为无正文占位；首屏 40 turns、工具详情每页 50 项作为后续 API/UI 接入的固定默认值。Codex、Pi、Kimi normalization oracle 和超大工具结果测试确保投影不携带 tool input/output、内联媒体或隐藏工具正文中的本地路径，且不修改 provider 消息。
- 用户消息复制按钮现在会复制整条 session 输入：保留纯文本剪贴板格式，同时把该条输入中的全部可读图片写入富剪贴板；粘贴到现有会话或新建会话输入框时会恢复原文本和所有图片附件。无法使用富剪贴板或读取部分图片时会降级为文本并显示部分复制提示。
- 为项目 Git 状态弹窗中的分支和上游分支添加完整名称复制按钮，提供中英文成功/失败提示，并支持鼠标移入弹窗及键盘操作。
- Add a one-click copy control to every fenced code block in assistant Markdown, including live streaming blocks and nested agent output, with bilingual labels, clipboard fallback, and success/failure feedback.
- Expose DeepSeek V4 Flash Vision (Experimental) in the Codex model-source catalog as `deepseek-v4-flash-vision-exp`, with the official 1,048,576-token context window, 384K maximum output, `low/high/max` reasoning tiers, and text-plus-image input metadata. The managed catalog now marks the existing V4 Flash and V4 Pro entries as text-only and advertises original-detail images only for the Vision model, matching DeepSeek's Codex catalog instead of claiming image support for every DeepSeek model.
- Keep a one-click copy button visible inside every user-message bubble, so prompt text can be copied without dragging to select it first.
- Surface Pi's automatic request retries as provider retry status. Pi retries a failed request inside the turn, so nothing in the message stream distinguishes "thinking" from "waiting out a 429 backoff", and the UI showed an ordinary thinking pulse for the whole delay. Pi's `auto_retry_start`/`auto_retry_end` events now map onto the existing provider-neutral `SessionRetryStatus` (attempt, message, retry deadline resolved from the reported delay), which the session list already renders as a retry badge. Providers report this through a new `onRetryStatus` side channel rather than the message stream, because that stream is replayed into the transcript and backoff is transient status, not conversation; the live status is included in initial activity and REST snapshots so a page opened during backoff does not miss it, and a settled turn clears the state defensively in case the provider skipped its end event.
- Read LLM gateway credentials from a `llm-gateways.json` overlay in the data directory (path override: `YEP_LLM_GATEWAYS_FILE`), applied on top of the channels resolved from `YEP_LLM_GATEWAY_*`/`YEP_LLM_GATEWAYS`. Keys previously only came from the process environment, which for a launchd/systemd-managed server is frozen at launch: a key rotated anywhere else kept being used until someone edited the service definition and restarted Yep, and the only symptom was the provider's own rejection inside a session (`403 budget_exceeded` on a Pi turn, with nothing in the server log). The overlay is re-read while the server runs — a stat per resolve, revalidated at most once a second — so rotation is a file write. An entry whose `id` matches an environment channel overrides only the fields it sets and keeps `apiKeyEnv`, so provider processes still scrub the retired credential from the child environment; any other entry declares a new channel and needs `apiBase` plus a key. A malformed overlay is reported like any other rejected gateway entry instead of taking working channels down, the data-directory lookup is skipped for callers that pass a fabricated environment (tests, bridge sidecars), and startup now prints the active channels and their configured keys for the private instance so "which key is this server actually using" is answerable without restarting it.

### Changed
- 本地 Markdown/文本预览默认允许读取服务端有权限访问的任意目录，不再要求文档属于当前项目或 session，也无需配置 `ALLOWED_LOCAL_FILE_PATHS`；保留现有文件类型和大小限制。
- 优化模型回答中的 Markdown 表格：添加可键盘聚焦的独立横向滚动容器，调整表头、字号、单元格间距与隔行底色，保留 Markdown 指定的列对齐，长文本自动换行；补充历史页、翻页和实时输出的表格渲染回归覆盖。
- 重构 session 默认展示为服务端统一投影：首开和重连接收轻量快照，持续连接按序应用增量；阶段回复提交后旧工具组只保留调用数、成功/失败数和文件/检查统计，最新步骤和跨阶段运行工具保持可见。展开工具组时才分页加载工具名、状态与单行命令摘要，点击具体工具后才加载并原位展开输入、结果和 diff；两层请求相互独立，工具组展开不会下载结果正文。工具行统一使用等宽字体、单行省略和独立边界，输出预览不再默认铺开。工具组身份不随整份 session 追加而变化，大结果继续分页，用户正在阅读的详情跨阶段保留。移除客户端历史/live 双时间线拼接与定时裁剪逻辑，保留显式 `?history=legacy` 原始转录路径。
- 运行中的 Codex 会话将“直接插入”改为“打断并发送”：使用原生 turn interrupt，确认当前轮次结束后在同一会话发送新消息；原有“排队”消息保留到新轮次结束后执行。打断失败会明确报错并保留草稿，避免继续显示为已追加但等待采用。
- 运行中输入区提供「排队」「直接插入」两个明确的发送按钮，分别对应本轮结束后发送和立即追加；窄屏下单独成行，停止按钮独立保留。追加消息在正式采用前显示为淡色、虚线气泡与「等待采用」状态；显式排队消息同步使用低强调样式，并注明本轮结束后发送。Codex 通过原生 userMessage 事件确认输入采用，确认后恢复普通气泡；历史刷新保留尚未采用的消息，迟到的预显示消息不会让已采用消息退回等待状态。
- 静态前端资源现在支持内容协商压缩、构建期预压缩和条件请求，主要针对内网穿透/远程访问链路。此前 `compress()` 只挂在 `/api/*` 上，`createStaticRoutes()` 自己读文件直接返回，所以整个前端 bundle 一直以原始字节下发：实测渲染阻塞的首屏关键路径（entry + modulepreload + CSS）931 KB，到 session 视图累计 1.65 MB，其中 Tailwind CSS 单文件压缩比 6.9:1。在 frp 隧道上这不只是几秒白屏，它还会占满与实时 WebSocket 共享的那条复用 TCP 连接，把流式事件排到后面。构建期新增 `vite-plugin-precompress`，为每个可压缩产物生成最高质量的 `.br`/`.gz`（2.06 MB → gzip 0.55 MB / brotli 0.46 MB）；服务端按 `Accept-Encoding` 优选 brotli，命中预压缩文件时运行时 CPU 为零，缺失时用快速档（gzip 6 / brotli q5）即时压缩并按 `path+mtime+size+coding` 缓存（上限 48 MiB，同时省掉每请求一次 448 KB 的 `readFile`）。关键路径实测 931 KB → 196 KB（4.74x），首屏到 session 视图 1.65 MB → 362 KB（4.56x）。所有静态响应现在都带 ETag：hashed 资源的 validator 含内容编码，避免共享缓存把 brotli 响应交给只支持 gzip 的客户端；SPA shell 改用内容哈希，`public/sw.js` 早已按「navigation 用 `cache: "no-cache"` 换 304」编写，但服务端此前从不发 validator，所以每次导航都全量重传。`.webmanifest` 和 `.wasm` 补进 MIME 表，此前退化成 `application/octet-stream` 并因此被排除在压缩之外。`YEP_SKIP_PRECOMPRESS=true` 可跳过构建期压缩。
- Session detail 响应改为条件请求（ETag + `Cache-Control: private, no-cache`）。这是最大的重复 API 载荷——实测一页 transcript 为 176 KB identity / 64 KB gzip——而客户端在每次 SWR revalidate 时都会重新拉取：重开读过的会话、从后台切回、来回切换分支都会触发。validator 由序列化后的响应体哈希得到，而不是文件 revision，因为 payload 混合了 `activity`、`hasUnread`、`lastSeenAt` 等实时字段，用 revision 会在实时状态已变化时错误地返回 304。该路由走浏览器原生 `fetch`，因此不需要任何客户端改动：浏览器自己发 `If-None-Match` 并把 304 透明地解析成缓存副本。`no-cache`（而非 `no-store`）是关键——它允许存储但强制 revalidate，正是把重新传输变成 304 的语义。
- HTTP keep-alive 空闲窗口从 Node 默认的 5 秒提高到 70 秒（`headersTimeout` 75 秒）。5 秒在 loopback 上无所谓，但穿透链路下建立一条连接约需两个往返（visitor → frps，然后 frps → frpc 下发 `StartWorkConn` 并回连），对本机两台 frps 实测为 ~40–70 ms。用户看完一屏、停 6 秒再点一个 session 就要重新付这笔成本，而 HTTP/1.1 首屏会并发开到 6 条连接。
- 出站 WebSocket 发送路径改为带背压和「后值覆盖前值」合并。`ws.send()` 从不阻塞——它接收帧并缓冲——所以在穿透链路上 socket 按链路速率排空、而服务端继续生产流式事件时，帧会在 Node 自己的发送缓冲里堆积，而且没有任何东西回压。后果有两个，表现都是「流式看着卡但服务端看着空闲」：内存无界增长；延迟也无界增长，因为堆在积压后面的每一帧到达浏览器时都已经过期，打字机会落后真实 turn 几十秒且等待无法追上（积压会被完整重放）。现在 `bufferedAmount` 超过 512 KiB 高水位时停止排空，让队列在等待期间自行收缩：`pending` 和 `markdown-augment` 在客户端是按 key 的**绝对赋值**而非增量，只保留每个 key 的最新值不丢任何信息。合并采用「原地替换」而非「删旧追加」，因此后到的 UI 更新永不会越过排在两者之间的生命周期事件——`[pending, complete]` 不会变成 `[complete, pending]`（那会在流结束清空后又把过期的流式 HTML 贴回屏幕）。key 的选择依据是客户端实际行为而非推测：`onPending` 忽略 `data.messageId` 且只覆盖单个元素，所以 key 就是 subscription（更细的 key 会让上一条消息的过期 HTML 存活过最新值）；`onAugment` 按 `blockIndex` 覆盖 `innerHTML` 且按 index 而非到达顺序决定插入位置，所以同 index 相互覆盖、不同 index 彼此独立。transcript message、生命周期信号、请求/响应和终端帧一律原样投递。丢弃中间值会在 `WireEvent.eventId` 上留下空洞，这是无害的：`handleSessionSubscribe` 从不读取客户端回传的 `lastEventId`，恢复由 `lastMessageId` 驱动，且该计数器在每次新订阅时从 0 重启。两个兜底：不可合并的输出堆到 4096 条，或 socket 持续拥塞超过 30 秒，则关闭连接让 `ConnectionManager` 重连重同步——比无声地涨内存诚实且可恢复。链路跟得上时 `bufferedAmount` 接近 0、队列恒空、不发生任何合并，行为与此前逐字节一致；不暴露 `bufferedAmount` 的 transport（测试、非 `ws` adapter）被视为永不拥塞。
- WebSocket JSON 帧的 gzip 阈值从 16 KB 降到 4 KB，与 `/api/*` 的 HTTP 阈值对齐。此前的 16 KB 门槛让远程流量的主体保持未压缩：session 列表刷新、activity 事件和 `markdown-augment`（服务端渲染的 shiki HTML）集中落在 2–16 KB 区间，而这类载荷压缩比普遍 5–8:1。压缩通过 `gzipAsync` 走 zlib 线程池，因此多出来的帧只花一个 tick，不占事件循环。
- 搜索结果支持排序切换：默认按会话更新时间从新到旧展示（同时在结果头部显示会话时间），并可在搜索页顶部切换为“匹配优先”，恢复原来的标题命中 → 匹配数 → 时间排序。排序状态写入 URL `sort` 参数（服务端 `GET /api/search?sort=recent|relevance`），同时以浏览器级 UI 偏好（`yep-anywhere-search-sort`）记住上次选择：无 `sort` 参数时沿用上次排序，带 `sort` 的分享链接优先生效并刷新该偏好。
- Active/external session 的历史首开也改用 metadata/display，不再因为运行中就下载整段 legacy tool input/result；服务端只把最新可读 assistant 输出之后唯一尚未封口的工具组标成 `liveTail`。self-owned session 仅恢复该 live tail 的 bounded raw 详情并继续接收 stream，external session 仅自动展开该 live tail；progress/commentary、普通文本或 final 出现后，客户端先按可读输出边界立即收拢工具，随后在 80ms–2s 的有界持久化确认窗口内用最新 display 接管并删除已闭合 raw 前缀。历史组保持 lazy detail，thinking、内部 system/provider 行不触发收拢，AskUserQuestion/plan progress 保持独立；stale 会刷新 display 重试一次，失败时保留 raw，显式 `?history=legacy` 保留完整旧链路。
- Session 页面默认组合使用轻量 metadata/display/questions 状态，不再在首开构造完整隐藏工具 `Message[]`；display 首屏从实测起点 20 放宽到 40 个真实 user turns，语义 turn 自动向前分页，问题目录后台补全并显式显示 partial/unavailable，工具组展开后才局部恢复现有 renderer。live stream 继续承载唯一开放尾部，settle 后刷新轻量投影。Session Inspector 在桌面侧栏显示或移动抽屉打开时自动补齐 Files/Checks、plan/goal/subagent 索引，但索引请求只返回路径、检查命令、计划状态和子智能体身份等 body-free 元数据，不重新下载 tool output、patch 正文或完整 assistant 文本；实时尾部与安全索引合并，idle 后按 revision 更新。活跃历史 revision 变化会自动从第一页重试一次，失败后才显示明确的索引重试入口。
- 将 checked-in Codex app-server protocol baseline 从 `0.147.0` 同步到 `0.151.0`，并让 `pnpm dev`、`dev:8022`、`dev:8022:replace`、`dev:auto`、`staging` 在启动前自动检测 CLI 版本变化：版本未变时快速退出，本机 CLI 较旧时只提示而不自动降级，升级时重生成 stable/experimental schema、TypeScript 与 runtime hash，并在全部 coverage 审计通过后自动更新 `expectedVersion`；新增未分类的 server-facing capability 仍会在写入前 fail closed，`codex:protocol:check` 与 CI 保持只读。
- 文件浏览器工具栏现在分别提供“复制标题”和“复制全文”：前者复制页面顶部显示的完整文件名，后者原样复制文件正文，并各自显示独立的成功或失败反馈。
- 会话页顶部标题现在展开显示当前会话的完整标题，不再重复承担会话切换；左侧会话菜单新增“复制标题”，并提供中英文结果提示。
- 将 session 内的 Markdown/文件预览与代码编辑详情从居中遮罩弹窗改为桌面右侧并排面板，会话仍可在左侧独立滚动和操作；打开另一文件时替换当前面板，窄屏继续使用原有弹窗/全屏体验。文件头现在以文件名为主、目录与大小/行数为紧凑副信息，面板内 Markdown 使用更适合分栏阅读的字号与标题层级；桌面分隔线支持拖拽或键盘调整并记住比例，双击可恢复默认宽度；`Edit` 的短 diff 与未截断 patch 也始终显示右侧详情入口，不再只有超长修改可打开；右侧 diff/patch 对长行启用 soft wrap，完整内容无需再横向滑动。
- 内网单用户实例改为明文展示和记录：保留原始文件路径、工具输入输出、凭据、错误详情、附件提示、已有推理内容及飞书消息/导出数据，移除敏感内容拦截和密钥遮盖；仍保留认证授权、文件访问范围、HTML/URL 安全校验及日志/导出容量限制。旧日志已丢失的信息只在原始会话仍有对应数据时恢复。
- 精简侧边栏会话卡片：标题统一单行省略并保留完整标题悬停提示，置顶仅用背景区分；默认隐藏勾选框，从会话菜单「选择会话归档…」进入批量选择，归档完成或取消后退出选择模式，桌面与移动端操作一致。
- Make AI session titles explicitly user-triggered from the session three-dot menu instead of waiting for first-turn completion or backfilling titles at server startup. Manual generation now defaults to `deepseek-v4-flash` and sends the conversation available at click time—all real user inputs plus assistant progress, thinking, and responses—while excluding tool calls, arguments, and results. Compacted/legacy Codex histories that retain only tool-result user messages fall back to the session's full original-prompt summary, so they can still be titled without sending tool output. Session cards and the session header show an inline generating indicator for the lifetime of the request.
- Replace the sidebar's separate starred-session collection with project-scoped session pins. Existing `isStarred` metadata is reused as the single durable pin bit, so previously starred sessions become pinned automatically and keep their auto-archive protection. The sidebar now fetches one combined list, backfills pins that fall outside the ordinary recent-session limit, elevates old pins into Recent Sessions, sorts them above ordinary sessions when their project group is expanded, and gives pinned rows a distinct accented background; menus, filters, bulk actions, indicators, and bilingual copy now use pin/unpin terminology.
- Declutter recent-session project rows by replacing the always-visible branch name and Git counters with a compact status button. Hover or keyboard focus previews the current project Git summary, while click, touch tap, and touch long-press pin the same detail popover; the session inspector now always keeps the current project branch visible, including on a clean working tree.
- Stop running the canonical Codex projection twice per event by default. `shadow` mode built a second projection and two SHA-256 hashes for every notification purely to compare them, but the comparison cannot succeed: the canonical side reads the redacted envelope while the legacy side reads the raw notification, and redaction rewrites `path`/`movePath` to workspace-relative form, fingerprints other path-bearing keys, and scrubs absolute paths inside strings, while only `timestamp` is normalised before hashing. Any payload carrying a path therefore diverged by construction — 53,649 warnings on one install, 37,302 of them `item/commandExecution/outputDelta`, against 16 for the path-free `turn/plan/updated` — and the resulting parity snapshot has no reader. The default is now `legacy`; event ingestion, journalling, token-usage extraction and generated-artifact materialization are unchanged, since none of them live in the projection branch. `YEP_CODEX_EVENT_SPINE_MODE=shadow` still enables the comparison for anyone resuming the canonical-to-primary migration, and it now reports one line per diverging method instead of one per event.
- Stop journalling high-frequency Codex deltas, and stop hydrating the journal into the writer. The provider event journal recorded every app-server notification, unlike the 4510 bridge which has classified and dropped deltas since its lifecycle rewrite; measured on one install the same event stream produced a 2.1 MB bridge journal and a 176 MB provider journal, with `item/agentMessage/delta`, `item/commandExecution/outputDelta` and a ~30 KB-per-event `turn/diff/updated` making up 83% of the bytes. Deltas are still serialized, projected and rendered; they simply leave no durable record, which is the same split the bridge already makes. Retention is now sized against the reader's 512 MiB admission budget (64 MiB per segment, two closed segments plus the active file) rather than free disk: the previous ~1 GiB ceiling put the journal permanently over that line, so every canonical overlay was rejected and the journal was written but never read. Rotation defaults are resolved per field, so unset or partial production environment overrides cannot silently restore the store's larger generic limits. `YEP_CODEX_EVENT_JOURNAL_MODE=full` restores full event retention; `minimal` keeps only the `error`/`turn/completed` records that the always-on error and turn-health overlay actually replays.
- Give the provider journal writer an append-only store that indexes sequences, a bounded recent-identity window and dedupe keys instead of retaining every envelope, and stop replaying the journal when a Codex session starts. Reads are served by separate long-lived store instances, so the writer never needed the events it was holding; a cold load of an 892 MB journal materialized it into four in-memory indexes, which is why resident memory settled at ~2.5 GiB within two minutes of startup and then stayed flat. The session-start replay was waste on top of that: it rebuilds a projection nothing reads, and restores correlations by matching `source.connectionId`, which a freshly generated connection id can never match. A caller that supplies its own connection id may be resuming, so it still replays.
- Serve the 4510 `/sessions` catalog conditionally and make bridge snapshot ETags survive a sidecar restart. `/sessions` is not on the poll path, but the session locator fetches it whenever a lookup misses every cheaper source, and at roughly 100 KiB each of those misses paid a full transfer and JSON parse; it now carries the same entity tag as `/session-views` and answers 304, with the main server keeping the last catalog and revalidating via `If-None-Match`. Both tags previously keyed on the bare change revision, which a restarting sidecar resets to its initial value while repopulating sessions from persisted state without notifying — a client holding the old tag could be handed a 304 for a snapshot it had never seen. The tag now includes a per-process id, so any restart is a guaranteed miss, the SSE change frame carries that id, and a targeted refresh is only accepted when it comes from the same instance the client last synchronized with. A sidecar that does not send an ETag is not cached at all.
- Keep every project touched in the last 7 days visible in the sidebar's recent-session list. The sidebar renders the global top-50 sessions grouped by project, so a working directory with only one or two recent sessions disappeared whenever busier projects filled the list, forcing a trip through New Session to find it again. `GET /api/sessions` now accepts `projectCoverageDays`: after the top-N cut, the newest in-window session of each dropped project is appended (capped at 50 extras, still ordered by recency, `hasMore` unchanged), and the sidebar requests a 7-day window.
- Make the 4510 → 8022 session-state feed conditional and changed-count-aware: startup and recovery use one `/session-views` snapshot with revision/ETag and 304 responses, while complete SSE frames identify changed sessions for bounded requests to the existing `/sessions/:id/view` route. Single-session changes no longer transfer or parse the full catalog, missing/hidden rows act as tombstones, revision gaps recover on the next conditional snapshot, and 4510 still does not read transcript history.
- Move Codex manifest discovery/stat/plain-header fallback into a Codex-only worker with per-root single-flight. The provider-wide catalog uses it only when the public app-server state DB is empty or missing rows; the common SessionIndex and Gemini/Pi/Kimi/ZCode readers keep their existing project-scoped behavior.
- Build Codex session/project lists from one provider-wide app-server `thread/list(useStateDbOnly=true, sortKey=updated_at)` catalog instead of rebuilding a project-scoped rollout index for every cwd. The catalog paginates once, validates rollout paths, filters subagent rows, groups canonical cwd buckets, shares a short-lived single-flight snapshot across project/global routes, merges bridge/live state and Yep metadata, and background-reconciles real manifest files missing from a non-empty stale DB; an empty/unavailable DB and `YEP_CODEX_LIST_SOURCE=manifest` retain the existing scan-and-repair path.
- Read paginated Codex session history through a single long-lived, read-only app-server client instead of rescanning the rollout. The production path uses metadata-only `thread/read` plus bounded `thread/turns/list` and `thread/items/list`, source-locked opaque cursors, CLI-version/schema capability caching, single-flight requests, timeout/backoff recovery, and typed rollout fallback for legacy, unavailable, unsupported, unmaterialized, or parity-sensitive pages. Common user/assistant/reasoning/tool messages retain only stable native provenance instead of duplicating full ThreadItems; generated images, local media and unsupported hook/review/sleep pages fall back to the existing rollout materializer. `YEP_CODEX_HISTORY_READ_MODE=rollout` remains an immediate kill switch.
- Keep a bounded, module-level LRU of the five most recent Codex transcript snapshots (32 MiB total, 12 MiB per session) so A → B → A navigation and route remounts paint cached messages immediately while REST revalidates in the background. Cache keys isolate project/session/branch/history source, unchanged messages retain object identity during ID-based merge, file/history rewrites invalidate only the affected session branch, and cached values exclude reasoning blocks, inline media, empty sessions and over-budget snapshots.
- Add privacy-safe Codex session performance observability: session detail and list routes expose stage-level `Server-Timing`, and 4510 polling records snapshot bytes, trigger reasons and unchanged polls. A read-only app-server history smoke and cold/warm rollout-vs-app-server benchmark cover public list/read/turn/item methods without resuming a thread or sending a model request; the benchmark starts the history client inside the first timed read so “cold” includes initialize.
- Make the 4510 Codex Bridge a lightweight lifecycle proxy by default. High-frequency deltas now forward immediately without entering the bridge durable journal or connection-local canonical reducer; `off`, bounded asynchronous `full`, and explicit `legacy-blocking` modes remain available. Compact lifecycle persistence uses a bounded/coalescing background writer with terminal priority and circuit breaking, while retained legacy bridge journals are loaded only for explicit canonical/export requests with source, coverage, and rollout fallback metadata.
- Speed up Pi session opens by reusing parsed JSONL snapshots, avoiding redundant reads and branch scans, deriving summary and messages together, and deferring inline media on the client fast path.

### Fixed
- 修复 Windows 会话 Markdown 中项目内绝对路径被误拼接到项目根，导致文件标签页无法正确打开。
- 修复旧 Codex 会话恢复后消息无响应：历史中沿用用户配置的 `model_provider = "custom"` 时，现在通过受控注册表兼容为内置 `openai`，仍拒绝其他未注册来源，避免 provider 启动前报 `Unknown Codex model source: custom` 并丢弃队列消息。
- 修复 Windows 计划任务启动的 Yep/Codex 子进程无法使用当前系统代理：生产监督器启动时读取已启用的 WinINET HTTP 代理，并在未显式配置时补充 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY` 与本地地址 bypass；更换代理或端口后重启生产服务即可生效。
- 修复同一 Codex turn 的自动重试提示在转录中逐条累积：实时消息与持久化投影现在都按 turn 原地更新，仅保留最新尝试次数。
- 修复含内嵌图片工具结果的 Codex 会话打开索引时误报 `Codex session history exceeds the configured load budget`：Codex 会把图片 base64 写进单条合法 JSONL 记录，旧的 8 MiB 行限制会在解析前拒绝它；读取器现在允许单条记录使用既有 64 MiB 页面预算，同时继续受 512 MiB 总扫描预算约束。
- 修复 `pnpm yep rebuild` 与新上游的两处兼容问题：生产 Bundle 校验不再把依赖版本范围当成精确锁定版本，Windows 监督器也不再调用已移除的 `--claude-bridge-only` 参数。
- 修复 Codex 异步提问被显示成最终回复的问题：实时消息与历史记录保留异步投递和问题信息，显示独立提问卡片及回复提示，不再因其 `final_answer` 标记误判任务正在收尾。
- 修复统一会话展示中同一消息的多个文本块互相覆盖、工具前后回复顺序错乱的问题；重连时同步最新排队消息，避免待执行消息消失或已清空的队列重新出现。
- 修复统一会话投影遗漏 assistant Markdown HTML，导致绝对文件路径链接、加粗和列表显示为原始语法：首开、历史分页和实时增量现在统一生成安全 Markdown，保留文件预览所需的路径及行号，并按文本节点缓存渲染结果。
- 修复 Codex 新会话所选思考强度与实际 CLI session 不一致的问题：完整表单和紧凑表单统一使用模型支持的原生档位，同步提交与保存的强度；在线程创建、恢复和分支时就应用所选强度，避免初始化返回 CLI 默认值并覆盖后续请求，同时保留 `max` 与 `xhigh` 的独立展示。
- 修复 Codex 阶段性回复后最新工具流程消失的问题：独立历史读取进程会把仍在其他进程执行的轮次标成 `interrupted`，前端据此误丢弃后续实时消息。展示历史现在结合 Yep 的运行状态与原生结束时间校正最新未结束轮次，保留后续工具调用和结果，同时保持真实中断与旧轮次的去重行为。
- 修复会话基础信息等待历史页和工具详情加载完才显示的问题：新建会话立即展示所选模型、推理强度与 Fast/Standard，基础信息返回后立即同步运行状态；提前到达的实时配置会保留，历史刷新不再清空已知配置。Codex 的基础信息与历史接口统一补齐运行中模型和服务档位，并在 rollout 未记录档位时读取已保存的 Fast 设置。
- 修复 Codex 新建会话关闭 Fast 后，续聊、修改思考档位触发进程重建或恢复会话时丢失 `serviceTier`、重新继承 `priority` 的问题。Yep 现在持久化创建时的 Fast 选择，在续聊、恢复和编辑分支时重新传递；旧会话可沿用已知的运行中档位。
- 修复 Codex Bridge 把自动标题等 structured-output 辅助线程显示成第二个 `Untitled session` 的问题：Bridge 现在遵循 app-server 的 `thread.ephemeral` 标记，不再发布或持久化临时线程，并在 `thread/unsubscribe` 成功后解除连接归属；升级时会丢弃缺少 ephemeral 分类的旧版 Bridge 投影缓存，真实 Codex session 数据不受影响。
- 修复 Codex 活跃会话在中断一个以工具调用结尾的 turn、随后完成下一 turn 并重新连接后，旧 Bash 等工具被重复追加到最终回答下方的问题：轻量 display 现在保留 provider 原生 turn 状态，客户端以 completed、failed、interrupted 终态和跨 turn 顺序收口 replay，并让 `turn_complete` 参与持久化边界刷新，同时继续保留尚未落盘的 queued/steered 用户输入。
- 修复“全部会话”的移动端列表在默认“近 7 天”筛选下丢失旧置顶会话的问题：置顶项现在绕过普通会话的时间窗口，服务端补齐的所有置顶会话都会稳定排在当前筛选结果顶部；同时修复会话缺少 model/config 元数据时 provider 徽标只剩空边框的问题，此时移动端保留 Codex 等 provider 名称，已有 Yep 创建来源徽标继续正常展示。
- 修复 Android APK 无法下载会话生成文件的问题：文件查看器不再通过 WebView 不支持的弹窗发起下载，原生壳接管同一文档中的 HTTP(S) 下载，携带当前登录 Cookie 并保存到系统“下载”目录；Android 9 及以下按需申请旧版存储权限。
- 统一表单控件与页面正文的字体，新建会话的 Fast 开关与模型、思考模式选择器共用字号和字重，并对齐同页选项的底色、圆角和选中状态；修复移动端模型与思考模式仍挤在两列的问题。
- 修复 Yep 与飞书对 Codex 审批选项的语义不一致：`acceptForSession`、命令策略 amendment 和网络策略 amendment 现在共用同一判定，Yep 不再把“应用命令策略”误标为“本会话允许”并回传成可能退化为单次允许的 `approve_for_session`；飞书对 session grant 改用精确的 `approve_for_session`，策略 amendment 继续使用 `approve_always`。飞书审批卡同时补上“告诉 Codex 应该改做什么”表单，提交后通过中央 InteractionBroker 原子回传 `deny + feedback`，空反馈不会关闭审批；不具备后续消息队列的外部 bridge 请求不展示该入口。
- 修复桌面端右侧文件详情面板的源码内容不会随面板宽度自动换行的问题；高亮源码和纯文本 fallback 现在都会在面板内软换行，拖动分隔线会触发内容重新排版，不再只是改变固定宽代码块的可视区域，独立文件页仍保留传统横向滚动。
- 修复轻量 display 会话在运行中提问后，右侧「会话索引」的问题目录停在旧快照：新提问在 transcript 里可见，索引却仍只显示会话首个问题。问题目录只有两个来源——页面打开时拉取一次的 `display/questions` 快照，以及从当前实时消息实时推导的兜底；而 owned + live 的 display 会话在每个可读 assistant 边界都会跑一次「边界 flush」，重新拉取 display 页并把边界之前的实时消息裁掉（`setMessages(remaining)`），已落盘的提问就此从实时列表转移进投影。flush 只更新了 `displayPage`，没有同步问题索引，Inspector 又因为处于 `in-turn` 而推迟完整安全索引，于是新提问既不在实时消息里、也不在问题快照里，直到重开会话才出现。现在边界 flush 会把刷新后 display 页 turn 上的问题按 messageId 与 client/correlation 身份去重后并入问题索引（纯本地合并，不额外发请求）。
- 内嵌 runtime（默认部署形态）现在也把进程事件写入持久 journal，重连不再丢消息。`EmbeddedRuntimeController` 一直支持 `RuntimeEventStore`，但只有独立 runtime worker（`runtime/standalone.ts`）传了它，`createApp()` 里的内嵌实例没有，于是 `subscribeSession` 的 journal replay 永远是空数组，重连只能重放 `Process.getMessageHistory()` 保留的两个 15s bucket（约 15–30 秒）。移动端 shell 在 `document.hidden` 时会主动断开 session stream，息屏超过这个窗口产生的消息就只能靠重拉持久化快照补回。现在有 `dataDir` 时默认写入 `<dataDir>/runtime/events/`（与 standalone 共用同一存储及 10 MB 轮转 / 512 MB / 7 天预算），`YEP_RUNTIME_EVENT_JOURNAL=0` 可关闭；因为主服务会连续运行数周而 retention 原本只在启动时执行一次，新增了每小时的在线 prune。replay 受两条规则约束：（1）客户端带游标（`lastMessageId`）时从游标之后全量补发，无游标（首次订阅、切会话、App 重启）只回放最近 10 分钟——此时客户端刚从磁盘加载过完整 transcript，把整个进程生命周期重发一遍只会在穿透链路上白花几 MB（没有活进程的恢复分支保留全量回退，以免把已结束的 turn 变成不可恢复）；（2）对仍存活的进程不重放已 journal 的 `complete`/`error`，因为进程既然还在运行，这两类事件已经过期，而飞书 reply controller 这类消费方会把它们当作当前 turn 的终态。
- 修复用户消息在转录里被截断：只要输入文本自己包含 `User uploaded files:` 这一行，该行及其后的全部内容都会从气泡里消失。这个标记是 MessageQueue 追加附件清单时写的，并不是保留字，而展示侧的 `parseUploadedFiles()` 把「标记之后的一切」都当成清单，逐行解析，解析不出来的行直接丢弃。最典型的触发路径是会话菜单的「复制会话信息」：未命名会话的 `Title` 取自首条 prompt 的预览，如果那条 prompt 带过附件，预览里就带着（而且往往被截断的）清单标记，把它粘进另一个会话后，`Session ID`/`Provider`/`Project`/`Link` 以及用户真正写的正文全部只存在于 JSONL 里，界面上只剩一行 `Title:`。现在只把标记正下方连续、格式完整的清单行（`- 名称 (大小, mime): 路径`）当作元数据，标记下没有可解析行时按普通正文原样显示，一条消息里出现多段清单也分别处理，因此 MessageQueue 真正追加的尾部清单照旧被剥离成附件缩略图。同时让 `buildSessionInfoText()` 把 `Title` 压成单行（去掉清单、折叠换行、限长 200 字符），避免复制出来的信息块自己再破坏「一行一字段」的结构并把标记扩散到下一个会话。
- 修复 Pi/Kimi 会话在本机自己占用（`ownership.owner === "self"`）时 transcript 不再自动补齐，必须退出重进才能看到最新消息。轻量 display 模式下 `refreshLightweightDisplay()` 对 owned session 无条件丢弃未强制的刷新，而 Pi/Kimi 恰好是唯一依赖「整屏替换」收敛的两个 provider（持久化 entry id 与实时流 UUID 无法对齐），于是 `scheduleAuthoritativeSnapshotRefresh()` 和 `fetchPersistedSessionChanges()` 传下去的非强制刷新全部被吞掉，成为死路。只要实时流漏过消息就再也补不回来：embedded runtime 未接 eventStore，重连时的 journal replay 为空，只能重放 `Process.getMessageHistory()` 保留的两个 15s bucket（约 15–30 秒）；而移动端 shell 在 `document.hidden` 时会主动断开 session stream 和 activity bus，息屏或切后台超过 30 秒产生的消息就只存在于 JSONL 里。现在 turn settle 后的权威快照刷新与息屏恢复路径（`handleActivityReconnect`）对 owned Pi/Kimi 显式强制刷新 display 页，并沿用既有的有界重试窗口以防与落盘竞速；强制刷新会丢弃尚未持久化的 live tail，因此仍严格限制在 `processState === "idle"` 之后，并在新 turn 开始时取消尚未执行的刷新（避免刚发出的提问被空快照抹掉，下一次 settle 会重新排度）。同时让 owned Pi/Kimi 保留 focused session watch（其他 provider 维持原有「owned 不订阅」行为），在 activity 事件丢失时用文件写入作为兜底收敛信号。
- 修复裸链接在中文语境下识别过长（用户消息气泡与 Web Search 工具结果）：自动链接的 URL 字符类此前只以空白（或少量 ASCII 字符）结束，而中文写法常把全角标点或后续正文直接贴在 URL 后面（`https://api-testing.xaminim.com/，完成上线验收`），于是全角逗号和后面的汉字都被吃进 `href` 里；原有的尾部标点裁剪只处理「匹配串以标点结尾」，一旦标点后还有汉字就完全失效。现在两处共用 `lib/autolink.ts`：把 CJK 与全角/通用标点区段以及引号、尖括号、反引号视为 URL 边界，尾部裁剪改为循环处理句读标点和不成对的 `)]}`。Web Search 侧同时修正了反向问题：它的裸 URL 正则直接排除了 `)` 和 `]`，导致 `https://en.wikipedia.org/wiki/Foo_(bar)` 这类带成对括号的链接被截断，现在成对括号保留、只剔除多余的右括号。
- 修复 Pi 会话被中断或报错后，上下文用量圈掉到 0%（移动端表现为一个空圆环，因为 ≤420px 会隐藏数字标签）。Pi 在请求被中断或失败时仍会落一条 assistant entry，内容为空且 `usage` 全零（`stopReason: "aborted"/"error"`），而 JSONL 派生逻辑无条件取最后一条 assistant 的 `usage`，于是一条零值把上一轮的真实读数覆盖成 `{inputTokens: 0, percentage: 0}`；由于字段“有值”而不是缺失，客户端的两层兜底（缺失时回退 `context-status` 实时 SDK 值、`mergeSameSessionMetadata` 保留旧值）都不会触发，用量圈会一直空到下一次成功回复为止——同一时刻点开「上下文用量明细」却显示 50%，因为弹窗走的是实时 SDK 链路。现在按 Pi 自身的 `getLastAssistantUsageInfo()` 规则筛选可信 usage（排除 `aborted`/`error`，且 context token 必须大于 0），与 Codex reader 既有的 `inputTokens > 0` 守卫一致；`lastAssistant` 仍取字面最后一条，`lastTurnStatus`/`lastErrorMessage` 继续如实报告中断。全无可信 usage 时返回 `undefined` 而不是零值记录，让客户端兜底正常生效。本机 123 个 Pi session 中有 16 个当前处于该状态。
- 对齐 Pi 上下文用量口径：context fill 改用 Pi 自己的 `calculateContextTokens()`（provider 上报的 `totalTokens`，含 output），此前的 `input + cacheRead + cacheWrite` 会系统性低估；百分比与 Codex/Kimi/Gemini reader 一样在服务端取整，避免用量标签渲染出 `55.3906%`。零 usage 的中断轮次不再计入累计 token 统计的轮数。
- 上下文用量明细弹窗的百分比最多保留一位小数（Pi 转发的是原始浮点，此前显示为 `50.2158%`），并在 provider 未提供分类明细时不再渲染空的「分类」区块。
- `SessionIndexService` 持久索引 schema 升到 v13，退退旧的 Pi 上下文用量读数。索引条目只按文件 size + mtime 校验，所以一个不会再变动的 session 会永远沿用当时派生的摘要：修了 reader 之后，会话详情页已经正确，但列表页仍然从索引里读出那条 `{inputTokens: 0, percentage: 0}`。`CachedSessionSummary.contextUsage` 的类型同时从 `{inputTokens, percentage}` 改回完整的 `ContextUsage`，与实际写入磁盘的内容一致。
- 修复 Codex 会话中 WebSearch 工具组一直显示为“运行中”（转圈）且永远无法收拢：Codex app-server 语义历史投影用 `results !== null` 判定 web search 是否完成，但托管 `web_search_call`（`search`/`open_page`/`find_in_page`）在 Codex 侧一律映射为 `results: None`，只有 web-search 扩展的独立搜索才会带结构化结果，导致这些工具调用永远拿不到 `tool_result`，工具组状态被算成 `running`。现在完成状态改由 web search 结束负载本身判定（`results`、`action` 或非空 `query` 任一存在即为完成，只有 begin 占位符仍保持进行中），结果文本按动作生成可读摘要，并附带 `codexActionLabel`/`codexAction` 供 WebSearch renderer 展示，与 JSONL 归一化路径保持一致。
- 修复 Codex 会话中同一张上传图片在用户消息里显示两个附件标识：轻量 display 投影会剥掉 `input_image` 的内联 `image_url`/mime，只留下 `deferred` 占位，客户端因该占位没有预览数据而无法把它并入文本中列出的托管附件，于是额外渲染出 `pasted-image-1.*`。现在没有任何文件名信息的 Codex 内联图片占位会直接并入同条消息里的图片附件，不再重复显示。
- 修复 Pi 运行中会话在离开再返回（或 WebSocket 重连）后，用户提问在时间线和会话索引中重复展示的问题。根因是 Pi 以自己的 entry id 持久化提问、不会记录 Yep 的 client UUID，实时流里的乐观用户消息与 session 文件里的那条无法按身份对应；轻量 display 首开路径既匹配不到 `clientUserMessageId`，也没有已持久化时间水位，服务端重放的乐观消息就被当作新消息追加。现在 Pi provider 在收到提问的 `message_end` 后通过 RPC `get_entries`（以上次 leaf 为 `since` 游标，只传增量）取回刚追加的 entry id，并以该 id 重新发出用户消息，同时用 `supersedesMessageId` 指明它替换的乐观行；Process 历史与客户端都原地替换乐观行而不是追加，display 路径按 `question.messageId` 直接识别。这也让运行中的提问立刻拥有真实 entry id，无需刷新即可作为 Pi 原生分支/编辑锚点。作为兜底，display 路径还会用 display 页与已恢复 live tail 的时间戳初始化水位，并对重放/乐观提问按文本加 15s 时间窗做语义匹配。
- 修复 Codex 会话在切换 reasoning effort 并重启 app-server 后只展示首轮历史：本地 transport 关闭现在会等待旧子进程真正退出后才允许 Supervisor 恢复同一 thread，避免新旧 rollout writer 在交接窗口写出重复 ordinal；轻量 `display`/`display/questions` 也会把“无下一页但少于完整 rollout 问题索引”的原生投影视为不完整并自动回退 JSONL，因此已有损坏的 thread-history SQLite 投影无需改写原始会话即可恢复全部展示。
- 修复语义化轻量历史把 assistant 文本降级为纯文本的问题：display 投影现在只为实际可见的 assistant 文本补充与旧历史路径一致的安全 Markdown HTML，恢复本地文档跳链、右侧文件预览、列表、行内代码和代码块，同时继续保持工具正文按需加载。
- 修复 Codex 会话打开 Session Inspector 时偶发“无法加载会话索引”：完整 Files/Checks/plan/goal/subagent 索引需要跨多页组合 app-server turns/items，活跃 turn 的投影并非原子快照，旧实现会在写入期间继续扫描并把中途 parity 变化统一显示成 stale 错误；即使进入 idle，较早页面只要含本地图片/音频等严格 transcript 必须回退的 item，source-locked app-server cursor 也会被误报为 stale。Inspector 现在在 `in-turn` 阶段保留轻量 display、问题目录和实时尾部，取消已开始的全量索引 generation，并在本轮结束后自动补齐；body-free projection 意图会传入 history reader，媒体和无专用 renderer 的 native item 只在该安全索引内降为 deferred/opaque 占位，随后由 Inspector 投影移除正文，普通 canonical transcript 仍保持 strict parity。等待期间显示明确的延迟状态，稳定状态下的真实失败仍保留错误与手动重试入口。
- 修复仍会绕过完整 renderer augmentation 的四条消息出口：轻量 display 现在只对用户实际展开或 active live-tail 恢复的工具详情页生成 Edit/Write/Read/Markdown 增强，完成的子智能体详情、session 文件落盘前的进程快照及无 live Process 的离线 durable replay 也复用同一增强语义；Codex `FileChange` 在这些路径中不再只剩文件名和 `Patch preview unavailable`，同时不对隐藏 turn 预计算 diff。
- 修复轻量 Session 页面把右侧会话索引误改成手动加载、且失败时复用“工具详情”错误并吞掉真实异常的问题：索引现在随可见 Inspector 自动加载，桌面和移动端默认都能展示文件、检查、计划、Goal 与子智能体；安全索引不会覆盖实时尾部，分支切换通过加载代际隔离旧响应；Codex 活跃会话分页期间发生 revision 变化时会从第一页重试完整快照，持续失败会记录原始错误并提供单独的“会话索引”重试入口。SessionIndex 提升到 v12，确保旧的有界 Codex 问题缓存会重建 coverage，而不是把截断结果误报为 complete。
- 恢复 Codex 原生编辑 fork 的单卡片分支体验：服务端结合 app-server `forkedFromId`、Yep fork sidecar 和完整 `thread/items/list` 构建 provider-neutral branch graph，并在创建子 thread 时持久化被编辑的精确 user-message ID；同一 turn 内连续 steer 出来的多个用户问题不再把切换器错误挂到该 turn 的第一问，真正的原问题与替换问题共享同一逻辑 parent。跨-session 编辑导航会主动轮询新分支落盘，无需重新进入；共同前缀继续使用稳定 native item identity，React 只替换分叉后的后缀。fork family 在侧边栏仍折叠为一个卡片并继承根 session 标题，切换 `b1 / b2` 不再把卡片/页头改成新 prompt。
- 修复晚进入运行中会话时 Codex `FileChange` 只显示文件名和 `Patch preview unavailable`：durable journal replay、Process 短期 replay 与后续实时消息现在共用同一个有序 augmentation 队列，历史 Edit 在发送前同样生成 `_rawPatch`、`_structuredPatch` 和 diff HTML，同时 replay 不再被误送入流式 Markdown coordinator。
- 修复 Codex paginated 编辑 fork 在继承历史含本地图片、`imageView` 或未来未知 ThreadItem 时轻量 display 只剩新问题的问题：app-server semantic 投影现在把用户媒体降为 deferred 占位，复用既有 `ViewImage` 工具表示，并把无法完整展开的 native item 收敛为不含原始 payload 的安全摘要；不再因单个媒体/未知 item 整页退回只包含子 rollout 的 JSONL reader。完整 canonical transcript 仍保留严格 parity fallback，fork 的父历史继续由原生 thread-store lineage 提供。
- 修复运行中 Codex session 在轻量 display 历史与实时消息交汇时重复显示当前用户问题或 assistant 进度文本：用户输入同时识别旧 `user_message.client_id` 与当前 `item_completed(UserMessage).client_id`，assistant 文本保留原生 item correlation identity；display、独立问题目录和客户端实时尾部现在按稳定身份接管。运行中重载、持久化延迟或 WebSocket 回放不再把同一行显示两次，用户刻意连续发送的相同文本及不同原生 assistant item 仍分别保留。
- 修复轻量 session display 在首开或重连回放时把已闭合的 Codex 工具行追加到 `final_answer` 之后：display 已持有的 assistant 边界现在会清理同一 turn 的 raw 前缀，包含 final 的 closed turn 也会拒绝迟到的 tool replay；下一 turn 的实时工具仍正常保留。
- 修复部分 Codex session 冷打开后不显示上下文用量：app-server 的轻量 `Thread`/catalog 摘要不包含 token usage，客户端现在会在 metadata 缺失时立即通过专用 `context-status` 路径从共享 SessionIndex/rollout 摘要补齐，并在首次尚未持久化时做一次延迟重试；较晚返回的持久化值不会覆盖更新的实时 usage，live session 收拢到 display 历史时也会保留已知用量。原始 `token_count` 没有 `info` 或有效 input token 的会话仍保持隐藏。
- 修复运行中打开的 session 在 turn 完成后仍永久停留在 legacy 工具明细的问题：客户端现在保留 active/external 的实时逐条 renderer，在 ownership 变为 `none` 且进程进入 idle 后原子切换到轻量 display/questions；切换前后各确认一次 ownership，避免会话在请求途中恢复时误清空实时消息，display 不可用或显式 `?history=legacy` 时继续保留 legacy 内容。
- 修复 generic Codex 轻量 session 中工具组首次展开即返回 409 stale：不透明 `detailRef` 现在绑定 reader-native rollout revision，详情读取用同一 revision 校验并重建 locator，兼容带原生 `turn_id`、因 legacy cursor fallback 而不再返回 pagination metadata 的 Codex 历史。
- 修复轻量 session display 在真实长问题上返回 500：问题摘要现在把省略号计入 140 字符上限，并在 API 边界重新压缩旧 session index 中可能超限的历史摘要，兼容升级前已持久化的数据。
- 修复 Codex paginated session 在恢复、bridge active-turn rejoin、编辑分支和 steer 竞态中请求完整历史的问题：lifecycle 请求改用 `excludeTurns`，bridge 通过原生 `initialTurnsPage` 原子取得 live turn，edit/fork 只分页读取尾部 boundary，且仅对已确认的 legacy history 保留一次受控 full-read fallback；app-server 的 `deprecationNotice` 现在只进入有界去重诊断，不再显示为用户 transcript warning。
- 修复飞书通道误用启动 shell 遗留代理的问题：账号新增 `proxyMode`，`auto` 默认让国内 Feishu 直连、国际 Lark 的 OpenAPI 与 WebSocket endpoint discovery 继承环境代理，`direct` / `environment` 可按账号覆盖；直连使用与 SDK 全局实例隔离的 HTTP wrapper，不再修改 Lark SDK 的全局 Axios 配置。这样本地 `HTTP_PROXY`、`HTTPS_PROXY` 或 `ALL_PROXY` 指向的代理关闭后，Feishu 机器人身份校验不会持续报 `BOT_IDENTITY_FAILED`，依赖代理的 Lark 账号也不受影响；失败日志只记录脱敏的网络错误码、HTTP 状态和实际绕过标记，不记录代理地址、凭据或请求体。
- 修复“全部会话”仍只按时间排列、没有体现置顶优先级的问题：当前筛选范围内的置顶会话现在统一排在普通会话之前，两组内部继续按最近更新时间排序；接口会补齐落在普通首屏之外的置顶项，并用补齐前的时间页边界继续分页，避免“加载更多”漏掉中间会话。
- 修复 Codex 新会话在实时回显与 rollout 刷新交汇时偶发重复显示用户消息的问题：保留 Codex 原生 `user_message.client_id`，并让 Process 回显、rollout normalization、canonical overlay 与 app-server history 统一发布同一个用户消息 correlation identity；附件的 `<image>`/`input_image` 表示差异和落盘延迟不再参与消息身份判断。
- 修复 Kimi ACP 会话的标题与工具展示兼容性：隐藏 reminder 不再污染自动标题并会定向刷新旧索引；`ReadMediaFile` 的图片/视频结果以有界摘要和可用预览展示，不再变成 `""` 或重复传输 base64；`Write` 等工具在流式参数尚未补齐时安全等待，单个 renderer 异常只降级对应工具行；全局错误页仅在两端 buildId 确实不一致时提示版本问题。
- 修复侧边栏项目收起后置顶会话仍显示的问题；置顶会话随项目统一折叠，重新展开后仍优先显示。
- Channel-created Codex sessions (e.g. the Feishu bot) now start on the model source that owns the requested slug: `resolveCodexModelProviderForStart` falls back to `findModelSource(model)` before the built-in `openai` source, mirroring the resume path. Previously a managed model such as `deepseek-v4-flash` configured as a Feishu account `defaultModel` was launched with `model_provider="openai"` and failed upstream, because only the browser new-session form sends an explicit `codexModelProvider`
- Keep Pi transcripts ordered across reconnects by treating persisted Pi history as an authoritative snapshot instead of incrementally merging native entry IDs with unrelated live UUIDs, and defer that replacement until an owned turn is idle. Pi session discovery now shares one provider-wide file catalog, unchanged parsed sessions survive unrelated file changes without periodic forced reparsing, summary/detail reads share the normal media-deferred snapshot, and project reader aliases reuse the same cache instead of scanning the full Pi tree independently.
- Keep file-change paths intact across live events, app-server history, canonical journal replay and JSONL normalization. Original POSIX/Windows paths and patch content remain visible; exact per-tool-call fingerprints recover paths from older masked journals when the original rollout still exists.
- Fix Codex session fast-path correctness without expanding storage/provider architecture: app-server history now uses direction- and session-locked opaque cursors with symmetric older/newer pagination and inclusive-anchor de-duplication; provider-supplied reasoning and original structured path fields remain visible in REST payloads, real base64 image-generation/local-media pages use typed rollout fallback, and large command/MCP payloads are not copied into native envelopes. The catalog explicitly includes `cli`/`vscode`/`exec`/`appServer`, retains manifest-confirmed rows across TTL refreshes, removes invalidated manifest-only rows before recomposition, and supplies cheap metadata/mixed-provider routing. The client snapshot LRU uses bounded structural estimates and reference-preserving merges instead of serializing multi-megabyte payloads on the main thread.
- Keep canonical event-journal retention chronological when multiple rotations happen in the same millisecond. Segment names use a numeric collision suffix, but lexicographic sorting placed `-2` before the unsuffixed first segment and could prune a newer segment while retaining an older one, turning expected prefix loss into a silent interior gap.
- Restore Codex input namespaces and native context compaction in Web sessions. Codex CLI controls now complete under `/` while `$` lists active app-server skills and sends selected mentions as structured skill inputs; a bare `/compact` is intercepted before message submission and invokes `thread/compact/start`, automatically resuming an inactive stored thread without injecting a model turn first, while `/compact ...` is rejected with an explicit no-arguments message instead of becoming a normal model turn that only claims to preserve context.
- Make the file viewer's copy button work on plain HTTP and restricted WebViews by using the shared clipboard fallback, and show visible feedback when every copy method fails.
- Preserve local filesystem paths that Codex intentionally includes in user-visible agent replies, including canonical agent-message deltas/snapshots and recovered Feishu card deliveries. Feishu cards now render local Markdown link destinations as readable path text instead of replacing them with a local-path placeholder that CardKit could surface as “地址已隐藏”; secret-shaped values and structured tool/runtime path fields remain redacted or fingerprinted.
- Select the pinned Node runtime by PATH order instead of trusting `nvm use`, so `scripts/deploy.sh` stops aborting with "NVM selected v25.9.0, but .nvmrc requires v22.22.2" on a machine that also has a Homebrew Node. `nvm use` only prepends its bin directory when PATH holds no NVM entry; when one is already present it rewrites that entry **in place**, so any Node earlier on PATH keeps winning while NVM still reports success and prints "Now using node v22.22.2". A `~/.zshrc` that loads NVM and then prepends more directories produces exactly that shape — reproduced on this machine, where `nvm use 22` leaves the NVM bin at position 26 and `command -v node` resolves to `/opt/homebrew/bin/node`. The deploy guard was therefore correct to refuse, but its remediation could never succeed. `ensure_project_node` now resolves the pinned version's bin directory itself (directly when the exact version is installed, through `nvm which` only for an alias or partial pin), moves it to the front of PATH, clears Bash's command hash, and verifies against the resolved binary rather than the literal `.nvmrc` string — which also fixes an alias pin such as `22` failing its own version check. The failure message now names the binary that won so a remaining PATH problem is self-diagnosing. The Corepack pnpm shim is unaffected: `ensure_pnpm` re-prepends it afterwards in every caller.
- Track Pi session activity from the session-specific JSONL tail, including Pi sessions driven by an in-process host. A trailing user prompt, tool result, or non-terminal assistant stop keeps the session running even when no standalone `pi` process exists; a terminal assistant stop now marks that session finished even if an unrelated or idle Pi CLI remains in the same project. Tail reads start at 256 KiB and expand backwards only when needed, so oversized image/reasoning/tool-result records no longer hide the real terminal entry. Periodic validation still expires unfinished log-only evidence after five minutes without a write, preventing a crashed host from leaving ownership stuck forever. External status events now carry the proven `in-turn` activity, persisted `lastTurnStatus`/errors travel on `session-updated`, and old Pi summary-index rows missing those fields are rebuilt once instead of hiding the status until another file change.
- Report a Pi turn that stopped mid tool call as interrupted rather than completed. `lastTurnStatus` treated the presence of any last assistant message as a completed turn, but Pi ends a turn only on a terminal stop reason: `toolUse`, `pending` and `deferred` all mean the agent still owed work. A session killed while a tool was running — the common shape for an interrupted Pi session, since its log ends on the tool call or its result — was therefore shown as having finished normally. Trailing tool results are now tracked as their own tail marker instead of being invisible to the derivation.
- Stop the external-provider process probe from spawning a `lsof` storm that starved the whole server. Each tracked external session revalidates its liveness on a 3 s timer, and the shared process snapshot resolved one working directory per candidate process with one sequential `lsof` each behind a 1 s TTL and no in-flight sharing. Once a sweep took longer than the TTL — ~50 candidates on this machine, one spawn each — every concurrent caller started its own full sweep and the misses fed each other: measured on a live 8022 install at roughly **1000 `lsof` spawns per second**, with 81% of main-thread samples inside `posix_spawn`, a permanent 20–30% CPU floor, and a backlog of unreaped children. The user-visible effect was server-wide, not provider-specific: `/api/version` degraded from 10 ms to 1.7 s, a 3.4 KB Pi session response took 1.6–14 s, and `/api/recents` hit a 60 s timeout. A sweep now shares its in-flight build across callers, serves the previous snapshot while a refresh runs, resolves every unknown pid through a single batched `lsof -a -p <pid,...> -d cwd -Fpn` (chunked, tolerating the non-zero exit lsof returns for pids it cannot open), and memoizes pid+command→cwd so a refresh usually spawns nothing beyond `ps`. A full real sweep now costs 2 spawns and ~80 ms instead of ~50 spawns and over a second.
- Preserve Codex agent-message deltas as the shared lossless SDK stream so bridge-owned turns continue updating Feishu/Lark cards in real time, while provider canonical ingress, native item attribution, generated-artifact provenance, and broker-owned approval resolution remain authoritative.
- Bound Codex rollout session loading before normalization. Summary, agent-mapping, and paginated detail reads now stream one UTF-8 JSONL line at a time with byte/line budgets, weighted admission, stable byte-offset cursors and file revisions, bounded page projection, and explicit fallback for rollback histories that still require the legacy branch reducer. Large rollouts no longer materialize the full file, `split("\\n")`, and complete parsed-entry array on the normal summary/detail path; canonical journal overlay is conservatively skipped for rollouts above the 64 MiB safety threshold (configurable via `YEP_CODEX_CANONICAL_MAX_ROLLOUT_BYTES`), and cold journals above the 512 MiB admission budget (configurable via `YEP_CODEX_EVENT_STORE_ADMISSION_BYTES`) are rejected before hydration. Codex clone/fork copies use the same bounded decoder instead of materializing the source text.

## [2026.8.5] - 2026-08-18

### Added
- Pi can serve models from multiple provider-neutral LLM gateway channels at once. Extra channels come from `YEP_LLM_GATEWAYS`; catalogs are fetched concurrently, non-default channel models are namespaced, ambiguous slash-qualified IDs remain tied to their source channel, and each generated Pi provider receives only its own credential and protocol metadata. Existing bare default-channel model IDs remain stable for resume compatibility, failed catalogs keep their last successful snapshot, and the reader restores channel namespaces from Pi persisted provider IDs.

### Changed
- Retire the OpenCode provider and its 4520/4521 bridge integration from the live product, API, client, bundle, and deployment paths. Yep leaves the user's OpenCode database and sessions untouched; existing operators must explicitly remove the old LaunchAgent and forwarder plugin after deploying the retired build. SQLite, gateway, and edit-fork helpers still used by Pi or ZCode move to provider-neutral modules, while persisted legacy `opencode` metadata is tolerated and ignored instead of reactivating the provider.
- Offer only a curated set of current models in Pi's picker. Aggregator gateways list their whole historic catalog, so two gateways produced 63 entries — a dozen superseded Claude snapshots (`claude-opus-4-5-20251101`, `claude-haiku-4-5-20251001-thinking`), ten Gemini variants, families nobody drives this agent with, and endpoints that are not chat at all (`gemini-embedding-001`, `gpt-image-2`). The catalog Pi advertises is now an allowlist of newest-release prefixes — Claude Opus 4.8/5 and Fable 5, GPT 5.6+, GLM 5.2, Kimi K3, MiniMax M3, DeepSeek V4 — which on this machine's two gateways yields 16 entries instead of 63. An allowlist rather than a deny list because these catalogs keep growing: a new dated Claude snapshot or Gemini preview must not silently reappear. `YEP_LLM_GATEWAY_MODELS` replaces the prefix list and an empty value offers everything the gateway reports. Filtering is display-only: session start, the generated Pi provider catalog and mid-session routing all read the unfiltered list, so a session already pinned to an omitted model still resumes and still runs — tying visibility to routability would have silently broken exactly those sessions, so a test pins it
- Consolidate LLM gateway credentials, channel parsing, model catalogs, protocol normalization, headers, model visibility and default limits under provider-neutral shared/server modules. Pi, session-title generation, the gateway benchmark and LaunchAgent configuration now use `YEP_LLM_GATEWAY_*`/`YEP_LLM_GATEWAYS`; provider-owned bridge wrappers and runtime coupling were removed.

### Fixed
- Keep Pi multi-gateway routes tied to the source catalog instead of reparsing the slash-qualified display id. Gateway-native ids may contain slashes, so a default model such as `openai/gpt-5` has the same Yep-facing id as `gpt-5` on an extra channel named `openai`; reparsing that string silently moved the default model onto the extra gateway. Catalog assembly now retains `(channel, bareModelId)` as route metadata, keeps the first source (the default channel is ordered first), warns and omits an ambiguous duplicate, and uses only the retained source for startup and `set_model`. The LaunchAgent installer also carries every valid key variable referenced by `YEP_LLM_GATEWAYS` into the server plist, and preserves a set-but-empty `YEP_LLM_GATEWAY_MODELS`, so deployed processes honor the same arbitrary `apiKeyEnv` and “show all models” configuration as direct server runs
- Make Pi's plan mode the strict approval gate its UI describes. Pi has no native plan prompt or plan lifecycle, but the shared Yep policy still inherited Claude's special auto-approval for `Write` calls under `.claude/plans/`, contradicting the promise that every Pi write asks. The exception is now disabled for Pi while remaining available to providers that actually save native plans there
- Stop the session-index concurrency cap from blocking the request path. Capping full validations at one removed the concurrency storm but replaced it with head-of-line blocking, and separating queue wait from scan duration made the trade measurable: on a live server the actual scan work has a p50 of **20 ms** while queue waits reached **8291 ms**, including a scope that waited 8.3 s to perform 40 ms of work behind a single 5 s Kimi scan. Aggregate scan occupancy was 4.3% of wall time while queueing accounted for 35% — and because full validation runs on the request path, those waits were user-visible latency, not background cost. The cap now shapes rather than gates. A scope whose previous scan finished within `fullValidationFastPathMs` (default 50) skips the queue, because the queue exists to keep several heavy scans off the event loop and a 20 ms scan is not one of those; a scope with no history still queues, since its cost is unknown. Anyone who does queue gives up after `fullValidationMaxQueueWaitMs` (default 1000) and runs anyway, so no request is starved behind the slowest scan in the system. Both escapes admit extra concurrency deliberately, which is still strictly bounded compared with the unlimited concurrency that existed before the cap. `getDebugStats()` reports `fullValidationQueueBypasses` and the log line marks bypassed passes, so a cap that has stopped shaping anything is visible rather than assumed
- Separate full-validation queue wait from scan duration in the session-index metric, and log the scope the throttle actually keys on. Serializing full validations moved wall time out of the work and into a queue, but `recordCallStats` measured from the start of the request, so a scope that waited for another scope's scan and then worked for 380 ms was recorded as one long scan. That made the pile-up fix read as a regression — observed on a live server as p50 rising from 379 ms to 1492 ms with a 26.8 s maximum — while hiding both the real per-scan cost and the real contention. `durationMs` is now the scan itself, `queueWaitMs` is reported beside it (and triggers the slow-path log on its own), and `getDebugStats()` exposes `fullValidationQueueWaitMs` plus its per-scan mean. The log line also gained `scope=`: throttling and slot admission are keyed by index scope while many scopes share one directory, so log lines that looked like a broken throttle — six directories all showing a 0-second minimum interval — were simply different scopes sharing a directory, and the old line could not tell them apart
- Budget the canonical Codex overlay's own work instead of the journal load that precedes it. The 2 s clock started when the canonical phase began, so journal selection and replay were charged to it — and journal replay is an uninterruptible cold-load cost, measured at 3371 ms for the provider journal and 3419 ms for the bridge journal on a live install. The result was that the first canonical request after every restart was denied its overlay because *loading* was slow rather than because projecting was: production logs show exactly one such fallback ~17 s after each of the last three restarts, with `journalReplayMs` alone exceeding the whole allowance. The clock now starts once the journal is in memory, so the budget bounds the work it can actually influence. The generated-artifact scan stays inside the window on purpose, because it walks every replayed event and is precisely the kind of post-load work that needs bounding. A request may therefore now take a cold replay plus up to the budget, rather than being cut short at the budget with nothing to show for it; the replay cost is one-time per store per process (~96 ms once warm) and is still reported as `journalReplayMs`, alongside the new `budgetMs`, so a slow load stays visible instead of being hidden behind a generic timeout. The budget is injectable through `SessionsDeps.canonicalOverlayBudgetMs` (default unchanged at 2000 ms) so the boundary is testable without sleeping for the production value
- Select the freshest canonical Codex journal instead of the first one that happens to hold the session. Provider and bridge journals are independently sequenced, and source selection returned the first source containing any event for the session — which silently preferred a stale journal. Measured on a live install, one session existed in both: the provider journal ended at 2026-08-16T05:09:30Z while the bridge journal ended at 2026-08-16T18:18:37Z, so because provider came first, every canonical projection of that session was **13.2 hours behind what had actually been recorded**, with nothing in the response or the logs to indicate it. Journals are still never merged — their sequence spaces are independent, so one is chosen whole — and ties keep the previous positional precedence, so single-journal installs behave exactly as before. Freshest wins because the overlay exists to enrich the rows the client is looking at, which are the recent ones, and because full history comes from the legacy rollout rather than from this journal. Comparison uses `receivedAtMs`, the one timestamp our own ingress sets on both the provider and the bridge path, so the ranking stays on a single clock; a journal whose events carry no usable timestamp is treated as "unknown freshness" rather than "empty" so its canonical data is never dropped. Cost: every source is now probed instead of stopping at the first hit, via a new O(1) `latestEventAtMs` on the store, so only the winning journal is replayed. That does force a cold load of journals positional precedence might have skipped, which is accepted because a mixed workload loads them all anyway. Verified against the real journals: the selector now picks the bridge journal for that session, and the same session turns out to hold 405,157 bridge events rather than the 144,029 the stale journal exposed
- Report canonical Codex journal pruning instead of losing history silently. The durable event store keeps 3 closed segments of 256 MiB each, so on a live install — measured at one rotation per ~17 h — roughly 2.9 days of history is retained and everything older is deleted. Nothing noticed: rotated events stay in the in-memory indexes for the life of the process (deliberately, so replay and per-session sequences stay continuous), so the loss only materializes after a restart, and no layer checked for it. `matchesReplaySnapshot` only compares a cached projection against the replay, so an incomplete replay validates cleanly against an equally incomplete cache, and the reducer folds a partial history without complaint. Pruning now reports which sessions each deleted segment held and how many events it took from each, described from bookkeeping captured at load time and carried across the rotation rename rather than by re-reading a 256 MiB file that is being deleted for being large. A cold load additionally reports sessions whose surviving journal no longer starts at sequence 1 — per-session sequences are dense and start at 1, so the first surviving sequence is exactly the count of deleted leading events — which is the signal a restarted process previously had no way to produce. A session whose events were removed entirely still cannot be detected, because sequence assignment restarts at 1 once nothing survives; that case makes a session vanish rather than render a truncated history, and the code says so. Verified against both production journals (provider and bridge, ~740 MB and ~700 MB): no gaps, which is the correct answer because segment pruning has not fired yet on that install — the instrumentation is in place before the first deletion rather than after it
- Stop the canonical Codex overlay from disabling itself on long sessions. `DEFAULT_MAX_REFRESH_EVENTS = 100_000` has been there since the first event-spine commit with no comment or measurement behind it, and it rejected the whole overlay on *total journal size*. Measured on a production journal (144,029 events for one session, 10,494 legacy rows) the overlay is linear at 35-47 us/event with no knee anywhere near the constant, and the two regimes differ by two orders of magnitude: a windowed request costs 139 ms while an unwindowed one costs 6.8 s. The projection cache does not close that gap because it memoizes the reduce, not the candidate build and legacy matching (warm 6.7 s vs cold 7.0 s). The ceiling now applies only to the unwindowed regime, so the windowed request the client actually makes is served canonically instead of silently falling back to legacy normalization on every single request — 692 of the 705 fallbacks in one day of logs were this session. The check also moved ahead of the generated-artifact scan, which walks every replayed event: an out-of-bounds session used to pay for that scan and have the result discarded by the next statement (25-39 ms warm, ~1 s on a cold store, per request). `CodexProjectionCache` no longer evicts the entry the current `apply` call is using: a session whose own projection exceeded `maxTotalEvents` used to evict *itself* on the way out, leaving an empty cache, so exactly the sessions that need the incremental projection were guaranteed never to have it (`cache.size === 0` and a full ~8 s cold projection on every request for that same session). Finally, the fallback log now records `outcome`, `errorName`, `errorMessage` and `journalReplayMs`: it previously reported neither the error name nor its message, so a hard event-limit rejection appeared as `budgetExceeded: false` with an unexplained duration, and a known bound now logs at debug instead of warning once per request
- Send the adaptive thinking payload for Claude models Yep registers with Pi. Pi's `anthropic-messages` client only emits `thinking: { type: "adaptive" }` + `output_config.effort` when the model carries `compat.forceAdaptiveThinking`, which its generated catalog sets but a dynamically registered gateway model does not, so Yep's Pi sessions sent the legacy `thinking: { type: "enabled", budget_tokens }` shape and current releases rejected the whole turn with `400 "thinking.type.enabled" is not supported for this model`. Reproduced live on `aitl/claude-opus-5` at effort `high`. Registered models now carry the traits upstream derives from the model id (`references/pi/packages/ai/scripts/generate-models.ts`): adaptive thinking for Opus 4.6/4.7/4.8/5, Sonnet 4.6/5 and Fable 5; `supportsTemperature: false` for Opus 4.7/4.8/5, which reject it; the adaptive effort maps (`max` on every adaptive model, `xhigh` only where Anthropic offers it); and Fable 5's `off: null`, without which Pi would send `thinking: { type: "disabled" }` to a model that cannot disable thinking. Older Claude snapshots and non-Claude models keep budget-based thinking, so no other request shape changes
- Give Pi its own permission-mode copy and enforcement semantics. Pi has no native permission policy, so Yep applies its mode policy to canonicalized Pi tool names; plan mode is a stricter approval gate rather than a provider plan prompt, and writes or commands remain behind approval.
- Stop the transcript from swallowing everything above a selection while the user copies. Selecting text in a long session and then scrolling up crossed the 200px auto-load threshold, and the prepended chunk changed the React key of the turn at the top of the window (`turn-<first render item id>`), so React unmounted that whole subtree — measured in headless Chrome on a 466-message session: exactly one existing `.assistant-turn` removed, the selection collapsing to `anchorNode = .message-list, anchorOffset = 1`, and the next mouse move producing a 442-character selection of content the user never touched (`MessageActions`/`Cmd+C` then copy exactly that). Turn keys now come from a sticky registry (render-item id → turn key, reset per session/branch, pruned when items leave the window), so a turn that gains items at its head keeps its identity and its DOM; auto-pagination is additionally deferred while a mouse/pen drag or a live selection intersects the list, and retried on pointer release or once the selection clears (touch is excluded because a touch scroll always holds a pointer down). The load-older scroll compensation also never ran: it measured `scrollHeight` two animation frames after a fire-and-forget async request, i.e. before the data landed, so the delta was always ~0 — measured effect was ~19,900px of content inserted above the viewport with `scrollTop` unchanged (a tracked row moved from `top: 2482` to `top: 22464`). The correction now runs in the layout effect of the commit that adds the rows, with a follow-up frame for late layout
- Stop two remaining transcript remounts from dropping a live text selection, both found while verifying the fix above against a real 466-message session. (1) A load-older round that pushes a transcript past the 80-row virtualization threshold used to switch modes mid-selection, which remounts every row; virtualization now keeps whatever mode it is already in for as long as a selection intersects the list (the same reason `focusBranchId`/`targetMessageId` already suppress it). (2) `TextBlock` rendered server markdown through `dangerouslySetInnerHTML`, and a prepend commit re-applies that prop with a *byte-identical* string (measured by trapping the `innerHTML` setter: two applications, `pairIdentical: true`, 4078 chars each), which recreates every node inside the block and therefore the selection's anchor. The HTML is now written imperatively in a layout effect that skips re-applying identical content to the same host node. Measured on the explicit "Load older messages" path while holding a selection: five consecutive rounds grow the list 28 → 82 rows with zero row removals, the selection survives all of them, and `Cmd+C` yields exactly the selected text (before: the selection was gone after the first round)

## [2026.8.4] - 2026-08-17

### Added
- Compress `/api/*` responses with gzip. Session payloads are dominated by server-rendered augment output — on a measured 1.72 MB pi session response, `_highlightedContentHtml` alone was 1.49 MB (73%) — and that HTML is highly redundant, so nothing was gaining from being sent verbatim over a link. Measured after the change: a pi session response 385,685 → 119,494 bytes (3.2:1) and the 188 MB Codex session's window 801,475 → 158,028 bytes (5.1:1); an earlier 1.72 MB body compressed 7.2:1, which over the throttled remote tunnel is the difference between ~112 s and ~16 s of transfer. Streaming is unaffected: `text/event-stream` is excluded from Hono's compressible-type allowlist *and* `streamSSE` sets `Transfer-Encoding`, which the middleware also skips — verified live, an SSE response still arrives as plaintext with no `Content-Encoding`. Binary downloads (APK, images) are skipped by content type. One accepted wart: Hono can only honour its size threshold when the handler declared a `Content-Length`, which `c.json()` does not, so small JSON responses are compressed too; that costs a few bytes and a little CPU on polling endpoints and was preferred over replacing well-tested middleware with a bespoke one
- Partial-read parity tests for Codex rollouts (`codex-partial-read-parity.test.ts`), gating the tail-read work: the window produced by parsing a whole rollout and the window produced by parsing only its tail must be deep-equal, including ids. The suite also pins the boundary where tail reads are unsafe — `codexRolloutSupportsTailRead` returns false for rollouts containing `thread_rolled_back` markers, because such a marker drops the user turns *preceding* it and a tail read cannot see them, so the marker silently does nothing and the window keeps history a full read discards. That is a semantic divergence no id scheme can repair, so those rollouts must be read in full

### Changed
- Throttle and serialize session-index full validations. Watcher events for every provider except Claude cannot tell which project scope owns the changed file, so `handleFileChange` marks *all* of that provider's loaded scopes dirty — and a dirty directory bypassed the existing 30 s full-validation interval entirely. With a shared backing store (OpenCode keeps one sqlite file for every project) a single write therefore queued one full store scan per scope. On a live server with 43 projects and 153 index scopes this reached **29 full validations per second at 250–800 ms each**, saturating the event loop: an unrelated session read whose own work measures ~15 ms took 3–11 s, and the same request varied between 0.02 s and 22 s. A dirty directory now still forces a full pass but no more often than `SESSION_INDEX_FULL_VALIDATION_MIN_MS` (default 5000) per scope, and at most `SESSION_INDEX_MAX_CONCURRENT_FULL_VALIDATIONS` (default 1) run at a time so scopes sharing a store cannot pile up. The service default for the floor is 0, so embedders keep the previous behaviour unless the config layer opts in. Trade-off: a newly created or externally modified session can take up to the floor to appear in list views
- Stop deep-copying canonical Codex events on every replay. `JsonlCodexEventStore.replay()` ran `structuredClone` over each envelope it returned; the client's default `view=canonical` session load replays a whole session's journal, so a session with 144k journalled events paid ~650 ms and produced ~250 MB of garbage on *every* request, and the heap grew by roughly that much per session open. No consumer mutates a replayed envelope — the overlay copies the array before sorting, and the reducer, candidate builder and artifact scan only read — so the copies bought nothing. Replay now returns shared, `readonly` references (the reference `InMemoryCodexEventStore` keeps copying, where journals are tiny and isolation is worth the allocation). Measured against the real 775 MB provider journal: warm replay 647–692 ms → 2–4 ms, and heap stays flat across repeated replays instead of climbing ~250 MB each time
- Collapse the redundant rollout reads that made opening a large Codex session slow. Opening one session fans out into `GET /projects/:p/sessions/:s`, `/metadata`, and `/agents`, and each endpoint independently read and JSON-parsed the whole rollout file; on a 188 MB / 32k-line session that burst took ~2.8 s wall clock and the concurrent copies also multiplied peak memory. A new `readSharedCodexEntries` (`packages/server/src/sessions/codex-entries-reader.ts`) coalesces reads of the same path that overlap in time, so the burst shares one read+parse. Nothing is retained after a read settles, so there is no cache to invalidate and a caller can only observe data one read older than its own request — already true when every caller read at a slightly different instant. Entries are now typed `readonly` end to end (`buildCodexBranchView`, `convertCodexEntries`, and the Codex reader helpers) so the read-only contract the sharing depends on is enforced by the compiler. Measured on the same instance: session-open burst 2.84 s → 1.00 s, single session request 2.22 s → 1.07 s
- Stop serializing the session message window twice. `GET /projects/:p/sessions/:s` returned `messages` at the top level and a byte-identical copy under `session.messages` that no client ever read; the nested copy is now omitted and `messages` was dropped from the client `Session` type (message state is owned by `useSessionMessages`). Same session as above: response 1.462 MB → 0.803 MB
- Point the `mini` mobile-shell TCP node at the new frp server (`39.106.189.88:18022`, previously `39.106.200.1:18022`) in both the client node list and the APK static shim, and treat the retired `http://39.106.200.1:18022` origin as a deprecated default so persisted app data falls back to the current endpoint instead of dialing the dead address

### Fixed
- Anchor Codex message, question, and branch ids to entry byte offsets instead of a running counter. `convertCodexEntries` derived every uuid from its position in whatever entry array it was handed, so identity depended on how much of the rollout had been parsed and on which branch was selected: the same message was `codex-15760-<ts>` after a full read and `codex-225-<ts>` after a tail read, and switching branches shifted the ids of messages in the shared prefix even though those messages had not changed. Ids are now `codex-@<byteOffset>`, which is unique (measured over a 32k-entry production rollout: zero collisions, versus 294 colliding groups for `timestamp` alone and 4 for `timestamp|type|payloadType`), stable under append, and preserved across zstd compression. Entries built without a file keep their previous positional ids, so fixtures and other providers are unaffected. `SessionIndexService` moves to version 11 so cached `userQuestions[].id` values are rebuilt; `SessionInspector.mergeQuestionItems` already deduplicates on `timestamp + text` as well as id, so the rebuild window cannot show duplicates
- Read Codex rollouts that have been compressed to `.jsonl.zst`. Codex ships a background worker (`codex-rs/rollout/src/compression.rs`) that compresses rollouts cold for 7 days and then deletes the plain file; Yep's manifest scan only matched `.jsonl` and had no zstd path anywhere, so with that worker active every Codex session older than a week would not degrade but simply vanish from Yep. Discovery now accepts both forms and prefers plain when both exist (Codex materializes a compressed rollout back to plain before appending, so during a resume the plain copy is the live one), and reads decompress transparently — the manifest header read streams through the decompressor and stops at the first newline instead of inflating the whole file. The worker is gated behind `Feature::LocalThreadStoreCompression`, verified `under development` / default-off on the installed Codex 0.147.0 via `codex features`, so this is a latent-failure fix rather than a live one. `ExternalSessionTracker` is deliberately left plain-only: a compressed rollout is by definition inactive, and Codex materializes it back to plain before any append, so live sessions always have a plain file. Node only exposes zstd in `node:zlib` from v22.15.0 while this package supports `node >=22.13.0`, so the bindings are resolved lazily rather than at import (binding them at module scope threw a `TypeError` during import of a module that `app.ts` depends on, i.e. no server start at all on 22.13/22.14), and on such a runtime compressed rollouts are skipped during discovery instead of being listed as sessions whose every read is guaranteed to fail. Root cause of the wider hazard, fixed with it: how rollout bytes are stored was knowledge spread across whichever call site happened to open a file, and `readFile(path, "utf-8")` does not fail on compressed bytes — it silently returns mojibake. `cloneCodexSession` (fork/branch) inlined exactly that read *and* is the only place Yep writes a rollout, so a compressed source would have produced a corrupt `rollout-*.jsonl` that then became a permanent manifest entry. Decoding now has a single owner (`codex-rollout-file.ts`, pinned by a test that fails if a second module reaches for the codec), the clone path decodes through it, and it validates the decoded text before writing so any storage format this build does not understand degrades to a clean error instead of a corrupt file. `CodexSessionManifestEntry` gained `compressed: boolean` because a bare `filePath: string` cannot tell a consumer that its bytes are not text. Consumers that only stat or move the bytes are safe for both forms and stay unchanged — archive/restore is a byte-level move, verified lossless for a compressed session, which matters because auto-archive fires at 7 days and Codex compresses after 7 days cold

## [2026.8.3] - 2026-08-17

### Added
- Pi coding-agent support based on the pinned `references/pi` source: native strict-LF JSONL RPC transport, generated process-local gateway providers, shared OpenCode gateway model catalog and endpoint selection, Codex-style thinking controls, streamed messages/tool results, Yep approval bridging, compaction/model switching, native session discovery and active-branch normalization, cross-session edit-fork switching/lineage, archive/search/index/watch integration, and provider-specific UI identity. Dynamically registered `openai-completions` models pin a portable request compat (no `developer` role, `store`, or `max_completion_tokens`) so generic OpenAI-compatible gateways do not reject Pi's api.openai.com-oriented defaults with a 400. The bundled extension is loaded without installing into or modifying Pi config under `~/.pi`, disables user extensions for Yep-owned processes, and removes gateway credentials from the child environment before Pi tools run; native session JSONL remains in Pi's normal session tree
- Kimi goal lifecycle display (inline read-only card): the shared `kimi-schema` now registers `goal.create`/`goal.update`/`goal.clear`/`forked` wire record schemas (mirroring `references/kimi-code` 0.36.0+ `goalOps.ts`), and `getKimiGoalTimeline` replays them into a snapshot timeline (status `active|paused|blocked|complete|cleared`, budget limits `tokenBudget/turnBudget/wallClockBudgetMs`, consumption counters `turnsUsed/tokensUsed/wallClockMs`, actor `user|model|runtime|system`, change classification `created|status|budget|progress|cleared`). The server's `convertKimiMessages` merges the snapshots into the transcript as inline `type: "kimi_goal"` messages placed by timestamp, and the client renders them with a `GoalInlineBlock` card — objective, status badge with icon/color, budget progress bars (warning at ≥80%), and final tallies on clear. Historical Kimi sessions that previously lost all goal information now show the full goal timeline
- Expanded Kimi wire schema coverage from 6 to more than 40 recognized persisted record types. Added typed validation for profile/tool/context/turn/swarm/plan/task/LLM/permission/plugin/compaction/interaction and goal lifecycle records while retaining unknown records for forward compatibility. `config.update` now follows upstream's single partial-update payload and preserves combined `modelAlias` + `profileName` records; `getKimiSubagentType` prefers authoritative `profile.bind.profileName` with a `config.update.profileName` fallback
- Kimi context compaction tracking: `kimi-reader.deriveFromWire` now parses `full_compaction.begin` + `context.apply_compaction` records into `compactCount`/`compactEvents` (timestamp, before/after tokens, reclaimed, trigger), surfaced on the session summary — matching the existing Codex compaction display
- Kimi offline session terminal status: when a Kimi process has exited (no live runtime), the last `turn.ended.reason` (`completed|cancelled|failed|blocked`) is now mapped to the session-level `lastTurnStatus`, so offline sessions show "completed / interrupted / failed" instead of a blank status
- Kimi ACP tool name precision for subagent dispatch: `inferKimiAcpToolName` now recognizes `Agent` and `AgentSwarm` by exact name and by distinctive args (`subagent_type`/`prompt`/`description` for Agent, `items`/`prompt_template` for AgentSwarm), so online subagent dispatches no longer fall back to the generic "KimiTool" label
- Subagent type visual differentiation: the `task-agent-type` badge now uses type-specific colors and icons (explore → blue + 🔍 read-only, coder → purple + ✏️ editing, agent → green, plan → amber) instead of a uniform `badge-info` text chip

- ZCode goal lifecycle (session/goal full chain): `AgentSession.getGoal`/`goalAction` (strict 0.16.1 params, shared `ZCodeSessionGoalParamsSchema`/`ZCodeSessionGoalResultSchema` contracts) → Supervisor/Process/RuntimeController wiring → `POST /api/processes/:processId/goal` (action enum validation, objective required for set/replace, 404/400/502 semantics matching the compact route) → a "Goal…" SessionMenu entry for owned ZCode sessions opening a small dialog: current goal status via `action: "show"`, objective input with Set/Replace buttons, and Pause/Resume/Clear actions; responses surface as toasts (the CLI's `startedTurn` on set/replace is normal behavior of an explicit user action; the objective text is never logged). Protocol-level finding recorded in the support doc: rewind/checkpoint and cancelBackgroundTask UIs are not feasible on CLI 0.16.1 — the app-server offers no method to enumerate checkpoints or background tasks
- ZCode P5 native advanced capabilities, aligned with other providers: subagent transcript display (the reader maps the parent `Agent` tool call to its child session through `~/.zcode/cli/agents/<parentSessionId>/agent_*/metadata.json` — whose `parentToolUseId` matches the parent's tool part callID and whose `childSessionId` matches the sqlite `subagent_child` row — and renders the child transcript through the shared agent-tree UI with descriptor/metrics); mid-session context compaction (`session/compact` full chain: `AgentSession.compact` → Process/RuntimeController → `POST /api/processes/:processId/compact` → SessionMenu "Compact context" entry, shown only for owned ZCode sessions); mid-session reasoning/thought-level switching (`session/setThoughtLevel` with fail-closed validation against the current model's advertised thought levels, `POST /api/processes/:processId/reasoning-effort`, and level chips in the model switch modal fed by the provider's model catalog, en + zh-CN copy)
- ZCode image/file attachments on outbound messages: structured uploads and pasted base64 images are now forwarded as native `session/send` `attachments` records (`{kind: "image"|"file", filename, localPath|dataBase64, mimeType, sizeBytes}`) instead of only appearing as text paths in the prompt. The wire shape matches the CLI 0.16.1 attachment normalizer (loose records validated by live probing); the key is omitted entirely when a message has no attachments so the strict params schema never sees an empty array
- ZCode branch-state view for edit-fork families (branch switcher arrows, aligned with the OpenCode experience): `buildZCodeBranchView` derives each fork's boundary without stored metadata — the child's copied prefix (fresh ids, identical text) is matched against the parent by strict same-index text comparison, and the first user message after the prefix (the edited original) anchors the sibling grouping, so the original and edited prompts render as 1/2 branch alternatives and navigate across native sessions. The zcode reader assembles the family from sqlite `parent_id` unioned with Yep's `forkParentSessionId` sidecar metadata, serves it through `LoadedSession.branchState` (including `?branchId=` selection), and normalization annotates zcode user prompts (fresh-id copied prompts resolve back to canonical options by timestamp+text). Requires no client changes — zcode message uuids already equal native message ids
- ZCode bridge v1: supervision of externally started `zcode tui` sessions plus remote tool-approval forwarding (aligned with the OpenCode bridge capability, minimal scope). A new ZCode hook plugin (`packages/server/resources/zcode-plugin/` — `.zcode-plugin/plugin.json`, `hooks/hooks.json` registering all 7 CLI hook events, and `hook-entry.mjs`) forwards hook events to the main server; `PermissionRequest` waits for a client decision through a server-side long poll comfortably below the hook's `timeoutMs`, and every failure mode (no config, timeout, server error) exits silently so the TUI falls back to its native dialog. Server: `ZCodeBridgeService` (external-session registry fed by SessionStart plus hook keepalives and a quiet-session TTL — ZCode's `Stop` is turn-level, not SessionEnd — pending-permission queue, mtime-cached shared token from `~/.zcode/yep-bridge.json`) and `POST/GET /api/zcode-bridge/*` routes — the hook endpoint authenticates with the shared token (exempt from cookie auth via a middleware skip), client endpoints use the normal client auth. Client: a lightweight approvals card on the global sessions page (5s polling, approve/deny, tool + workspace + input preview, en + zh-CN copy). `scripts/install-zcode-yep-plugin.sh` copies the plugin into `~/.zcode/plugins/yep-bridge/`, expands absolute node/hook paths, writes the shared token (mode 600), and registers the directory in `plugins.dirs` with a config backup; `--uninstall` undoes all of it
- ZCode MCP server status visibility (first provider to expose MCP listing): `mcp/list` wiring with strict shared schemas (`ZCodeMcpListParamsSchema`/`ZCodeMcpServerStatusSchema`/`ZCodeMcpListResultSchema`); a new optional `AgentProvider.listMcpServers(cwd)` that spawns a short-lived app-server purely for the query and always sends `mode: "status"` (read-only, no MCP connections are opened) and projects only the safe fields (status/transport/toolCount/updatedAt/error — raw server config never leaves the CLI); `GET /api/providers/zcode/mcp-servers?projectId=<id>` (400 missing projectId, 404 unsupported, 503 capability failures with stable `zcode_*` code, 502 protocol errors); the new-session form shows an informational ZCode MCP Servers section (name + lifecycle status + tool count + failure summary, one fetch per provider selection, en + zh-CN copy)
- ZCode historical message editing via `session/fork` (edit-fork, aligned with the OpenCode experience): editing a persisted user prompt resumes the source session, locates the edited message through `session/messages`, forks the session at the predecessor message (ZCode message targets are inclusive, so the fork excludes the edited message and everything after), closes the source, and runs the new turn on the forked session which inherits the source's mode/model/thought level (explicit overrides are re-applied via `session/setModel`/`session/setMode`). Editing fails closed with a stable error when the edited message is unknown or is the session's first message. Shared `zcode-schema` gains strict `session/messages`/`session/fork`/`session/close` contract schemas and the `zcode_first_message_edit_unsupported` error code; the supervisor re-keys the process onto the fork's native id; `SessionCommandService` forwards `resumeSessionAt`, records `forkParentSessionId` lineage, and returns it in the resume response; the ZCode SQLite reader lists interactive fork children (still hiding `subagent_child` sessions) and surfaces native `parent_id` lineage so fork families collapse in the list views; the client enables historical editing for persisted ZCode prompts and reuses the provider-agnostic fork submission/navigation path
- ZCode per-model reasoning effort ("thought level") support: the config adapter now parses each model's `reasoning` capability (`{enabled, variants, defaultVariant}`) into catalog `thoughtLevels`/`defaultThoughtLevel`, `getAvailableModels()` advertises them as `supportedReasoningEfforts`/`defaultReasoningEffort`/`supportsEffort`, and the resolved level is sent as `thoughtLevel` on `session/create`/`session/resume`. Mirrors the CLI's own guard (`resolveZCodeThoughtLevel`): a level the selected model does not advertise is dropped rather than sent, and a model with `reasoning: null` (e.g. GLM-5.2) advertises none so the picker stays hidden
- ZCode ask/edit/plan/full-access mode copy on the new-session form and session mode selector, matching ZCode's own picker wording; previously the `modeZcode*`/`newSessionZcode*` strings were unreachable because `useProviderPermissionModeConfig` had no ZCode branch
- ZCode SQLite reader, project scanner, and persisted-session normalization (P2): `ZCodeSessionReader implements ISessionReader` with read-only `~/.zcode/cli/db/db.sqlite` queries (session/message/part tables, correct sequence ordering, change detection, listSessionFiles, index scope key); `ZCodeSessionScanner` with `GROUP BY directory` project aggregation and 5s cache; enriched `convertZCodeMessages` handling text/reasoning/tool (tool_use + tool_result)/step parts; provider-resolution `createZCodeSource`/`mayHaveZCodeSessions`/`buildCandidateGroups` wiring; scanner.ts `enableZCode`/zcodeScanner merge block/`getOrCreateProject` detection; app.ts `readerFactory`/`zcodeReaderFactory`/`processSessionSourceFactory`/route deps wiring; provider-catalog `zcodePaths`/`zcodeScanner`; read-only safety (fixture hash unchanged after reads)
- ZCode provider real-time session MVP (P1, 2026-08-12 real protocol fix, real model smoke happy path verified): `ZCodeProvider implements AgentProvider` with real ZCode CLI 0.16.1 protocol contract — `session/create` sends `workspace` (not `cwd`) and result is parsed from `result.session.sessionId` (not `result.id`); `session/resume` uses `sessionId` (not `id`); `session/send` uses `content` string (not nested message object); `session/setModel` uses `model: {providerId, modelId}` (not top-level fields); `workspace/updateProviderRegistry` sends `{workspace, registry: {revision, generatedAt, providers[]}}` with `apiKey: {source: "inline", value: ...}`; protocol event converter uses real `type`/`payload`/`seq` envelope (not `event`/`params`); `interaction/requestPermission` → `onToolApproval` routing; `interaction/requestProviderRuntimeHeaders` returns real provider headers; `session/requestRuntimePreferences` returns `{nativeSearchEnhancementsEnabled, memoryEnabled}`; `ensureCliConfig()` auto-creates `~/.zcode/cli/config.json`; `session/setMode` mid-session switching; `zcodeDbPath`/`zcodeReaderFactory` passed through provider resolution deps; real model smoke verified complete happy path: create → subscribe → send → model.streaming (reasoning_delta + text_delta) → turn.completed with usage, against live CLI 0.16.1
- ZCode provider compatibility contract and infrastructure (P0, 2026-08-12 real protocol fix): shared `zcode-schema` Zod schemas aligned to real CLI 0.16.1 — no `jsonrpc` field required in request/response/notification/server-request envelopes; workspace identity (`workspacePath`/`workspaceKey`), model ref (`providerId`/`modelId`), session params (create/resume/send/setModel/setMode/subscribe), session snapshot, and event envelope (`type`/`payload`/`seq`/`sessionId`) schemas; server `zcode-protocol` transport client omits `jsonrpc` from outbound messages; CLI discovery (env → PATH → macOS app bundle) with version probe; server-only config whitelist adapter supporting real `provider` object map (singular), `models` object map, `options` (apiKey/baseURL/headers), `enabled`/`systemDisabledReason` fields; registry builder outputs real `providerId`/`modelId` structure; read-only smoke verified against real CLI 0.16.1 (workspace/readState + session/list pass without timeout)
- Expose DeepSeek V4 Pro in the Codex model-source catalog (`deepseek-codex-2026-08-13`): `deepseek-v4-pro` joins `deepseek-v4-flash` in the new-session picker and `allowedModelIds`, with the same 1M context / 384K output and official `low/high/max` reasoning tiers
- Add a model-aware Kimi thinking-mode picker, apply the selected ACP thought level before the first prompt, and preserve it across session reloads and resumes
- APK-local mobile shell connection and diagnostics panel with editable server address, retry/default recovery actions, an always-available connection shortcut, bilingual copy, and copyable app/WebView connection details
- Process-level `CodexProjectionCache` with LRU/event-count waterlines and incremental projection replay; warm projections apply only events newer than the cached sequence instead of cold-reducing the full history
- Size-based rotation for the canonical Codex event journals: when the active `events.jsonl` reaches `YEP_CODEX_EVENT_STORE_ROTATE_BYTES` (default 256 MiB) the next append renames it to a timestamped segment (`events.{yyyyMMddHHmmssSSS}.jsonl`) and prunes closed segments beyond `YEP_CODEX_EVENT_STORE_KEEP_SEGMENTS` (default 3). Cold loads transparently aggregate retained segments in chronological order, per-session sequences stay continuous across segment boundaries, and rotations are logged via `codex_event_store_rotated`. Applies to both the provider journal and the 4510 bridge journal, bounding their disk growth (previously ~190 MB/day, unbounded)
- Cache-aware canonical source selection that validates projection prefixes after journal replacement while long-lived JSONL stores refresh only appended file bytes
- Soft time budget (`budgetMs`/`startedMs`) on the canonical overlay with `CodexOverlayBudgetExceededError`; the route catches budget expiry at overlay checkpoints and falls back to legacy normalization
- Structured diagnostic logging on the canonical overlay path: journal replay duration, overlay duration, total duration, cache hit/miss, event count, projected message count, and fallback outcome
- Synthetic benchmark script `scripts/bench-codex-overlay.ts` covering 100/1k/2k/5k/10k/20k event scales with cold reduce, warm apply, overlay, budget exceeded, and RSS/heap delta measurements
- Codex goal UI: the "Goal…" SessionMenu entry and `GoalModal` dialog are now available for owned Codex sessions (previously ZCode-only). The provider adapts the neutral goal actions to native `thread/goal/*` controls: replace clears the previous goal before setting a new active objective, pause writes a non-active status, resume writes `active` (which may make an idle Codex goal runtime start an automatic continuation), clear distinguishes an actual removal from an already-empty goal, and show formats objective, status, token budget/usage, and elapsed time in a TUI-style summary. Goal RPC completion alone does not prove whether a turn started; full automatic-turn supervision and new-session Goal-first remain tracked in `docs/project/2026-08-14-codex-goal-support-plan.md`
- Codex sub-agent transcript access: the session manifest indexes sub-agent sessions by `parent_thread_id` and retains their path/nickname/role/depth metadata. `CodexSessionReader` links durable paginated `item_completed` SpawnAgent items to child rollout files using the real call id, supports nested sub-agent parents, validates project/session lineage, normalizes child transcripts, and derives failed/interrupted/completed lifecycle from terminal events (including `task_complete.error`). The Session Inspector recognizes native sub-agent activity/collaboration items and links each child thread to its session page
- Codex native ThreadItem rendering (plan, sub-agent activity, collaboration): the canonical transcript view now turns `codex_native_item` system messages into dedicated proposed-plan, checklist, goal, and sub-agent blocks with English and Simplified Chinese copy. V2 `subAgentActivity` and V1 `collabAgentToolCall` payloads preserve current lowercase activity kinds and status-only agent states; unknown ThreadItem types render a compact escaped label instead of vanishing. Existing `compact_boundary`/`warning`/`turn_aborted` system rendering is unchanged
- Codex canonical goal and plan state: `thread/goal/updated` and `thread/goal/cleared` now reduce into the latest per-thread goal snapshot and project a current `threadGoal` item that remains visible outside the recent-item window until cleared. `turn/plan/updated` retains its full explanation/checklist payload and original event sequence, preventing a later turn event from duplicating or relocating the rendered plan row

### Changed
- Allow `llm-gateways.json` to hide exact, channel-qualified Pi picker entries through a hot-reloaded `hiddenModels` list. This keeps account- or gateway-specific failures out of new-session choices without making the models unroutable for existing sessions or hiding a working namesake on another channel.
- Move the current Codex Goal snapshot out of the chronological transcript and into Session Inspector, where it is derived from the authoritative `thread/goal/updated` objective rather than any user prompt; plan and goal state cards now stay available in the right-side session outline without being pinned beside the newest message
- Retire the Claude Code SSH channel from the active provider catalog, new-session flow, and provider settings, and stop provider refreshes from probing the remote Claude CLI; historical Claude session metadata and transcript rendering remain compatible
- Install deployment bundle runtime dependencies directly from `https://registry.npmmirror.com/` by default, ignoring inherited proxy settings and preferring the local npm cache; `YEP_DEPLOY_NPM_REGISTRY` can override the registry when needed, and deployment logs now show the selected network path
- Render Feishu-origin user prompts as compact channel messages instead of exposing raw context/attachment manifests: internal refs, hashes and operator IDs are hidden, generated image placeholders collapse into named preview chips, downloaded files become actionable links, and safe HTTP(S) document links in the message body open directly
- Harden the managed DeepSeek Codex provider for transient upstream overloads with eight HTTP/SSE retries, a ten-minute stream idle window, explicitly disabled OpenAI authentication/WebSocket inheritance, and a visible automatic-retry notice
- Gate the canonical Codex overlay behind an explicit `view=canonical` query. The transcript client opts in because it renders canonical native items; other Session GET consumers retain the lower-cost legacy normalization path, and the overlay keeps its projection budget/fallback safeguards for long journals
- Rewrite the canonical Codex event reducer as a linear batch builder that clones the initial projection once and uses `Set`-based dedupe indexes, eliminating per-event `structuredClone` of the entire state and O(N) array `includes` that made batch replay approach quadratic complexity
- Pre-build semantic duplicate and legacy item-id indexes in the canonical session overlay so candidate matching no longer rescans the full message list per candidate
- Fast-path `insertByTimestamp` by checking the tail element first, turning the common time-ordered append case from O(N²) into O(N)
- `JsonlCodexEventStore` now tracks file size/mtime and only reads the appended tail on subsequent replays, avoiding a full-file `readFile` when a long journal has only grown
- JSONL source factories now share a single `JsonlCodexEventStore` instance per file path so the incremental file refresh works across requests
- Window canonical candidate construction by a recent-event lower bound when the caller only needs the tail, avoiding Message construction for old projection items while still replaying complete state
- Update the built-in mobile shell `mini` node to its current connection endpoint

### Fixed
- Prevent wide code and diff results from making the APK transcript itself horizontally pannable; horizontal scrolling now stays inside the renderer that owns it, so a right swipe cannot drag the mobile message viewport out of bounds
- Keep the APK shell from covering session search, outline, and info actions with its persistent connection pill: custom endpoint recovery and diagnostics now open from Settings → Local Access (and still appear automatically on connection failure). Synchronize the edge-to-edge safe-area background plus Android status/navigation bar icon contrast with the embedded client's selected `light`, `dark`, `verydark`, or resolved `auto` theme
- Let Codex bridge MCP startup progress settle when `cf` uses a light or clear per-thread profile: Codex 0.147 derives the TUI's expected startup set from the unprofiled local config, while app-server emits status only for profile-enabled servers, leaving the header stuck on the last real MCP (often `feishu-mcp`). After a successful thread start/resume/fork, the bridge now sends terminal UI-accounting events for client-expected servers disabled by the selected profile; this neither enables those servers nor adds tools, and synthetic events stay out of bridge diagnostics
- Prevent provider transcript rows from multiplying across reconnects: Codex live lifecycle items and persisted rollout messages now reconcile by their native turn/item identity instead of text-and-time heuristics alone, while ZCode suppresses replayed event sequences, consumes the real strict `message.upserted` payload, and assigns stable identities to reasoning and tool rows
- Preserve Kimi's active permission mode when approving an `ExitPlanMode` review, so a YOLO session no longer falls back to manual approval before implementation or passes that downgraded mode to subagents
- Prevent Kimi ACP sessions from silently dropping later items in a batched `AskUserQuestion`: the host now tells Kimi to ask one question per call, retry any omitted question separately, and never infer a Recommended default; persisted and live Kimi JSON answer results are also normalized so transcripts show the real answered count and selected option instead of `0 answered`
- Keep each transcript Thinking disclosure independent, so expanding or collapsing one reasoning block no longer changes every reasoning block in the current session or nested subagent transcript
- Deduplicate Codex code-mode plan progress between the transcript and Session Inspector, keep native-only turn-plan snapshots available in the inspector, and suppress canonical reasoning/command/message placeholders that only repeated normalized transcript activity as empty label cards
- Normalize Kimi `TodoList` progress consistently across live ACP updates and persisted wire replay: structured writes now collapse into the Session Inspector plan, read-only queries remain visible tool rows, and the duplicate ACP `plan` notification no longer appears as fake reasoning that vanishes after refresh
- Show the context-usage indicator on first entry into a session instead of only after navigating away and back: both bridge-owned and stdio app-server Codex sessions now consume `thread/tokenUsage/updated` as it arrives (using fresh input tokens normally and the compacted total when post-compaction input is zero); the stdio provider projects live `system/turn_usage` messages instead of waiting for `turn/completed`, while the bridge persists usage and carries it on session summaries and `session-updated` events (including the sidecar poll diff). The Session GET extracts both live and completed Codex usage with the SDK-reported context window, and the client applies early live messages and metadata events even around its initial load, retaining a delayed metadata retry only as a fallback
- Reset the APK mobile shell to the destination server's project list when switching endpoints instead of carrying over the previous server's project/session route and surfacing `Project not found`; same-endpoint retries still preserve the current page
- Keep long-running `/goal` workflow sessions in the regular session list and sidebar instead of classifying them as one-off slash-command sessions
- Keep ZCode's shared SQLite store intact when archiving one session by toggling only that project-scoped row's `time_archived`, and require the configured project directory for every ZCode summary/content/stats lookup so a guessed session ID cannot cross project boundaries. Compatibility credentials are now carried into the in-memory provider registry, malformed non-string runtime headers fail closed, MCP status errors are credential-redacted, and the hook installer explicitly enforces `0600` on both bridge and CLI config files
- Refuse Codex bridge status endpoints on unrelated hosts before attaching the desktop bearer token; wildcard bridge listeners are rewritten to the configured control host, while loopback aliases remain interoperable
- Prevent ZCode provider discovery and model/MCP queries from copying credential-bearing `v2/config.json` data into `~/.zcode/cli/config.json`: bootstrap creation now occurs only when a managed session starts, writes only the selected composite model with atomic `0600` permissions, preserves existing content while tightening its mode, and keeps all query paths read-only. Keep external sessions registered across turn-level `Stop` hooks until their quiet-session TTL expires, and distinguish interactive edit forks from `subagent_child` rows so fork updates remain live while internal transcripts stay out of user indexes. The shared ZCode request contracts now mirror the CLI's strict schemas at top-level and nested workspace/model/registry boundaries so extra keys fail tests before reaching the app-server
- Restore ZCode live assistant streaming: the real CLI 0.16.1 `model.streaming` payloads carry chunks in `delta` (not `text`/`reasoning`), identify messages with `assistantMessageId` (not `messageId`), flush `tool_input_delta.delta` as a full accumulated snapshot (not an increment), and send the parsed `input` object on `tool_call` — the converter read the legacy fixture spellings, so live assistant text and reasoning were silently dropped and streamed tool inputs could be corrupted. The converter now reads the real fields (legacy spellings kept as fallbacks), the fake app-server emits the real shape, and new converter tests lock the contract. Verified by an authorized live-model smoke: registry apply → session/create → streamed marker text → turn.completed with usage → file attachment round-trip (model echoed the attached file's content) → exclusive edit-fork (child omits the replaced prompt) → mcp/list
- Preserve the last retryable Codex provider cause when automatic retries end in an unclassified error, and restore provider retry/failure messages after refresh through a method-indexed lightweight journal overlay without re-enabling the expensive canonical item projection
- Prevent adjacent Feishu merge-forward material and its instruction from producing duplicate replies by batching at durable ingress before slow normalization, while preserving one provider turn per reply card when inputs miss the batching window
- Unblock ZCode session creation: the real CLI 0.16.1 validates `workspace/updateProviderRegistry` with a strict schema that requires each `registry.providers[]` entry to carry a non-empty `models` array of bare `{modelId}` entries and rejects `name` keys at both the provider and the model level, but the registry builder emitted `name` and omitted `models` for providers without catalogued models, so every update failed with `-32602 Invalid params — registry.providers.0.models: expected array, received undefined; Unrecognized key: "name"` and no ZCode session could start. The builder and shared schemas now match the probed live contract (providers with zero models are skipped entirely), verified end-to-end against the live CLI 0.16.1 with the machine's real config (registry `status: "applied"`, model catalog populated)
- Resolve Codex session reasoning effort against the selected model source's advertised tiers: DeepSeek uses its official `low/high/max` set and compatibility mapping (`medium`/`xhigh` → `high`), with unknown higher tiers clamped to `max` and other unknown values falling back to the model default (`high`); OpenAI keeps the full tier set. This applies on new sessions, resume, edit-fork, queued messages, and stale effort values read back from a previous turn
- Use the 4520-managed OpenCode server's connected model catalog for Yep's picker and turn execution, including treating a successful empty provider list as authoritative instead of falling back to another process's CLI catalog; hide models from providers unavailable to that runtime, and remap stale provider-qualified session selections to the sole connected provider exposing the same model ID. This prevents failures such as `ProviderModelNotFoundError: Model not found: deepseek/deepseek-v4-pro` when the executable route is `ohmyrouter/deepseek-v4-pro`
- Stop offering ZCode's `auto` permission mode: ZCode CLI 0.16.1 denies every tool call in that mode (`mode.auto.unimplemented`, "Auto mode is reserved but not implemented yet") and its own picker exposes only build/edit/plan/yolo. Because Yep's canonical `DEFAULT_PERMISSION_MODE` is `auto`, advertising it made it the implicit default for new ZCode sessions and blocked every tool. The provider now advertises `default`/`acceptEdits`/`plan`/`bypassPermissions` only, and `YEP_TO_ZCODE_MODE_MAP.auto` degrades to `build` so sessions persisted before the withdrawal still run
- Stop sending `model` and `mode` on ZCode `session/resume`: the real params schema is `.strict()` and accepts neither key, so every resume that carried a selected model or permission mode failed with `-32602 Invalid params`. Both are now applied after the session exists via `session/setModel`/`session/setMode`. The test fixture now enforces the real CLI's strict param allowlists so this class of contract violation fails in CI instead of only against the live CLI
- Stop advertising a ZCode thinking toggle the provider could not apply: `supportsThinkingToggle` was `true` while nothing read `options.thinking` or called `session/setThoughtLevel`, so the control was a no-op. ZCode's reasoning control is a named per-model thought level and is now surfaced through `supportedReasoningEfforts` instead
- Normalize ZCode `turn.completed` usage into canonical token fields (`input_tokens`, `output_tokens`, `reasoning_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`) instead of passing the raw provider object straight through, so ZCode sessions report token usage in the UI. Accepts the AI-SDK camelCase, Anthropic, and OpenAI spellings the CLI itself reads, and falls back to `cacheStats.cacheReadTokens` when the usage object omits cache accounting
- Keep a ZCode model in the catalog when its `reasoning` capability has an unexpected shape, instead of letting the malformed field drop the whole model
- Rejoin 4510-owned Codex sessions through the resident bridge WebSocket instead of spawning a competing stdio app-server, including active-turn steering and a typed bridge error; route resumed direct OpenCode TUI sessions through a 4520/plugin command channel so prompts, permission changes, and aborts execute in the original process instead of silently switching to 4521
- Surface Kimi ACP refusals and prompt failures as visible session errors, and preserve persisted `turn.ended` provider errors such as `provider.filtered` after transcript reloads
- Make LaunchAgent log-size detection portable across BSD and GNU `stat` by discarding partial output from a failed probe before falling back
- Restore Kimi CLI 0.34 session discovery by normalizing v2 `state.json` metadata (`cwd` and numeric timestamps), watching Kimi session files, invalidating summary/search indexes, and accepting the current ACP `usage_update` notification shape
- Make local 8022/4510/4520 deployment cutovers safe and deterministic: serialize CLI/UI deploys, wait for embedded active work, reject conflicting dev auxiliary ports before shutdown, reload bridge LaunchAgents from the promoted runtime, preserve the real previous bundle on duplicate syncs, and persist detached job exit results across the 8022 restart
- Restore uploaded-image preview modals without re-exposing server-local paths by projecting managed attachments to validated, authenticated API URLs in live and persisted session messages
- Keep the Reports page pointed at the repository-adjacent `research_tasks` directory after LaunchAgent runtime isolation by persisting an absolute `YEP_REPORTS_DIR`, reloading updated server plists at the coordinated restart point, and retaining a repository-root fallback
- Keep the APK recovery panel visible until the embedded Yep Anywhere client sends its real ready signal, and migrate the retired `43.226.60.75:61874` default instead of letting persisted app data override the current endpoint
- Keep canonical transcript export and Feishu/Lark projection on their original canonical journal paths so they are unaffected by the normal Session GET capability gate
- Preserve in-progress agent, plan, and reasoning stream content when the canonical item-start snapshot still contains empty placeholder fields
- Load the canonical Codex event journal in bounded chunks instead of a single `readFile`: once `events.jsonl` grew past the runtime's maximum string length (~512 MiB) every cold store load threw `RangeError: Cannot create a string longer than 0x1fffffe8 characters`, which surfaced as new Codex sessions failing immediately after `thread/start` (`API error: 500`). A failed cold load also no longer poisons the store for the process lifetime — the next caller retries instead of rethrowing the cached rejection
- Show live Kimi subagent activity while a foreground `Agent`/`AgentSwarm` call is still running, instead of pinning the card to "waiting for first activity" until it finishes: Kimi's ACP adapter never streams child events, and the child's id only traveled inside the parent tool result, so the client could not locate the on-disk transcript beforehand. The reader now maps explicit `resume`/`resume_agent_ids` back to their existing child directories and assigns new pending spawns provisional ids from the remaining `agents/<id>/` directories in call order, bounded by each call's declared item count. The client keeps partially discovered swarms unresolved, retries briefly for directory-creation lag, re-reads mappings when later child wire files appear, and replaces provisional ids with result-backed identities once children complete

### Security
- Restrict deploy env files, LaunchAgent plists/logs, and deployment job state to private permissions, and rotate oversized LaunchAgent logs during installation

## [2026.8.2] - 2026-08-10

### Changed
- Restore the pre-canonical session rendering and navigation experience while retaining the self-hosted Feishu/Lark channel backend, durable interactions, and safe deployment runtime
- Run every OpenCode SQLite read on a dedicated worker thread with a query deadline, a soft budget, and structured `durationMs`/timeout diagnostics, so a slow scan of a multi-gigabyte `opencode.db` can no longer stall the API thread, WebSocket traffic, or heartbeat timers
- Create `yep_`-prefixed `time_updated` helper indexes on `opencode.db` at startup, guarded by an upstream-schema check and disabled by `OPENCODE_DB_ENSURE_INDEXES=false`, turning incremental change scans from full table scans into covering-index range searches

### Fixed
- Load `.env.deploy.local` in `scripts/install-launchagents.sh` so a standalone LaunchAgent reinstall no longer rebuilds the plist without the session-title, OpenCode model, and FCM credentials that `scripts/deploy.sh` already supplies
- Stop resolving single-session OpenCode stats through a whole-database aggregation; the freshness check for one session no longer costs a full `message`/`part` scan, which dominated session listing and search latency
- Drop the per-refresh `SUM(LENGTH(data))` over every OpenCode message and part, replacing the session-index change token with row counts that need no payload reads (forces one re-index of OpenCode sessions after upgrade)
- Bound the OpenCode change-monitor replay window inside each `UNION` branch; it previously aggregated `session`, `message` and `part` in full on every drained poll
- Replace the OpenCode replay fingerprint's full-row `SELECT *` with an aggregate digest, and batch the reader's per-message part lookups into grouped queries, removing the N+1 reads behind session detail and project listings
- Fix an out-of-scope `base` reference that made an OpenCode subagent-listing test throw, and load `node:sqlite` through `process.getBuiltinModule` in tests so the OpenCode SQLite suites actually execute under Vitest instead of silently skipping

## [2026.8.1] - 2026-08-09

### Added
- Check in a complete Codex app-server 0.147.0 stable/experimental protocol baseline with deterministic schema manifests and explicit coverage guards
- Add a durable, redacted Codex event spine with replay, diagnostics, canonical transcripts, and shadow-by-default bridge/provider ingress
- Centralize pending approvals and questions behind a durable at-most-once CAS interaction authority, with authenticated Codex sidecar claims and lifecycle recovery
- Harden resident provider ownership with atomic worker admission, restart-safe terminal replay, fail-closed message queues, stable Codex turn controls, and redacted bridge diagnostics
- Add a provider-neutral session application layer with source-preserving Codex forks, lineage, structured Skills input, native controls, and authenticated canonical transcript export
- Add bounded attachment extraction and generated-artifact materialization with opaque references, exact-event provenance, retention, and verified downloads
- Add an inert-by-default self-hosted Feishu/Lark channel with isolated accounts, durable inbox/outbox, CardKit replies, broker-backed interactions, commands, diagnostics, and read-only migration preflight
- Add typed client rendering for native Codex activity, Skills, subagents, fork lineage, canonical interactions, artifacts, transcript export, and Feishu account settings
- Expose the pinned Codex protocol identity and bounded fingerprint-only compatibility diagnostics through the version API

### Changed
- Align `.nvmrc` and `.node-version` on Node 22.22.2, verify the repository-pinned pnpm through Corepack, and keep deploy entry points independent of incidental global toolchains
- Run macOS LaunchAgents from an atomically promoted repository-external runtime bundle while retaining one verified previous bundle for rollback

### Fixed
- Keep JSON and other non-media OpenCode uploads on the tool-readable local-path flow instead of forwarding unsupported MIME types as native model attachments
- Preserve image/PDF input for Anthropic OpenCode models that use the legacy `attachment: true` capability by emitting the `modalities` declaration required by current OpenCode

### Security
- Keep Feishu/Lark app secrets write-only and exclude message content, answers, provider tool input, raw identities, credentials, and private paths from durable projections and diagnostics
- Bind generated artifacts and channel callbacks to exact event, actor, scope, generation, digest, and workspace provenance before exposing downloads or external actions

## [2026.8.0] - 2026-08-06

> Backfilled summary covering the ~278 commits between `v0.4.28` and the start of
> the independent fork release line. The `0.4.29` recorded in `package.json`
> during this period was an intermediate working version that was never formally
> released, so it has no section of its own. Entries below are a thematic
> summary rather than a per-commit reconstruction. See
> `docs/project/versioning.md` for the release model.

### Added
- Multi-provider sessions: OpenCode, Codex and Kimi CLI (over ACP) alongside Claude, with provider-neutral session branches
- Per-session model source selection, provider-prefixed model grouping, and model reasoning variants
- SSH remote executors, relay host picker, remote terminal, and remote Claude project support
- Device bridge: app-server bridge sidecar, session inspector, and bridge turn health indicators
- Global conversation search and in-session message search
- Subagent sessions, transcripts, and swarm details rendered inline
- Multimodal image input, native file part uploads, and inline comments with image assets
- Context window breakdown modal backed by a persisted window cache
- Actionable approve/deny directly on pending-input notifications
- Interactive deploy flow and a dev hot-reload deploy action
- Browsable project path picker and project-filtered session shortcuts
- Sidebar session bulk actions, project activity, and git status summaries
- Codex account usage display on the new-session form
- Independent fork release line: builds carry a release channel and no longer offer upstream releases as updates
- Mobile shell preset for the home node

### Changed
- Version numbers are calendar-based (`YYYY.M.N`), replacing SemVer; they can no longer be confused with an upstream release
- Device bridge binaries are fetched from this repository rather than upstream's releases, and can be redirected with `YEP_BRIDGE_REPO`
- Approvals are driven through native ACP session modes, with provider-specific permission modes surfaced in the new session form
- The selected permission mode is remembered per session, survives provider restarts, and can be changed while a session is idle
- Session state machine and rewind accuracy realigned with upstream part coverage
- Transcript rendering reworked: live exec output, MCP cells, warnings, markdown details blocks, web tool outputs, and the AskUserQuestion UI
- Change signals are pushed rather than polled, removing polling latency
- Session message list is virtualized; git status, session stats, summaries and deterministic text rendering are now cached
- WebSocket frames are compressed
- Desktop layout widened with collapsible side panels

### Fixed
- Session titles are retried, backfilled, and preserved across boilerplate events
- OpenCode provider startup hardened; spurious change events no longer emitted
- Codex MCP profile compatibility across different launch environments
- Codex sessions no longer fail to start when the local MCP configuration does not match Yep's expected server list
- Anthropic-compatible gateways no longer reject tool calls over schemas Bedrock cannot accept
- Codex model source and live messages preserved across resume and snapshot refresh
- Server LaunchAgent restarts after crashes

### Removed
- Desktop auto-updater, which pointed at upstream's update service and verified against upstream's signing key — upstream builds could install over this fork, and this fork can never sign an update of its own

## [0.4.28] - 2026-04-16

### Changed
- Upgrade claude-agent-sdk to 0.2.111 (adds Opus 4.7 support)

## [0.4.27] - 2026-04-16

### Fixed
- Preserve provider on session restarts

## [0.4.26] - 2026-04-13

### Fixed
- Prefer persisted provider for session resume and agents

## [0.4.25] - 2026-04-13

### Added
- Core workspace setup script

### Fixed
- Fix clearing empty server settings
- Keep idle Claude sessions owned while alive
- Fix Codex sessions not appearing in All Sessions on Windows
- Fix Windows spawn ENOENT and EINVAL in scripts
- Fix notification read-state persistence on restart
- Fix Windows project path deduplication

## [0.4.24] - 2026-04-05

### Added
- Lifecycle webhook support
- ToolSearch schema validation
- Claude metadata session entry handling
- Relay host upsert on auto-resume for reliable reconnect

### Changed
- Update claude-agent-sdk to 0.2.90
- Update Claude model selection options
- Move persist-remote-sessions toggle to Remote Access settings
- Align Codex session schema with upstream types

### Fixed
- Avoid new-session remounts on project refresh
- Allow local image access to managed uploads
- Fix relay host ID race condition during session refresh
- Fix modal title overflow on long names

## [0.4.20] - 2026-04-02

### Added
- Local media preview modal for file paths in markdown
- Prefer recent project for new sessions

## [0.4.19] - 2026-03-29

### Added
- Centralized cross-provider session listing
- Session summary caching for Gemini and Codex providers
- Safe HOME guards for dev and test entrypoints

### Fixed
- Fix streaming edit patch filenames
- Improve PTY and Codex PTY tool rendering
- Fix mixed-provider session resolution and titles
- Preserve Claude sibling ordering on reload
- Stabilize session replay and queued prompt rendering
- Detect Codex CLI from desktop app sandbox-bin location

## [0.4.18] - 2026-03-27

### Added
- New session defaults: save preferred provider, model, and permission mode
- Local image viewing for Codex imageView events
- Scoped session indexing for shared providers

### Fixed
- Resolve allowed image paths for macOS /tmp symlink
- Deduplicate sessions on Windows caused by mixed-slash cwds
- Improve provider process handling

## [0.4.17] - 2026-03-22

### Fixed
- Widen tool_result content type for broader SDK compatibility
- Stabilize Claude persisted session rendering
- Guard localStorage calls in i18n module
- Prevent false unread notifications from late JSONL writes
- Exclude progress messages from DAG to prevent dead branches

## [0.4.16] - 2026-03-21

### Added
- Client-side i18n with lazy-loaded locale bundles (English, Chinese, Spanish, French, German, Japanese)
- Language selector in Appearance settings

## [0.4.15] - 2026-03-19

### Fixed
- Pin @biomejs/biome to 1.9.4 to fix CI (pnpm resolved ^1.9.4 to breaking 2.x)

## [0.4.14] - 2026-03-19

### Added
- Provider filtering and voice input toggle via environment variables
- Dynamic model list and Claude profile support
- Age filter and bulk archive for filtered sessions
- Approval panel truncation with view-details modal for large tool calls

### Changed
- Update Claude Agent SDK to 0.2.77

### Fixed
- Prevent NODE_ENV=production from leaking into Claude Code child processes (#41)

## [0.4.13] - 2026-03-15

### Changed
- Update Claude Agent SDK to 0.2.76 with runtime context window detection
- Support SDK 0.2.76+ Agent tool format and subagents directory
- Version-aware device bridge updates
- Restore iOS simulator home button

## [0.4.12] - 2026-03-13

### Added
- iOS simulator device bridge support with HID input
- Improved iOS simulator bridge preflight error messages

### Changed
- Reduce routine update checks

## [0.4.11] - 2026-03-12

### Added
- Relay telemetry and stats dashboard
- Relay server compatibility reporting
- Fetch version and bridge version from update server instead of npm registry/hardcoding

### Fixed
- Fix inbox race condition
- Prevent Enter key from triggering send during IME composition
- Relax relay resume proof skew tolerance

## [0.4.10] - 2026-03-10

### Added
- `/model` slash command for mid-session model switching
- Codex correlation debug logging

### Codex
- Improve replay deduplication
- Preserve timestamps on stream messages
- Improve session reconnect merging

### Fixed
- Fix Codex session titles on agents page
- Fix Codex session cloning in mixed projects
- Fix Codex session clone visibility
- Fix Codex session discovery defaults
- Reduce Codex debug logging overhead

## [0.4.9] - 2026-03-06

### Added
- ModelInfoService for accurate context window lookups
- PDF file previews in Read tool renderer
- Server timestamps to streamed SDK messages for replay dedup
- Stream vs persisted render parity harness
- Slash commands attached to session REST response

### Codex
- Keep pending Bash rows collapsed
- Improve image previews and Bash row summaries
- Normalize tool rendering (heredoc writes, bash, edit patches) across stream and JSONL
- Surface rate limit exhaustion as error messages
- Treat rate-limit updates as telemetry only
- Log Codex messages to sdk-raw

### Fixed
- Filter replayed stream messages using persisted timestamp watermark
- Fix getResultSummary crash for PDF Read results
- Fix live Codex edit patch previews for file changes
- Persist provider to session metadata for correct resume
- Detect claude-ollama sessions from model name in JSONL
- Skip Ollama detection ping when URL is explicitly configured

## [0.4.8] - 2026-03-03

### Added
- Android device bridge with WebRTC streaming and MediaCodec capture
- ChromeOS device transport and streaming with host aliases
- Ollama local model provider with customizable system prompt
- Adaptive bitrate and quality controls for device streaming
- Immersive keyboard mode for Android device input
- On-demand download for device bridge sidecar binary
- CI pipeline for device bridge sidecar binaries
- Emulator streaming E2E tests and validation scripts

### Fixed
- Fix Windows session spawning across all providers
- Fix session resume losing provider for non-Claude models
- Fix crash when tool result content is an array instead of string
- Stabilize Android stream startup and soak reliability
- Fix keyboard input mapping for emulator and Android streams
- Fix WebRTC video stream stalling after a few seconds
- Fix sidecar crash on WebSocket disconnect
- Fix emulator bridge cascading restart loop

### Changed
- Rename Emulator to Devices in sidebar and routes
- Refactor bridge to unified device interface with Android and ChromeOS transports

## [0.4.7] - 2026-03-01

### Added
- Draft badge in session sidebar, list, and inbox

### Fixed
- Fix Codex sessions not appearing due to truncated first-line read (#23)
- Fix duplicate message display when queuing deferred messages
- Fix stale detection killing busy processes and orphaning CLI sessions

## [0.4.6] - 2026-02-27

### Added
- Configurable tab size setting for code and diff display
- Codex scanner diagnostics for troubleshooting session discovery

### Fixed
- Fix Windows session discovery
- Fix Gemini session discovery for newer CLI versions
- Fix Codex/Gemini session discovery when ~/.claude/projects is missing

### Changed
- Update Gemini model list for v0.30.0 CLI
- Optimize Gemini session loading with generalized session index
- Extract shared JSONL/BOM utilities to reduce duplication

## [0.4.5] - 2026-02-25

### Added
- Session cloning support for Codex sessions
- Show session creation date in Session Info panel

### Fixed
- Fix Codex sessions failing with 'minimal' reasoning effort
- Fix broken image paths in README

## [0.4.4] - 2026-02-25

### Added
- 3-way thinking toggle: off / auto / on (model decides when to think in auto mode)

### Fixed
- Fix thinking "on" mode for Opus 4.6+ and wait for CLI exit on abort
- Reconnect session stream after thinking-mode process restart
- Fix context usage percentage being too low after compaction
- Fix DAG not bridging across compaction boundaries with broken logicalParentUuid
- Fix source control page issues

## [0.4.3] - 2026-02-23

### Added
- Source Control page with git working tree status
- File diff viewer: click any file to see syntax-highlighted diff with full context toggle and markdown preview
- Session sharing via Cloudflare Worker + R2

### Fixed
- Fix denied subagent showing spinner instead of error state
- Fix remote client redirect loop on git-status page
- Fix DAG selecting stale pre-compaction branch over post-compaction one

## [0.4.2] - 2026-02-22

### Added
- HTTPS self-signed cert support (`--https-self-signed` flag and `HTTPS_SELF_SIGNED` env var)
- Codex shell tool rendering for grep/read workflows

### Fixed
- Fix HTTP LAN access: randomUUID fallback for insecure contexts and non-secure cookie handling
- Lazy-load tssrp6a to fix crash on HTTP LAN access (insecure context)
- Auth disable now clears credentials and simplifies enable flow

### Changed
- File logging and SDK message logging default to off (opt-in)
- Replace `LOG_TO_CONSOLE` with `LOG_PRETTY` for clearer semantics

## [0.4.1] - 2026-02-22

### Added
- Session cache with phased optimizations: cached scanner results, batched stats, cached stats endpoint with invalidation
- Cross-process locking and atomic writes for session index files
- Improved pending tool render and settings copy

### Fixed
- Fix localhost websocket auth policy when remote access is enabled
- Fix send racing ahead of in-flight file uploads

## [0.4.0] - 2026-02-22

### Security
- Harden markdown rendering against XSS
- Harden SSH host handling for remote executors
- Harden auth enable flow and add secure recovery path
- Patch vulnerable dependencies (bn.js)
- Enforce 0600 permissions on sensitive data files
- Add SRP handshake rate limiting and timeout guards
- Harden session resume replay defenses for untrusted relays
- Harden relay replay protection for SRP sessions

### Added
- Tauri 2 desktop app scaffold with setup wizard
- Tauri 2 mobile app scaffold with Android support
- Global agent instructions setting for cross-project context
- Permission rules for session bash command filtering
- Legacy relay protocol compatibility for old servers

### Fixed
- Guard SecureConnection send when WebSocket global is unavailable
- Stop reconnect loop on intentional remote disconnect
- Fix stale reconnect race and reduce reconnect noise
- Fix localhost cookie-auth websocket regression
- Fix WebSocket SRP auth-state coupling and regressions
- Fix server crash when spawning sessions with foreign project paths
- Fix streamed Codex Edit patch augmentation parity
- Fix Linux AppImage builds (patchelf corruption, native deps, signing)

### Changed
- Default remote sessions to memory with dev persistence toggle
- Refactor websocket transport into auth, routing, and handler modules
- Improve server update modal copy and layout
- Remove browser control module

## [0.3.2] - 2025-02-18

### Changed
- Update README with current Codex support status (full diffs, approvals, streaming)

## [0.3.1] - 2025-02-18

### Fixed
- Fix Codex provider labeling (CLI, not Desktop)

## [0.3.0] - 2025-02-18

### Added
- Codex CLI integration with app-server approvals and protocol workflow
- Codex session launch metadata, originator override, and steering improvements
- Focused session-watch subscriptions for session pages
- Server-side highlighted diff HTML for parsed raw patches
- Browser control module for headless browser automation

### Fixed
- Relay navigation dropping machine name from URL
- Codex Bash error inference for exit code output
- Codex persisted apply_patch diff rendering
- Codex session context and stream reliability

### Changed
- Collapse injected session setup prompts in transcript
- Normalize update_plan and write_stdin tool events
- Improve Codex persisted session rendering parity
- Show Codex provider errors in session UI

## [0.2.9] - 2025-02-15

### Fixed
- `--open` flag now opens the Windows browser when running under WSL

## [0.2.8] - 2025-02-15

### Added
- `--open` CLI flag to open the dashboard in the default browser on startup

## [0.2.7] - 2025-02-13

### Fixed
- Fix relay connect URL dropping username query parameter during redirect

## [0.2.6] - 2025-02-09

### Fixed
- Fix page crash on LAN IPs due to eager tssrp6a loading
- Fall back to any project for new sessions; replace postinstall symlink with import rewriting

## [0.2.5] - 2025-02-09

### Fixed
- Windows support: fix project directory detection for Windows drive-letter encoded paths (e.g. `c--Users-kaa-project`)
- Windows support: fix session index path encoding for backslash separators

## [0.2.4] - 2025-02-09

### Fixed
- Windows support: replace Unix `which` with `where` for CLI detection
- Windows support: accept Windows absolute paths (e.g. `C:\Users\...`) in project validation
- Windows support: fix path traversal guard and project directory encoding for backslash paths
- Windows support: use `os.homedir()` instead of `process.env.HOME` for tilde expansion
- Windows support: fix path separator handling in codex/gemini directory resolution
- Windows support: show PowerShell install command instead of curl/bash

## [0.2.2] - 2025-02-03

### Added
- Relay connection status bar
- Website release process with tag-based deployment

### Fixed
- Sibling tool branches in conversation tree

### Changed
- Simplify Claude, Codex, and Gemini auth to CLI detection only
- Update claude-agent-sdk to 0.2.29

## [0.2.1] - 2025-01-31

### Added
- CLI setup commands for headless auth configuration
- Relay `/online/:username` endpoint for status checks
- Multi-host support for remote access
- Switch host button to sidebar
- WebSocket keepalive ping/pong to RelayClientService
- Host offline modal and tool approval click protection
- Error boundary for graceful error handling
- Terminate option to session menu

### Fixed
- Host picker navigation and relay routes session resumption
- Relay login to set currentHostId before connecting
- DAG branch selection to prefer conversation over progress messages
- Session status event field name and auto-retry on dead process
- Sidebar overlay auto-close logic
- SRP auth hanging on unexpected messages
- Relay reconnection error messages for unreachable server
- Mobile reconnection showing stale session status
- Dual sidebar rendering on viewport resize
- Skip API calls on login page to prevent 401 popups
- Various relay host routing and disconnect handling fixes

### Changed
- Update claude-agent-sdk to 0.2.19
- Rename session status to ownership and clarify agent activity

## [0.1.10] - 2025-01-23

### Fixed
- Handle 401 auth errors in SSE connections
- Fix session stream reconnection on mobile wake
- Fix relay reconnection to actually reconnect WebSocket

### Added
- Connection diagnostics and detailed reconnect logging
- Show event stream connection status in session info modal
