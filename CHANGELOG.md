# Changelog / 改动清单

## v2.1 (package 2.1.0) / 一次性提醒与可靠回传

- Brand-neutral reminders: save the composed message at registration, confirm the owner’s request through the ordinary reply, then send once to the verified owner chat without waking a model. Pending reminders can be queried or canceled. Unknown delivery is not retried.
- Quiet File Agent intake: keep typing, the local task journal, explicit status/cancel commands and the final response; remove automatic acceptance text.
- Reliability and usability work: login-scoped sends, independently confirmed attachment parts, retained receipts, explicit progress and cancellation, read-only diagnostics and a machine-readable offline scenario catalog and results.
- 通用助手可先定稿、登记后正常回复确认、到点向已验证的原私聊发送；接单不刷屏，保留输入提示、任务查询和最终回件。分别确认附件提交，未知不补发，增加离线验收和诊断。
- Verified: 530 offline tests and preflight. These v2.1 changes were not tested on a real WeChat device or against a real model. ChatGPT Dot cloud live WeChat sign-in remains unsupported. Historical v2.0 device observations do not validate this release.

## v2.0 (package 2.0.0) / 文件回传

- 普通文件任务先登记并返回任务号；主人可用 `/status` 查询。快任务短等待，未就绪的回件由后台继续处理。升级后仅用新任务验收；同时更新中转和桥，保留绑定与登录。
- 附件只发回接单时的原私聊。上游返回消息 ID 才记确认；提交后结果不明时保留产物，不自动重发。上游确认不是已读。
- 真机观察到一次新任务自动回传一份 20 字节文本附件；本次未核对内容、状态命令或慢任务。历史版本的离线与真机说明仅适用于相应版本。

See the [English README](https://github.com/zhong23e/wechat-agent-bridge/blob/v2.0/README.md#whats-new-in-v20) and [中文 README](https://github.com/zhong23e/wechat-agent-bridge/blob/v2.0/README.zh.md#v20-新变化) for upgrade instructions and verification scope.

---

## v1.5.0 — 第二轮独立审查与加固

本轮迭代（Antigravity 第二轮独立复查与修复）在 v1.4.0 基础上重点针对**长轮询并发与竞态、发送前复查阻塞、红线边界绕过、单实例冲突、适配器超时与半写容错**进行了全面加固。全量离线单元测试由 52 项增至 **63 项全部通过（Windows / macOS / Linux 兼容）**，全程零第三方 npm 依赖。

---

## 一、v1.5.0 第二轮修复与加固（11 项）

### 并发、协议与实时性关键修复
1. **修复发送前复查（Pre-Send Recheck）触发 35 秒长轮询阻塞缺陷（`src/relay-core.mjs` + `scripts/bridge.mjs`）**
   - 原 `recheckNewer` 直接调用常规 `POST /poll`（35 秒长轮询），导致用户未补发消息时每条 AI 回复都会平白多等 35 秒。
   - 现 `POST /poll` 新增短超时窥探参数 `{ peek: true, timeout_ms: 1000 }`（服务端限制 200ms–5000ms），且遵循腾讯 iLink / `openclaw-weixin` 惯例将长轮询本地超时视为空轮询 `200 { ok: true, received: 0, timed_out: true }`，既消除 35 秒延迟也杜绝安静时段误触发看门狗告警。
2. **修复并发 `POST /poll` 游标回退与旧 `-14` 误删新会话竞态（`src/relay-core.mjs`）**
   - 新增 `withPollLock()` 串行化上游 `getupdates` 长轮询，并在提交阶段增加游标 CAS 校验（`currentCursor === cursor`），杜绝并发轮询把新游标写回旧值。
   - `expireSession(expectedBotToken)` 增加 CAS 保护：仅当当前落盘会话仍是触发 `-14` 的旧 `bot_token` 时才清空会话，防止慢请求误杀用户刚重新扫码得到的新会话。
3. **过滤机器人自回声消息（`src/relay-core.mjs`）**
   - 在 `poll()` 中过滤 `message_type === 2`（BOT 消息）及 `from_user_id === session.ilink_bot_id` 的自回声，不入收件箱、不污染 `context_tokens` 缓存，同时正常推进游标。
4. **修复 `401 unauthorized` 被误判为微信 `-14` 登录过期（`scripts/bridge.mjs`）**
   - 区分中转鉴权失败（`401 unauthorized`，提示检查 `.relay-token`）与真正的微信会话过期（`error === 'session_expired'`），避免误写 `.session-alert.json`。

### 红线加固、防丢消息与容错
5. **禁发语音红线边界封堵（`src/relay-core.mjs` + `scripts/bridge.mjs`）**
   - `/media/upload_url` 改为 `Number(body.media_type)` 严格白名单校验（仅放行 `1|2|3`，拦截数字/字符串 `4`/`"4"` 返回 `voice_not_supported`，非法枚举返回 `invalid_media_type`）；`buildOutboundItemList` 同步拦截字符串 `type: "3"`；`bridge.mjs` 新增 `replyHasVoice()` 在上传任何附件前即提前拦截语音回复。
6. **单实例驱动锁防双开冲突（`src/fs-utils.mjs` + `src/bindings.mjs` + `scripts/bridge.mjs`）**
   - 借鉴 `gfydfhcf/wechat-ilink-muse-bridge` 共享驱动锁思路，独立实现跨平台零依赖 `acquireInstanceLock()`（每账号 `.bridge.lock` 独占创建 + 僵尸 PID 自动回收），防止同一账号误启两个 `bridge.mjs` 争抢轮询或重复回复。
7. **死信重投（`.requeue.json`）防丢失 + 优雅退出落盘（`scripts/bridge.mjs`）**
   - 将 `requeueStore.drain()` 延后至 `/poll` 健康且即将派发前，避免提前清空后因夜间休眠/轮询失败丢消息；进程收到 `SIGINT`/`SIGTERM` 退出时把内存中尚未发完的 `retryQueue`/`pending` 自动回写 `.requeue.json`。
8. **长回复分段瞬时重试 + 部分发送成功引用入库（`scripts/bridge.mjs`）**
   - 多段发送内建瞬时失败重试（遇 4xx 立即中止），若后段失败仍将已确认拿到 `message_id` 的前段记录进 `QuoteIndex`，不丢引用上下文。
9. **媒体严格 Base64 校验与路径穿越文件名净化（`src/media.mjs`）**
   - `parseAesKey()` 增加严格 Base64 字符集与长度校验，防止损坏字符串被 Node 静默剥离后误解为 16 字节密钥；`buildMediaItem()` 与 `extractMediaRefs()` 统一净化 `../` / `\` 路径穿越与控制字符。
10. **适配器容错加固（`adapters/file-inbox.mjs` + `adapters/webhook.mjs`）**
    - `file-inbox.mjs` 容忍外部 Agent 非原子写入时的短暂 JSON 半写状态（连续失败 3 次才判定损坏），不再首次解析失败就误删回复。
    - `webhook.mjs` 增加默认 30 秒 `AbortController` 请求超时，防止下游挂死拖垮整个桥进程。
11. **`/whoami` 无密诊断增强 & 裸域名 `baseurl` 规范化（`src/relay-core.mjs`）**
    - `/whoami` 新增 `has_owner_context_token` 与 `owner_context_token_age_ms`（零密钥泄露）方便排查主动推送可用性；`upstreamBase()` 兼容上游返回不含协议头的 `*.weixin.qq.com` 裸主机名。

---

## 二、v1.4.0 第一轮修复回顾

- 修复 `src/qr-terminal.mjs` ISO/IEC 18004 格式位转置与暗模块覆盖；修复 `requeue` 假重投（新增 `RequeueStore`）；修复合并消息重试文本膨胀；修复空 `get_updates_buf` 清空游标与非 0 `errcode` 漏判；补齐跨机房 `scaned_but_redirect` + SSRF 拦截；将 `WEBHOOK_SECRET` 剥离至 `0600` `.webhook-secret`；全消费端纵深校验 `message_id`；`/poll` 与 `/inbox?ack=1` 状态串行锁与 2 MiB 请求体上限；Windows 跨平台原子写与测试全过；支持 iLink 内联 `ref_msg` 还原与多账号 `bridge.env` 全链路一致；媒体下载 416 重置与体积上限；MCP 协议健壮性补齐。

---

## 三、同类开源项目与官方协议借鉴出处声明

所有代码、文档与测试均为独立编写，未复制任何第三方源码或文档措辞；以下设计思路与协议细节参考了公开仓库与官方文档：

| 参考来源 | 借鉴的思路 / 协议要点 | 本项目的独立实现位置 |
| --- | --- | --- |
| 腾讯官方 iLink / ClawBot 协议（`@tencent-weixin/openclaw-weixin` 公开规范） | 1. `getupdates` 本地超时视为空轮询、支持 `longpolling_timeout_ms`。<br>2. `message_type`（1=用户，2=Bot）区分自回声。<br>3. 跨机房 `scaned_but_redirect` + `redirect_host`、`ret`/`errcode` 双错误码、入站内联 `ref_msg`。 | 独立实现于 `src/relay-core.mjs`、`src/quote-index.mjs`、`src/media.mjs` 与 `scripts/setup.mjs`。 |
| `gfydfhcf/wechat-ilink-muse-bridge` | 1. 共享驱动锁（防止多实例并发轮询同一账号）。<br>2. `context_token` 生命周期可观测性、防重复发送与“宁可大声失败不静默丢失”。<br>3. HTTP Range 断点续传、正在输入、本地引用索引、发送前复查、看门狗防抖动。 | 独立实现于 `src/fs-utils.mjs`（`acquireInstanceLock`）、`src/relay-core.mjs`（`/whoami` 时效诊断与 CAS 锁）、`scripts/bridge.mjs`、`src/media.mjs`、`src/quote-index.mjs`、`src/ops.mjs`。 |
| `lawrencewzen/wx-bot` | 1. 多账号绑定隔离与 CLI 配置一致性。<br>2. 死信队列可真正重放（`requeue`）与重启不丢未确认消息。<br>3. 密钥与普通配置严格分层、健康检查明确退出码。 | 独立实现于 `src/bindings.mjs`、`src/chunking.mjs`（`RequeueStore`）、`scripts/bridge.mjs`（优雅退出回写）、`scripts/setup.mjs`、`scripts/media-cli.mjs`。 |

---

## 四、未真机验证说明

全部 **63 项** `node --test` 单元测试均在离线沙箱使用 mock 上游/CDN 通过；真实微信扫码、真实 `ilinkai.weixin.qq.com`（含 `getupdates`/`getconfig`/`sendtyping`/`sendmessage`）、真实 CDN 媒体收发、真机引用还原与真实 `-14` 过期均**尚未真机验证**，请按 `docs/real-device-checklist.md` 逐项实测。
