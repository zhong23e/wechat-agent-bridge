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
- bridge 读到回复就发微信并删两个文件；`FILE_REPLY_TIMEOUT_MS`
  （默认 120 秒）内没回复则放弃回复、inbox 文件保留，不重投。

适合：Codex / Claude Code / Gemini 这类在本地目录里干活的 Agent，
给它一个任务卡即可（示例见下）。

## 2. webhook —— HTTP 回调（自研 Agent / 任何有 HTTP 服务的运行时）

```
ADAPTER=webhook WEBHOOK_URL=https://your-agent.example/hook \
WEBHOOK_SECRET=<随机串> node scripts/bridge.mjs
```

- bridge 把 msg JSON POST 到 `WEBHOOK_URL`，带签名头
  `X-Relay-Signature: sha256=<HMAC-SHA256(secret, 原始 body) hex>`，
  接收方务必验签再处理。
- 同步回复：响应 200 + `{"text":"..."}`，bridge 代发。
- 异步回复：响应 200/204 空体，Agent 干完活自己调中转
  `POST /send`（带 `to_user_id` + `context_token`）或 `POST /push`。
- 5xx/网络错误指数退避重试（默认 4 次）；最终失败消息进重试队列，
  不会被标记已处理。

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
