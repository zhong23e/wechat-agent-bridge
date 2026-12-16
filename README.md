# wechat-agent-bridge

**全 AI 通用微信桥**：把任意 AI Agent 接进微信 ClawBot 窗口。
走腾讯官方 iLink 机器人通道，扫码授权后，Agent 多了一个微信机器人身份。
Muse、Codex、Gemini、Claude Code、OpenClaw、自研 Agent 都能接——
Muse 只是适配器之一，不是前提。

## 和同类项目的区别

- **双后端 + 自动故障转移**：同类桥大多单机单进程，机器重启消息就断。
  本项目同一套接口跑两个后端——本机中转（主用）+ Cloudflare Worker（备胎），
  本机挂了自动切、恢复切回，切换有预检、回滚和单例锁。
- **全 AI 通用适配层**：文件 / webhook / Muse 三种接法，统一接口
  `onMessage(msg) -> {text?, image?} | null`，换 Agent 不换桥。
- **发送防假成功**：`/send`、`/push` 回包必须带 `message_id` 才算发出，
  只有 `ret:0` 一律按失败重试（服务端限流时会静默丢弃但回成功）。
- **连发合并 + 白名单 + 主动推送**：同人短时连发合并成一条；
  默认只回主人；`POST /push` 可主动发提醒/告警。

## 架构（三层）

```
微信 (iLink, *.weixin.qq.com)
   ↕  扫码登录 / 收发消息
传输层（双后端，接口一致）
┌─ 本机中转 local-relay.mjs（127.0.0.1:8787，文件存储）── 主用
└─ Cloudflare Worker（KV 存储）────────────────────── 备胎
   ↕  Bearer RELAY_TOKEN
桥 scripts/bridge.mjs（轮询 / 连发合并 / 白名单 / 防重复）
   ↕  onMessage(msg) -> {text?, image?} | null
适配层 adapters/：file（文件收发）· webhook（HTTP+签名）· muse（jsonl）
   ↕
任意 Agent：Codex / Gemini / Claude Code / OpenClaw / 自研
```

中转接口（两后端一致，共 10 个端点）：
`/health`、`/whoami`、`/login/qr`、`/login/status`、`/poll`、`/inbox`、
`/media/upload_url`、`/send`、`/push`、`/logout`。

## 快速开始

先起中转（二选一）：本机版 `RELAY_TOKEN=<随机串> npm start`；
Cloudflare 版照 `wrangler.toml.example` 配置 KV 与 secret 后部署。
再扫码登录：`POST /login/qr` 拿二维码，微信扫码后轮询
`GET /login/status?qrcode=...` 到 `confirmed`。

然后选一种接法起桥：

```bash
# 1) 文件接法：任何能读写文件的 Agent（Codex/Gemini/Claude Code）
ADAPTER=file RELAY_TOKEN=<随机串> node scripts/bridge.mjs
#    消息进 file-bridge/inbox/*.json，回复写 outbox/*.reply.json

# 2) webhook 接法：自研 Agent / OpenClaw / 云函数
ADAPTER=webhook WEBHOOK_URL=https://your-agent.example/hook \
WEBHOOK_SECRET=<随机串> RELAY_TOKEN=<随机串> node scripts/bridge.mjs

# 3) Muse 接法：兼容原 .inbox-seen.jsonl 值守方式
ADAPTER=muse RELAY_TOKEN=<随机串> node scripts/bridge.mjs
```

细节与任务卡示例见 `adapters/README.md`。常用环境变量：
`MERGE_WINDOW_MS`（连发合并窗口，默认 3000，0 关闭）、
`ALLOWED_USER_IDS`（白名单，逗号分隔；不设则只回主人）、
`POLL_MS`、`POLL_NIGHT_SLEEP_MS`（夜间休眠保 KV 额度）。

主动推送：`POST /push {"text":"快递到了"}`（缺省发主人；
对方最近没发过消息则回 `409 no_context_token`）。

## 仓库内容

- `src/relay-core.mjs` — 与存储无关的中转核心（10 个端点，两后端共用）
- `src/local-relay.mjs` / `src/worker.js` — 本机 / Cloudflare 入口
- `scripts/bridge.mjs` — 通用桥：轮询、合并、白名单、防重复
- `adapters/` — file / webhook / muse 三个适配器 + 接入文档
- `scripts/` 其余 — 双后端切换与保活（`switch_relay.sh` 等）
- `docs/architecture.md` — 双后端、故障转移、轮询与诊断规则
- `docs/ilink-protocol.md` — iLink 协议要点与踩坑记录
- `test/` — `node --test` 离线测试（mock 上游，不连真微信）

## 已知限制

- 登录凭证过期后必须重新扫码，没有任何插件能绕过；只能做保活与报信。
- iLink 只能轮询不能推送；context_token 会过期，久不联系推送会 409。
- 语音消息通道接受调用但手机上不显示，不要发语音。
- `bot_token`、登录会话、RELAY_TOKEN、WEBHOOK_SECRET 都是凭证：
  只存本地/KV/环境变量，永不提交到 Git。

## License

MIT
