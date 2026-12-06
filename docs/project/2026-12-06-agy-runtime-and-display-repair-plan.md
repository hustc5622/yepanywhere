# Antigravity (`agy`) 运行态管理与会话展示系统性修复计划

> 日期：2026-12-06
> 状态：已实施（单元测试、类型检查与代码规范门禁已通过；待择机部署生效）
> 优先级：P0（消息乱序/未折叠/工具组残留、后台任务误杀） / P1（时间戳倒挂、问卷渲染、终态与模型映射） / P2（工具细节与外部元数据补齐）
> 适用范围：`agy` provider（`packages/server/src/sdk/providers/agy*`、`packages/server/src/sessions/agy-*`）、通用会话展示层（`SessionDisplayService`、`SessionDisplayReducer`、`MessageList`）及外部会话追踪（`ExternalSessionTracker`）
> 事实来源：
> - 线上运行实例构建 `793e7953`（`builtAt: 2026-12-06T07:03:36Z`）
> - 实测会话 1：`b03f3f5a-8649-4636-a993-45ad5fd581d9`（《文档标题优化与重构》）
> - 实测会话 2：`96376992-5a1f-4292-acac-939d3de9a52c`（飞书协议对照文档整理会话）
> - 当前工作树未提交变更差异比对（避免覆盖已有草稿并补齐草稿残余漏洞）

---

## 0. 核心结论总览

针对两次反馈的线上截图与 `agy` 全链路代码审计，共定位出 **9 类根因问题**（其中部分涉及 `SessionDisplayReducer` / `SessionDisplayService` / `MessageList` 的跨 provider 公共逻辑缺陷）：

| 编号 | 现象（对应截图 / 审计项） | 根因定位 | 影响范围 | 优先级 |
| --- | --- | --- | --- | --- |
| **P0-1** | **截图 2**：最终交付总结下方倒挂展开 `8 个工具调用`，且整轮工作过程未折叠为 `◦ 已完成，用时 …` | 1. 线上构建 `extractAgyPayloadCallIds` 把 protobuf 中的工具名 `"call_mcp_tool"` 当作合法 `call_` ID，在 8 个并行步骤中将每批末尾工具的真实 ACP ID 挤出丢失；<br>2. `acknowledgePersisted` 因持久化消息缺少这 8 个 ID，将其永久滞留在 `entry.overlay`，每次 `applySourcePage` 在 `model.restore`（最终回复）**之后**追加回放；<br>3. 旧逻辑以 `replay = false` 回放 overlay 工具，触发 `SessionDisplayReducer.tool()` 将 `model.runtime` 改回 `"running"`，导致整轮无法折叠且末尾工具组保持展开；<br>4. **工作树草稿残余漏洞**：草稿虽修了 `isLikelyAgyCallId`，但新增的 `dropSettledOverlayTools` 依赖 `codexMessagePhase === "final_answer"`（`agy`/`pi`/`mcode` 恒无此字段）及 `5s` 时间窗，在回合结束瞬间无法清理且后续因 `stamp` 不变永不重跑。 | `agy`（及 `pi`/`mcode` 潜在 overlay 残留） | **P0** |
| **P0-2** | **截图 2**：`step 165` 进度文本与 `step 167` 最终总结之间凭空多出 `1 个工具调用 · 1 个成功 · 累计耗时 <1s` | `update_steps` 被映射为 `UpdatePlan`；`SessionDisplayReducer.tool()` 将 `UpdatePlan` / `TodoWrite` / `TodoUpdate` 转为 `plan` notice 后提前 `return`，未记录已消费的 `rawId`；当下一步 `tool_result` 到达 `result()` 时因找不到 `this.tools.get(id)`，兜底调用 `this.tool({ id: rawId })` 凭空造出名为 `"Tool"` 的幽灵工具组并污染工具计数。 | **所有含 `UpdatePlan` / `TodoWrite` 的 provider**（`agy`、`claude`、`cursor`、`pi`、`mcode`） | **P0** |
| **P0-3** | **系统审计**：`run_command` 后台化、`schedule` 定时器、`invoke_subagent` 等待唤醒期间进程易被空闲回收误杀 | `agy acp` 在命令转后台（`WaitMsBeforeAsync` 超时）或启动子 Agent / 定时器时，会先对当前 `toolCallId` 发送 `tool_call_update(status: "completed")`，后续完成通过 `<SYSTEM_MESSAGE>` 唤醒而非再次更新原 `toolCallId`。`agy.ts` 在收到 `"completed"` 时立即 `state.openCalls.delete(id)`，导致回合结束时 `openCalls` 已空（工作树草稿的 `dropNonBackgroundTurnCalls` 也无法挽救），`hasPendingBackgroundWork()` 返回 `false`。 | `agy` 后台命令 / 定时任务 / 子 Agent | **P0** |
| **P1-1** | **截图 1**：消息底部显示 `15:13 1m41s`，而侧栏显示 `15:15`；纯文本单步回复无耗时 | 1. **客户端**：`messageRows.ts` 将 `row.turnTimestamp` 设为首项 `display_process` 的 `startedAt`（即提问时间 `15:13`）；`MessageList.tsx` 在 `isProcessing=false` 时将页脚时间从 `turnEndTimestamp`（`15:15`）切回 `row.turnTimestamp`（`15:13`），耗时却仍算 `1m41s`；`SessionPage.tsx` 在 `waiting-input` / `external` 下同样退回起始时间。<br>2. **服务端 `agy`**：`PLANNER_RESPONSE.created_at` 是该步 LLM 请求**开始时间**而非流式结束时间，末步生成耗时未计入且单步纯文本回合耗时恒为 `0ms`。 | 客户端所有多步回合 + `agy` 时间精度 | **P1** |
| **P1-2** | **截图 2**：`8 个工具调用` 右侧显示 `已知耗时 2s` 而非 `累计耗时`，其中两条 `Read` 无耗时 | `agy acp` 对 `read_file` 发送的实时 `tool_call_update(completed)` 不含 `rawOutput`（无 `Created At` / `Completed At`），且快速本地读取常在同一 40ms 队列批次内发出 `tool_use` 与 `tool_result`，`startMs === endMs` 被 `completionTimestamp` 判为无效耗时。未利用 `state.openCalls` 已记录的起始时间兜底计算 `durationMs`。 | `agy` 实时工具流耗时展示 | **P1** |
| **P1-3** | **截图 1 关联 & 系统审计**：`ask_question` 实时压缩丢字段、历史回放显示 `"No questions"`、宽泛权限规则短路 | 1. 截图 1 会话本身是模型因需用户粘贴 5 个飞书链接（自由文本，不满足 `ask_question` 必填 `options` 约束）而主动用正文提问，并非协议漏调；<br>2. 但真实调用 `ask_question` 时存在三处 bug：`compactDisplayMessage` 白名单漏掉 `questions`；持久化 `tool_result` 缺少 `{ questions, answers }` 结构导致 `AskUserQuestionRenderer` 报 `"No questions"` 且 `isAnsweredQuestion` 失效；`Process.handleToolApproval` 先跑 `checkPermissionRules` 可能无答案自动放行。 | `agy` 交互式问卷全链路 | **P1** |
| **P1-4** | **截图 1 侧栏 & 系统审计**：取消的回合与 `swarm_wait` 显示橙色 `未完成`（`incomplete`）；桌面端活跃会话掉线 | 1. `agy` 取消时不写 `stopReason: "aborted"`，末尾停在 `USER_INPUT` / `tool_calls` / `GENERIC(canceled)`，被 `finishPiDerivation` 误判为 `incomplete` 而非 `interrupted`；<br>2. `swarm_wait` 正常让出控制权时末尾是 `toolResult`，被误判为 `incomplete`；<br>3. `conversation_summaries.db` 的 `CASCADE_RUN_STATUS_RUNNING / _CANCELED / _IDLE` 未接入生命周期与外部运行态探针。 | `agy` 状态徽标与桌面端共存 | **P1** |
| **P1-5** | **系统审计**：模型选择器丢失当前模型与思考档位高亮 | 实时 `init` 发 `model: "gemini-4-neon"` + `reasoningEffort: "high"`，而 `agy-reader.ts` / `agy-store.ts` 持久化写 `model: "gemini-4-neon-high"` + `reasoningEffort: undefined`，导致 `ModelSwitchModal` `modelIdsMatch` 失配。 | `agy` 模型切换弹窗与顶栏徽标 | **P1** |
| **P2-1** | **系统审计**：`edit_file.Edits` 多处编辑 diff 为空、外置 runtime PID 未排除、外部会话来源显示 `未知` | 1. `agy-tools.ts` `edit_file` 只读 `Target`/`Replacement`，忽略 `Edits` 数组；<br>2. `ExternalSessionTracker` 在 `YEP_RUNTIME_MODE=external` 下未排除外置 runtime 管理的 `agy acp` PID；<br>3. 非 Yep 创建会话未推断来源徽标，侧栏显示 `未知`。 | `agy` 工具详情渲染、external runtime、侧栏来源展示 | **P2** |

---

## 1. 现场取证与根因拆解

### 1.1 截图 2（会话 `96376992-5a1f-4292-acac-939d3de9a52c`）完整还原

对磁盘只读 transcript（共 168 步，`step 0` 为 `USER_INPUT`，`step 167` 为最终 `PLANNER_RESPONSE`）与 `conversations/96376992-5a1f-4292-acac-939d3de9a52c.db` 的逐帧核对结果如下：

1. **为什么恰好是这 8 个工具按此顺序挂在最终回复最下方？**
   - 在线上构建 `793e7953` 中，`extractAgyPayloadCallIds` 扫描 protobuf 二进制流中的 `call_` 长度前缀字符串时，将长度 13 字节的工具名 `"call_mcp_tool"` 识别为合法 ID。
   - 单工具步骤中，`"call_mcp_tool"` 排在真实 `call_<digits>` 之后（`ids[0]` 仍正确）；但在**含 `call_mcp_tool` 的多工具并行步骤**中，`"call_mcp_tool"` 插在 `ids[1]` 或 `ids[2]`，把该批次最后一个工具的真实 ACP ID 挤到了 `ids[toolCalls.length]`（越界丢弃）：
     1. `step 14`：挤出 `call_11407887536962475361` → `mcp__lark__docx_v1_document_rawContent`
     2. `step 17`：挤出 `call_12196836916539288031` → `mcp__lark__docx_v1_documentBlock_list`
     3. `step 53`：挤出 `call_16473637616409641777` → `mcp__lark__docx_v1_document_convert`
     4. `step 80`：挤出 `call_12224716238378355343` → `Read .../scratch/batch6.json`
     5. `step 124`：挤出 `call_2040518726470930425` → `mcp__lark__docx_v1_documentBlock_list`
     6. `step 127`：挤出 `call_11046822992320257003` → `Bash python3 - << 'EOF' import json...`
     7. `step 130`：挤出 `call_16141547366504978195` → `Read .../scratch/t3_reqs.json`
     8. `step 158`：挤出 `call_8062047885158599946` → `mcp__lark__wiki_v2_spaceNode_list`
   - 上述 **8 个工具与截图底部 `8 个工具调用` 展开列表从上到下 100% 一一对应**。
   - 因为持久化历史里没有这 8 个 `tool_use_id`，`SessionDisplayService.acknowledgePersisted` 从未将它们从 `entry.overlay` 删除；每次 `applySourcePage` 先回放完 `step 0..167`（含最终总结），再把 `entry.overlay` 中这 8 个工具追加到末尾，并以 `replay = false` 将 `model.runtime` 重新置为 `"running"`，导致整轮无法折叠且末尾工具组默认展开（`displayMode: "steps"`）。

2. **为什么最终总结正上方会出现 `1 个工具调用 · 1 个成功 · 累计耗时 <1s`？**
   - `step 165`（`PLANNER_RESPONSE`）输出了思考块、正文“已完成最终回读与结构核对……”，并调用了 `update_steps()`（归一化后 `name: "UpdatePlan"`，`id: "call_3252944249602330975"`）。
   - `SessionDisplayReducer.tool()` 拦截 `updateplan` 生成 `plan` notice 后直接 `return`，未登记 `call_3252944249602330975`。
   - `step 166`（`GENERIC`）返回 `call_3252944249602330975` 的 `tool_result`（`"OK"`，`durationMs: 0`）。`SessionDisplayReducer.result()` 查不到对应 `tool` 记录，触发 `this.tool({ id: rawId }, runId, undefined, true)`，在 `step 165` 文本与 `step 167` 最终总结之间生成了一个孤立的 `1 个工具调用`（内部名称为兜底 `"Tool"`）。

3. **为什么两条 `Read` 没有 `<1s` 耗时，导致整组显示 `已知耗时 2s`？**
   - 底部 8 个工具来自实时 `entry.overlay`。`agy acp` 对 `read_file` 发送的实时完成事件不含 `rawOutput` 账本时间行，且 `tool_call` 与 `tool_call_update(completed)` 在同一 40ms 轮询周期内紧邻产出，消息时间戳毫秒数相同（`endMs === startMs`），既无 `durationMs` 又无 `completedAt`，使 `timedCount = 6 < 8`，触发 `sessionToolGroupPartialDuration`（`已知耗时`）。

### 1.2 截图 1（会话 `b03f3f5a-8649-4636-a993-45ad5fd581d9`）完整还原

1. **未弹选择卡片原因**：`step 35` 需要用户提供 5 篇飞书文档 URL（开放式输入），而 `agy` 的 `ask_question` 工具 schema 强制要求每个问题提供选择题 `options`（`required: ["question", "options"]`），模型因此合理改用正文 Markdown 列出方式 A/B 并请用户发链接。但代码侧确实存在 `ask_question` 实时压缩与历史回放的结构化渲染缺陷（见 P1-3）。
2. **`21 个工具调用 · 1 个失败` 原因**：`step 24` 调用 `manage_task(kill, TaskId: ".../task-21")` 时，后台搜索任务 `task-21` 已于 2 秒前执行完毕（`status: DONE`），返回 `ERROR`；此外工具总数中混入了 `update_steps` 结果产生的幽灵 `"Tool"` 计数（见 P0-2）。
3. **`15:13 1m41s` vs `15:15` 原因**：第 1 轮从 `15:13:40`（`step 0`）运行到 `15:15:21+`（`step 35`）。回合结束后客户端 `usesLastUpdateTimestamp` 变为 `false`，`MessageActions` 把展示时间从 `turnEndTimestamp`（`15:15`）切回首项 `display_process.timestamp`（即 `15:13`），与 `1m41s` 及侧栏 `15:15` 矛盾。

---

## 2. 当前工作树未提交草稿审计与残余缺口

当前工作树在 `agy-store.ts`、`agy.ts`、`SessionDisplayService.ts` 中已有部分未提交改动。**实施修复时必须保留并在此基础上演进，切勿回滚**，同时补齐以下已确认的残余漏洞：

1. `packages/server/src/sessions/agy-store.ts`：
   - **已有改动**：`isLikelyAgyCallId` 已过滤 `"call_mcp_tool"` 等纯蛇形标识符，并在 `PLANNER_RESPONSE` 缺少 protobuf ID 时向后前瞻 `GENERIC` 步补齐 ID。
   - **残余缺口**：
     - 若模型产生非 `call_`/`toolu_` 前缀的 ACP `toolCallId`（例如 `fc_`、UUID 或其他自定义前缀），`CALL_ID_PREFIXES = ["call_", "toolu_"]` 仍会漏提；需核对 protobuf 中 `toolCallId` 字段结构或扩充合法前缀集。
     - `PLANNER_RESPONSE` 时间戳仍固定用 `step.createdAt`（请求开始时间），未补齐末步完成时间；`ask_question` 结果未构造结构化 `{ questions, answers }`；取消态与 `swarm_wait` 终态未区分。
2. `packages/server/src/display/SessionDisplayService.ts`：
   - **已有改动**：新增了 `SETTLED_DISPLAY_ACTIVITIES`、`settledProseFileTurn` 与 `dropSettledOverlayTools`。
   - **残余缺口**：
     - `dropSettledOverlayTools` 用 `message.codexMessagePhase === "final_answer"` 计算 `latestPersistedFinalAnswerMs`，对 `agy`/`pi`/`mcode` 永远为 `-Infinity`；
     - `cutoff = Date.now() - 5_000` 在回合刚结束的唯一一次强制 `refresh(entry, true)` 中不会命中最后 5 秒内的工具，随后 `poll()` 因磁盘 `stamp` 未变提前返回，导致未匹配的 overlay 工具依然卡死或被重复计入 `foldBlock`；
     - `compactDisplayMessage` 仍漏保 `AskUserQuestion` 的 `questions` 字段。
3. `packages/server/src/sdk/providers/agy.ts`：
   - **已有改动**：新增 `AGY_BACKGROUND_CAPABLE_TOOLS` 与 `dropNonBackgroundTurnCalls()`。
   - **残余缺口**：`streamTurn` 在 L1514–1520 收到 `status === "completed"` 时**立即执行了 `state.openCalls.delete(update.toolCallId)`**。而 `agy` 的后台命令（`WaitMsBeforeAsync` 超时转后台）、`schedule`、`invoke_subagent` 在交回模型时都会发 `status: "completed"`，导致回合结束前 `openCalls` 就已被清空，`dropNonBackgroundTurnCalls()` 形同虚设。

---

## 3. 分阶段修复方案

### Phase 1（P0）：彻底修复工具展示错位、幽灵工具组与后台保活

#### 1.1 修复 `UpdatePlan` / `TodoWrite` / `TodoUpdate` 的幽灵 `"Tool"` 工具组
- **文件**：`packages/server/src/display/SessionDisplayReducer.ts`
- **改动设计**：
  1. 在 `SessionDisplayReducer` 实例上新增 `private ignoredTools = new Set<string>()`（存 `${runId}:${rawId}` 与 `rawId`）。
  2. 在 `tool()`（L866–890）命中 `["updateplan", "todowrite", "todoupdate"]`（以及 Codex `isCodexAgentWaitTool` L855）提前 `return` 前，将 `id`（`displayToolId(runId, rawId)`）和 `rawId` 记入 `this.ignoredTools`。
  3. 在 `result()`（L1029–1039）入口处，若 `this.ignoredTools.has(id) || this.ignoredTools.has(rawId)`，直接 `return`，不再触发 `!tool -> this.tool({ id: rawId }, ...)` 幽灵步骤生成。
- **预期效果**：彻底消除 `update_steps` / `TodoWrite` 产生的 `1 个工具调用`（`"Tool"`）幽灵卡片，并修正折叠条 `toolCount` 虚高问题。

#### 1.2 修复 `SessionDisplayService` 对 `agy`/`pi`/`mcode` 已结算回合的 overlay 对账与收敛
- **文件**：`packages/server/src/display/SessionDisplayService.ts`
- **改动设计**：
  1. **修正 `dropSettledOverlayTools` 的最终回复边界判定**：
     - 对 `proseFromFile`（`agy`/`pi`/`mcode`），不再只看 `codexMessagePhase === "final_answer"`；当 `settledProseFileTurn === true` 时，取持久化 `page.messages` 中最后一条非空消息的时间戳 `latestPersistedMessageMs`（以及回合已结算事实：无未认领的新 user prompt 且 `controlState` 非活跃）。
     - 只要当前回合已经结算（`settledProseFileTurn === true`）且持久化页已包含本轮产出（`page.messages.length > 0`），属于已结算回合的所有未匹配 `tool_use` / `tool_result` overlay 条目应**立即退役**（仅当进程仍在 `in-turn` / `waiting-input` 或存在尚未被持久化认领的新 user prompt 时才保留 live overlay 工具）。
  2. **防止 `cutoff` 死锁**：
     - 若 `entry.overlay` 中仍有因短暂写入窗口（如 `dropUnclaimedPrompts` 5s 保护期）暂留的条目，即使 `source.stamp` 未变化，在保护期到期后也必须允许 `poll` 执行一次收尾清理并 `flush`，绝不让临时状态永久冻结在快照缓存中。
  3. **防御性兜底**：在 `applySourcePage` 中，若 `settledProseFileTurn === true`，确保 `model.setRuntime(page.activity)` 在 overlay 回放之后依然保持权威终态，不允许历史残留工具把 `runtime` 篡改回 `"running"`。

#### 1.3 加固 `agy-store` Call ID 提取完备性
- **文件**：`packages/server/src/sessions/agy-store.ts`
- **改动设计**：
  1. 保留并单测加固工作树中的 `isLikelyAgyCallId`（排除 `"call_mcp_tool"`、`"call_id"`、`"calling"` 等非 ID 词汇）及 `PLANNER_RESPONSE -> GENERIC` 前瞻逻辑。
  2. 扩展 `CALL_ID_PREFIXES` 支持更多底层模型可能透出的工具 ID 前缀（如 `"call_"`, `"toolu_"`, `"fc_"`, `"chatcmpl-tool-"`），并在并行步骤 `ids.length > step.toolCalls.length` 时优先与后续紧邻 `GENERIC` 步的 `ownId` 做交集对齐，彻底杜绝 protobuf 载荷中无关字符串穿插导致的位移错配。

#### 1.4 修复 `AgyProvider` 后台任务 / 定时器 / 子 Agent 保活跟踪
- **文件**：`packages/server/src/sdk/providers/agy.ts`、`packages/server/src/sessions/agy-store.ts`
- **改动设计**：
  1. 在 `AgySessionState` 中新增 `backgroundTasks: Map<string, number>`（记录活跃后台单元 ID -> 启动时间戳，受 `AGY_BACKGROUND_WORK_MAX_AGE_MS` 上限保护）。
  2. **识别后台单元启动**：
     - `run_command`：当 `tool_call_update(completed)` 的输出匹配后台化提示（如 `running as a background task with task id: <taskId>`）或 `IsDaemon: true` 时，将 `<taskId>` 记入 `state.backgroundTasks`；当调用 `manage_task(Action: "kill", TaskId)` 成功时移除。
     - `schedule`：调用成功时登记定时任务句柄；`manage_task(kill)` 或单次定时器触发唤醒后移除（`IsDaemon: true` 除外）。
     - `invoke_subagent` / `run_workflow`：调用成功返回子会话 ID 或后台 workflow 时登记，收到对应 `<SYSTEM_MESSAGE>` 完成通知或 `manage_subagents(kill / kill_all)` 时移除。
  3. **识别后台单元收敛**：
     - 当 agent-initiated turn 被唤醒并读取 `transcript_full.jsonl` 新增的 `SYSTEM_MESSAGE` 步（或收到取消/进程退出）时，清理已送达结果对应的后台任务记录；用户主动 `interrupt()` 取消时同步清理非守护任务。
  4. **`hasPendingBackgroundWork()`**：同时检查未决 `openCalls`、`backgroundTasks`、`/swarm` 活跃成员与 `sideConversations.isOpen`，确保等待后台唤醒期间：
     - 会话生命周期正确映射为 `background` 而非误判完全空闲；
     - `Supervisor` 空闲回收器不会在后台命令/定时器/子 Agent 完成前 kill `agy acp` 进程。

---

### Phase 2（P1）：修复时间戳与耗时、实时 `Read` 计时、`ask_question` 全链路、终态徽标与模型映射

#### 2.1 修复消息底部时间倒挂与 `agy` 末步/单步耗时
- **文件**：
  - `packages/client/src/components/MessageList.tsx`
  - `packages/client/src/pages/SessionPage.tsx`
  - `packages/client/src/components/__tests__/MessageList.test.tsx`
  - `packages/server/src/sessions/agy-store.ts`
  - `packages/server/src/routes/session-display.ts`
- **改动设计**：
  1. **客户端 `MessageList.tsx`**：
     - 已完成（`!usesLastUpdateTimestamp`）的 `assistant-turn` 页脚 `MessageActions` 传入 `timestamp={turnEndTimestamp}`（即 `getLatestTimestamp(row.turnTimestamp, row.turnUpdatedAt)`，在非活跃态下依然严格排除瞬态 `lastActivityAt` 心跳，不污染历史回合），使已完成回复底部展示**本轮回复完成时间（如 `15:15`）**，与旁边的总耗时（`1m41s`）和侧栏会话时间（`15:15`）完全一致；仅在 `usesLastUpdateTimestamp` 为 `true` 时保留 `timestampIsLastUpdate={true}`（“更新于 …”动态前缀）。
     - 同步更新 `MessageList.test.tsx` 中针对多消息已完成回合的时间断言（保留“非活跃时不读取 `streamActivity`”的核心契约，将已完成回合预期值从首条中间消息时间 `firstUpdate` 更新为末条完成时间 `secondUpdate`）。
  2. **客户端 `SessionPage.tsx`**：
     - 将传给 `MessageList` 的运行态判定覆盖 `in-turn`、`waiting-input` 以及 `status.owner === "external"`，避免审批等待或外部进程执行期间计时器提前冻结。
  3. **服务端 `agy-store.ts`**：
     - 在 `buildAgyPiSession` 处理 `PLANNER_RESPONSE` 时：若存在下一步（`steps[index + 1]`），可用下一步的起始时间（如紧随其后的 `GENERIC` `Created At`）作为该规划步的完成上界；若该 `PLANNER_RESPONSE` 是整份已静止会话的最后一步（无 `toolCalls`），且 `options.updatedAtMs`（来自 `conversation_summaries.last_modified_time` 或 transcript `mtime`）晚于 `step.createdAt`（且差值在合理单步生成上限内，例如 `<= 30 min`），用其作为最终回复消息的完成时间戳。这样单步纯文本回复也能准确展示 LLM 生成耗时，多步回合不再漏算最后一步生成时间。

#### 2.2 补齐 `agy` 实时工具调用（特别是 `read_file`）的耗时兜底
- **文件**：`packages/server/src/sdk/providers/agy.ts`
- **改动设计**：
  - `state.openCalls` 已记录每个 `toolCallId` 首次出现时的 `startedAtMs`（`Date.now()`）。
  - 在 `streamTurn` 调用 `convertAgyUpdate` 之前读取 `const startedAtMs = state.openCalls.get(update.toolCallId)`，传入 `convertAgyUpdate` -> `toolResultMessage`。
  - 当 `readAgyToolTiming(rawOutput).durationMs === undefined` 且 `startedAtMs !== undefined` 时，兜底填入 `durationMs: Math.max(0, Date.now() - startedAtMs)`。
  - 这样即使 `read_file` 无 `rawOutput` 且在 `< 1ms` 内完成，`tool_result` 仍携带 `durationMs: 0`（渲染为 `<1s`），整组汇总正常显示 `累计耗时` 而非 `已知耗时`。

#### 2.3 修复 `ask_question` 实时压缩、持久化回放与权限短路
- **文件**：
  - `packages/server/src/display/SessionDisplayService.ts`
  - `packages/server/src/sessions/agy-store.ts`
  - `packages/server/src/sessions/agy-tools.ts`
  - `packages/server/src/sessions/normalization.ts`
  - `packages/server/src/supervisor/Process.ts`
- **改动设计**：
  1. **`compactDisplayMessage`（`SessionDisplayService.ts` L713–736）**：在保留数组字段白名单中加入 `"questions"`（截断条数上限与 `plan`/`todos` 一致）以及回答字段 `"answers"`，确保实时流 overlay 不擦除 `AskUserQuestion` 题干与选项。
  2. **持久化回放结构化（`agy-store.ts` + `normalization.ts`）**：
     - 在 `buildAgyPiSession` 中，为 `ask_question` 保存其归一化后的 `questions` 输入；当匹配到对应的 `GENERIC` 结果步时，解析 `agy` 写入的用户回答文本/JSON，构造 `{ questions, answers }` 挂到 `PiToolResultMessage.details`（并在 `normalization.ts` 转换为 normalized `Message` 时映射至 `toolUseResult`）。
     - 确保历史刷新后 `AskUserQuestionRenderer` 正确展示已选答案，不再退化为 `"No questions"`，且 `messageRows.ts` 的 `isAnsweredQuestion` 能正确切分 `↳ Continued after your answer`。
  3. **权限规则豁免（`Process.ts` `handleToolApproval` L1789–1796）**：将 `toolName === "AskUserQuestion"`（及交互式 `ExitPlanMode`）的分支移到 `this.checkPermissionRules(toolName, input)` **之前**，禁止自动审批规则无答案短路用户问卷。

#### 2.4 修复取消态 / `swarm_wait` 终态判定与 `CASCADE_RUN_STATUS_*` 外部探针接入
- **文件**：
  - `packages/server/src/sessions/agy-store.ts`
  - `packages/server/src/sessions/agy-reader.ts`
  - `packages/server/src/sessions/normalization.ts`
  - `packages/server/src/supervisor/ExternalSessionTracker.ts`
- **改动设计**：
  1. **区分 `interrupted` 与 `incomplete`**：
     - 在 `agy-store.ts` / `agy-reader.ts` 中综合两类证据判定用户中断：
       - `record.status === "CASCADE_RUN_STATUS_CANCELED"`（或 `_CANCELLED`）；
       - 末尾 `GENERIC` 步骤包含 `agy` 取消/拒绝特征文本（如 `Tool execution was canceled`、`cancelled by user`、`user denied permission`）。
     - 命中时将持久化 `lastTurnStatus` 显式标为 `"interrupted"`（侧栏渲染为 `已中断` 而非橙色 `未完成`）。
  2. **修正 `swarm_wait` 让出控制权时的终态**：
     - 当 `isAgyTranscriptYielded` 因已完成的 `swarm_wait` 返回 `true` 且无活跃外部/内部运行态时，覆盖 `derivePiSession` 的 `endsMidTurn -> incomplete`，按正常等待唤醒/已完成让出处理，消除误报的 `未完成`。
  3. **接入 `CASCADE_RUN_STATUS_RUNNING` 辅助桌面端外部活跃检测**：
     - Antigravity Desktop IDE 运行会话时本机无独立 `agy` CLI 进程，`externalProcessProbe` 无法命中。在 `ExternalSessionTracker` 检查 `agy` 会话存活时，若 `findAgySessionRecord` 返回 `status === "CASCADE_RUN_STATUS_RUNNING"` 且 `updatedAtMs` 在合理活跃窗口内（如最近数分钟内有更新），维持外部活跃态；一旦变为 `CASCADE_RUN_STATUS_IDLE` / `_CANCELED` 立即收敛。

#### 2.5 统一 `agy` 持久化与实时的 `model` / `reasoningEffort` 拆分契约
- **文件**：
  - `packages/server/src/sessions/agy-reader.ts`
  - `packages/server/src/sdk/providers/agy-models.ts`
  - `packages/client/src/components/ModelSwitchModal.tsx`
- **改动设计**：
  1. 在 `agy-models.ts` 导出纯函数 `splitPersistedAgyModel(rawModel: string): { model: string; reasoningEffort?: string }`（基于已知家族与单档家族 `AGY_SINGLE_TIER_FAMILIES` 规则：如 `"gemini-4-neon-high"` 拆分为 `{ model: "gemini-4-neon", reasoningEffort: "high" }`，而单档家族如 `"claude-sonnet-4-6"` 保持原样不拆）。
  2. 在 `agy-reader.ts` 生成 `SessionSummary` 与 `Session` 元数据时调用该拆分函数填充 `model` 与 `reasoningEffort`，与 `AgyProvider` 实时 `init` 事件保持 100% 同构。
  3. 客户端 `ModelSwitchModal.tsx` 的 `modelIdsMatch` 增加防御性兼容，确保旧缓存或带档位后缀的 slug 也能正确高亮当前模型与思考档位。

---

### Phase 3（P2）：补齐工具参数映射、外置 Runtime PID 排除与会话来源标识

1. **`edit_file` 多片段编辑 `Edits` 映射**（`packages/server/src/sessions/agy-tools.ts` L238–267）：
   - 当 `native.Target` 为空且 `Array.isArray(native.Edits)` 时，按 `multi_replace_file_content` 同构方式将 `Edits: [{ Target, Replacement }]` 拼接映射至 `old_string` / `new_string`（同时保留原始 `Edits` 供支持多段 diff 的渲染器使用）。
2. **`ExternalSessionTracker` 外置 Runtime（`YEP_RUNTIME_MODE=external`）兼容**（`packages/server/src/supervisor/ExternalSessionTracker.ts`）：
   - 查询外部未纳管进程时合并 `RuntimeClient` 报告的受管 `pid` 集合，避免把外置 runtime 冷启动的 `agy acp` 误判为外部 CLI 会话；在 `getSessionStatus` 中补齐外置 `runtimeProcess` 的 `processState`、`hasPendingBackgroundWork` 与 `lastTurnOutcome` 透传。
3. **非 Yep 创建会话的来源标识**（`packages/server/src/sessions/agy-reader.ts`）：
   - 对无 Yep 持久化元数据记录的原生 `agy` 会话标记默认外部来源（如 Antigravity CLI/IDE 来源标签），避免侧栏大量显示无意义的 `未知`。

---

## 4. 验证与回归测试矩阵

所有代码改动完成后，严格在沙箱内执行聚焦测试与静态检查（不触碰线上运行服务、不以读写方式打开 `~/.gemini/antigravity-cli` 下的 SQLite）：

1. **服务端单元测试**：
   - `packages/server/test/sessions/agy-store.test.ts`：
     - 多工具并行含 `call_mcp_tool`（复现 `96376992` 的 8 组并行混合工具）时 `extractAgyPayloadCallIds` 精确提取全部真实 ID、零位移；
     - `PLANNER_RESPONSE` 末步完成时间推导与单步非零耗时；
     - `ask_question` 结构化 `{ questions, answers }` 回放；
     - `CASCADE_RUN_STATUS_CANCELED`、工具取消文本与 `swarm_wait` 的 `lastTurnStatus` 判定；
     - 模型家族与 `reasoningEffort` 拆分测试。
   - `packages/server/test/display/`（新增或扩充 `SessionDisplayReducer` & `SessionDisplayService` 测试）：
     - `UpdatePlan` / `TodoWrite` / `TodoUpdate` 紧跟 `tool_result` 时**不生成**幽灵 `"Tool"` `tool_group`，且折叠 `toolCount` 不计入 `UpdatePlan`；
     - `agy` 回合刚结束（`< 50ms`，远小于 `5s`）触发 `refresh(entry, true)` 时，即使存在未匹配 ID 的 live overlay 工具，也不会追加到最终回复下方、不会把 `runtime` 改回 `"running"`、不会导致折叠失败或 `toolCount` 翻倍；
     - `compactDisplayMessage` 保留 `AskUserQuestion` 的 `questions` 与 `answers`。
   - `packages/server/test/sdk/providers/agy.test.ts` & `agy-agent-turn.test.ts`：
     - `run_command` 后台化（返回 `task id` 且 ACP `status: "completed"`）、`schedule`、`invoke_subagent` 在等待唤醒期间 `hasPendingBackgroundWork() === true`，收到完成唤醒或 `interrupt()` 后恢复 `false`；
     - 实时 `read_file` 无 `rawOutput` 时通过 `openCalls` 起始时间兜底填充 `durationMs >= 0`。
   - `packages/server/test/supervisor/`：
     - `Process.handleToolApproval` 在配置宽泛 allow 规则时仍正常挂起 `AskUserQuestion` 等待用户作答。
2. **客户端单元测试**：
   - `packages/client/src/components/__tests__/MessageList.test.tsx`：验证已完成多步回合页脚显示 `turnEndTimestamp`（完成时间）而非首项开始时间，且不混入空闲态 `lastActivityAt`；运行态/等待输入态显示动态更新时间。
   - `packages/client/src/components/__tests__/ModelSwitchModal.test.tsx`（或对应模型匹配单测）：验证 `agy` 模型与思考档位高亮匹配。
3. **全仓门禁与规范检查**：
   ```bash
   pnpm lint
   pnpm lint:typography
   pnpm typecheck
   pnpm test
   ```
4. **文档与变更记录**：
   - 按 `AGENTS.md` 规范同步更新 `CHANGELOG.md` 的 `[Unreleased]` 章节与 `docs/project/antigravity.md` 专题说明。

---

## 5. 上线与热叠加（`hot-apply`）评估

根据 `AGENTS.md` 热叠加档位规则，本计划涉及的变更跨三个档位：

| 档位 | 涉及文件 | 在线会话影响 | 建议上线方式 |
| --- | --- | --- | --- |
| `client` | `MessageList.tsx`、`SessionPage.tsx`、`ModelSwitchModal.tsx` | 零中断 | 可随时通过 `pnpm hot-apply --check` 确认无误后零中断叠加（注意：由于 `hot-apply` 基于已部署 `build.gitCommit` 计算全量工作树 diff，若工作树同时存在服务端改动，会推导为 `shell` 或 `runtime` 档） |
| `shell` | `SessionDisplayReducer.ts`、`SessionDisplayService.ts`、`agy-store.ts`、`agy-reader.ts`、`agy-tools.ts`、`normalization.ts`、`ExternalSessionTracker.ts` | `external` runtime 下零中断；`embedded` runtime 下重启 web/API | 先执行 `pnpm hot-apply --check` 检查当前部署形态；若需 `--allow-shell`，须先征得用户明确授权 |
| `runtime` | `sdk/providers/agy.ts`、`sdk/providers/agy-models.ts`、`supervisor/Process.ts` | 会中断当前活跃 turn | **严禁在有活跃会话时强行 `--allow-runtime`**；待所有线上会话 idle 并取得用户明确同意后，执行标准部署 `scripts/deploy.sh --server-only` |
