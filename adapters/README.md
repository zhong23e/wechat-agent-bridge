# 适配器：把任意 AI Agent 接进微信

三层架构里，适配层只做一件事：**收一条规范化消息，返回一条回复**。

```js
// 统一接口
onMessage(msg) -> { text?, image? } | null
// msg: { message_id, from_user_id, to_user_id, context_token,
//        create_time_ms, text, item_list, message_ids[] }
// 返回 null = 不回复（或已通过 POST /send 自行回复）
```

连发合并、白名单、防重复、回复发送都在 `scripts/bridge.mjs`，
适配器不用管。启动：`ADAPTER=file|webhook|muse node scripts/bridge.mjs`。

## 1. file —— 通用文件收发（任何能读写文件的 Agent）

```
ADAPTER=file FILE_BRIDGE_DIR=./file-bridge node scripts/bridge.mjs
```

- 消息落 `file-bridge/inbox/<message_id>-<from_user_id>.json`（原子写）。
- Agent 认领后写 `file-bridge/outbox/<同名>.reply.json`，内容 `{"text":"..."}`。
- 回件 JSON 请用 UTF-8 并原子发布。未通过 UTF-8 或 JSON 校验时不会提交回件；请修正该回件，不要再次执行同一个任务。
- Agent 也可在项目目录运行 `npm run task-reply -- --task <inbox-basename> --file ./report.pdf`，或用 `--text` 提交文字。命令核对活动任务，只原子发布一次且不覆盖，返回 `queued_locally`，不会自行发微信。
- 桥前台只短等，后台继续看回件。`FILE_REPLY_TIMEOUT_MS`（默认 120 秒）加 15 分钟是同一绑定下的恢复窗口。
- 普通附件首次发送使用已经验证的原私聊上下文；附件与说明分开，一件一次。需要同步升级桥和中转，并用升级后从原微信窗口发来的新任务验证。上下文缺失或绑定已变更时不发；无上游确认时不重发、不清理产物。
- 主人可在原绑定的原私聊用 `/status` 查进度，或用 `/cancel F-XXXXXXXXXX` 在提交前停止等待和回传。后端未确认停止时不会显示已取消。可选进度信号及重启边界见 [Muse 接入指南第 9 节](../docs/muse-wake.md#9-普通文件任务的接单与投递状态)。

适合：Codex / Claude Code / Gemini 这类在本地目录里干活的 Agent，
给它一个任务卡即可（示例见下）。

## 2. webhook —— HTTP 回调（自研 Agent / 任何有 HTTP 服务的运行时）

```
ADAPTER=webhook WEBHOOK_URL=https://your-agent.example/hook \
WEBHOOK_SECRET=<随机串> node scripts/bridge.mjs
```

- bridge 把 msg JSON POST 到 `WEBHOOK_URL`，带签名头
  `X-Relay-Signature: sha256=<HMAC-SHA256(secret, 原始 body) hex>`，
  若 Webhook 会返回本地附件路径，建议设置 `WEBHOOK_OUTPUT_DIR` 为该助手的专用输出目录。相对路径从这里解析；无法核验在该目录内的文件不读取、不上传，并留下 `webhook_output_refused`，不会自动重跑助手。留空时保留旧用法，只接信任的 Webhook。接收方务必验签再处理。URL 直接填最终接收地址；桥不跟随 Webhook 重定向，也不会为这种未确认结果重新调用助手。
- 同步回复：响应 200 + `{"text":"..."}`，bridge 代发。
- 异步回复：响应 200/204 空体，Agent 干完活自己调中转
  `POST /send`（带 `to_user_id` + `context_token`）或 `POST /push`。
- 明确收到 4xx（429 除外）时不会自动补请求，直接保留为死信；修正配置并核实后可人工重投。 若本地死信落盘暂时失败，桥先处理完已取的批次，然后暂停拉新，只重试保存本地失败记录，不重跑 Agent。此时若进程被强杀，仍不能保证内存中的诊断记录已保存。
- 429 会做有限退避；5xx 只有在助手能证明尚未接单、并返回 `X-Relay-Agent-Outcome: not_accepted` 时才重试。普通 5xx、断线、无效成功正文均记为 `webhook_delivery_unknown`，不会自动重发。达到后端重试上限后只记录，不再开启一轮。
- `X-Relay-Delivery-Id` 和 `X-Relay-Attempt` 可关联同一次桥派发内的网络尝试；下一项独立工作会用新的 ID。它们不是身份认证或跨重启去重凭证，仍应验证请求签名。
- 本地 Webhook 示例可选 `admit(message)` 检查容量，必须在启动 Agent 前无副作用地判断。返回 `false` 是 429，抛错或无效结果明确未接收；Agent 已启动后的异常仍视为结果不明。
- Bridge 在签名和请求前限制序列化 JSON 为 2 MiB；超限只记录本地拒绝 `webhook_input_too_large`，不向 Agent 提交，也不会截断原文。
- 已证实未接单的响应如包含 `Retry-After`，桥不会提前重试；超过 8 秒的提示将保留为待人工查看的明确失败，不会阻塞整个处理循环。
- Webhook 若已经接单，但执行或生成回包的结果无法确认，可返回 HTTP 409 和 `X-Relay-Agent-Outcome: unknown`。新版会留作结果不明，既不自动重试也不交给普通重投；本地示例在回调抛错、缺回包或无法序列化时按此处理。明确的空 200／204 仍只用于主动确认异步接单。返回非空 JSON 必须包含实际回复字段，解压后最多 2 MiB（过大保留为结果不明，附件请用路径或媒体元数据）；仅返回 `{"ok":true}` 或空对象不会算接单，也不会自动再请求。
- `npm run requeue` 无参数只查看；指定编号或明确传 `--all` 才重投，两种方式都跳过未知结果。先在 Webhook 服务端核实原任务是否已经执行。 如果显示 `requeue_transfer_pending`，先停止重投。所选记录保存在当前绑定私有的 `.run/requeue-transfer.json`，不会自动重放或显示正文；用 `npm run requeue -- --transfer` 查看两份本地记录（`null` 表示该文件读不到），再核对原会话，不能把记录直接再发一次。参见 [HTTP 对非幂等请求的重试约定](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.2.2)。
- 人工重投和已经开始的重试保留原任务内容，不会把新到的聊天消息合并进这个旧请求。旧请求如果带可核验的绑定标记，登录已变更或无法验证时不交给助手；即使是刚缓冲的普通请求，已确认它来自旧登录时也不继续转交。此类请求留在死信供核对；普通重投不再自动拾取这类记录。桥与中转均升级后，已交给助手的旧登录任务如果在换绑后才走桥回件，会在申请附件上传或提交微信之前拦住，记为 `reply_binding_changed`；申请途中换绑也不把旧票据交给桥。不影响旧版无绑定证明的请求，也无法撤回已开始的上游提交。桥在取走手动队列前先保存一份私有派发记录；桥崩溃而结果未确认时，重启不会自动重放这份记录。`npm run requeue -- --list` 的未结派发数量只供核对原任务，不是送达凭证；有旧派发未核实时，新重投仍保留在队列中。用 `npm run requeue -- --dispatch` 查看脱敏编号；停桥并核对原对话后，`npm run requeue -- --review-dispatch <编号>` 只归档私有证据、解除该笔挂起，不会发送或重新运行。队列文件无法验证、超过 32 MiB 或已满时，不覆盖旧内容；正常退出时无法追加的余项，在磁盘可用时另存私有恢复批次；用 `npm run requeue -- --shutdown-holds` 查看统计。它不会作为待重试队列使用；仍然无法保存的项会明确报错。

适合：OpenClaw、自研服务、云函数、任何能起 HTTP 端点的 Agent。

## 3. muse —— Muse 专用（兼容原行为）

```
ADAPTER=muse node scripts/bridge.mjs
```

消息追加到项目目录 `.inbox-seen.jsonl`（`replied:false`），
Muse 的值守循环读文件、自己调 `/send` 回复。原 `scripts/poller.mjs`
仍可单独用，行为一致。

## 给 Agent 的任务卡示例（目标/边界/验收，不写死步骤）

把下面这段发给你的 Agent（Codex / Gemini / Claude Code 均可）：

> 目标：接管 `file-bridge/inbox/` 里的微信消息并回复。
> 你是这个微信机器人的大脑：读 inbox 里的 JSON（text 是用户原话），
> 想好回复后写 `file-bridge/outbox/<同名>.reply.json`，格式 `{"text":"..."}`。
> 边界：只处理 inbox 里出现的文件；不要改 bridge 和中转的代码；
> 回复用简体中文、口语化、别太长；拿不准的事就直说拿不准，不要编。
> 验收：我发一条微信，你的回复出现在微信里，且 inbox/outbox 对应文件被清掉；
> 连发三条短消息时你收到的是合并后的一条。

## 主动推送（所有适配器通用）

Agent 想主动发消息（提醒、告警、日报）：

```
POST /push   Authorization: Bearer <RELAY_TOKEN>
{"text": "快递到了"}            // 缺省发主人
{"text": "...", "to_user_id": "..."}
```

前提：对方最近给机器人发过消息（中转缓存了其 context_token）；
没有缓存回 `409 no_context_token`。发送成功只认回包里的 `message_id`。
