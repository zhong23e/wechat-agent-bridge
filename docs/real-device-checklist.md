# 真机验收清单（wechat-agent-bridge v1.5.0）

> **重要说明（未真机验证范围）**：
> 本代码包的所有 **63 项**自动化测试（`node --test`）均在离线沙箱环境下使用 mock 上游运行通过，**尚未连接真实微信客户端、真实腾讯 iLink 服务器（`ilinkai.weixin.qq.com`）或真实微信 CDN（`novac2c.cdn.weixin.qq.com`）执行真机实测**。
> 请在部署到你的本机/云电脑后，按以下清单逐项真机实测并勾选。

## 0. 部署前环境与红线自检

* [ ] 运行 `npm run preflight` 返回 `"ok": true`（Node.js >= 18，推荐 >= 20；Windows/macOS/Linux 均无误报）。
* [ ] 运行 `node --test` 全部 **63 个用例**通过（0 失败）。
* [ ] 确认 `.relay-token`、`.webhook-secret`、`.bridge.lock`、`bindings/`、`local-state/`、`.bridge.env`、`.pending-senders.json`、`.requeue.json`、`src/worker.js`、`wrangler.toml.example` 均在 `.gitignore` 中，`git status` 无任何密钥、会话或禁止上云文件。
* [ ] 确认 `.relay-token` 与 `.webhook-secret` 权限为 `0600`（Linux/macOS），且日志与 `bridge.env` 中均不含 `RELAY_TOKEN`、`WEBHOOK_SECRET`、`bot_token`。
* [ ] 确认本机中转仅监听 `127.0.0.1:<port>`（不暴露 `0.0.0.0`）。

## 1. 一键部署、终端扫码登录、主人绑定与白名单确认

* [ ] 执行 `./setup.sh`（或 `npm run setup`），自动生成 `.relay-token`（不打印明文）并拉起 `local-relay.mjs`。
* [ ] 终端直接渲染出符合 ISO/IEC 18004 标准的可扫描 Unicode 二维码（同时附带扫码链接），使用**主人本人微信**直接扫终端二维码并在手机上确认。
* [ ] 观察状态由 `wait` → `scaned`（若跨机房则经 `scaned_but_redirect` 自动切换主机）→ `confirmed` 顺利捕获，`npm run health` 显示 `"logged_in": true` 且仅暴露 `bot_tail` 后 4 位。
* [ ] 在主人绑定步骤中，用微信给 ClawBot 发一条“你好”，向导确认捕获 `owner_user_id`，`/whoami` 显示 `has_owner_context_token: true`（且不暴露 token 明文）。
* [ ] 在白名单步骤中确认默认“仅主人”模式，选择任意适配器（`file` / `webhook` / `muse` / `mcp`）并确认启动成功；若选 `webhook`，确认 `WEBHOOK_SECRET` 写在 `.webhook-secret` 而非 `bridge.env`。

## 2. 收发文字消息、正在输入、无 35s 复查卡顿与 `message_id` 防假成功

* [ ] 手机微信给 ClawBot 发送一条纯文本（如“测试收发 123”），等待 AI 思考期间手机微信顶部显示“对方正在输入...”。
* [ ] Agent 写入回复后，确认发送前复查（`peek` 短超时 ~1s）**不会产生 35 秒延迟**，手机微信在数秒内收到回复且输入状态自动消失；超长回复按自然段落自动拆成多条气泡。
* [ ] 确认中转日志/返回包含非空上游 `message_id`；确认不重复回复，且机器人发出的消息不会被回声误判为入站消息。
* [ ] 确认无 `message_id` 或空白 `message_id` 回包时（离线测试已覆盖），中转返回 `502 send_not_confirmed` 且不标记已回复；连续失败超限后进入 `.dead-letter.json`。
* [ ] **死信真重投验收**：运行 `npm run requeue -- --list` 查看死信，执行 `npm run requeue` 写入 `.requeue.json`，确认运行中的 `bridge.mjs` 自动拾取重投且不重复膨胀正文。

## 3. 收发图片 / 文件 / 视频（AES-128-ECB 加解密）与禁发语音

* [ ] **收图**：手机微信发送一张图片，`media/` 落盘解密后的图片（POSIX 下权限 `0600`），可正常打开不花屏。
* [ ] **收文件**：手机微信发送一个 PDF/文本文件，解密落盘后内容与原文件 MD5 一致（含异常文件名路径净化）。
* [ ] **收视频**：手机微信发送一段短视频，解密落盘后可正常播放。
* [ ] **收语音（只读转写，绝不回发语音）**：手机微信发送一段语音，确认入站消息若有转写文本则出现在 `voice_text` 中，不报错不崩溃。
* [ ] **发图**：执行 `npm run send-media -- --image ./test.png --push`（或适配器返回 `image_path`），手机微信收到清晰原图且返回 `message_id`。
* [ ] **发文件**：执行 `npm run send-media -- --file ./test.pdf --push`，手机微信收到可正常打开的文件且文件名正确。
* [ ] **发视频**：执行 `npm run send-media -- --video ./test.mp4 --push`，手机微信收到可播放视频。
* [ ] **红线验证（禁发语音）**：执行 `npm run send-media -- --voice ./test.amr --push`（以及中转 `/send`、`/push`、`/media/upload_url`、`bridge`、MCP 任意语音载荷）均被立即拒绝并报错 `voice_not_supported`。

## 4. 连发消息合并、发送前复查与引用原文还原

* [ ] **入站连发合并**：3 秒内连续发送 3 条短消息，适配器仅收到 1 条合并消息，`context_token` 为第 3 条最新值，只回复 1 次；若发送失败重试，确认合并正文不重复翻倍。
* [ ] **发送前复查**：在 AI 思考较慢（如 10 秒）期间追加发送一条补充消息（可附带图片），确认旧回复被拦截，合并新消息后重新生成并只发最终结果，且第一条消息的媒体未被重复下载。
* [ ] **引用原文还原**：
  - 长按引用**连发中的第一条消息**或**长回复的任意分段气泡**并追问，确认适配器收到 `quoted_message` 原文。
  - 长按引用**桥启动前的历史消息**，确认通过 iLink 内联 `ref_msg` 兜底还原出引用摘要或原文。

## 5. 白名单拦截与待批名单

* [ ] 用**非白名单微信号**给 ClawBot 发消息，确认消息被直接丢弃、未触发 AI、陌生人无回复。
* [ ] 运行 `npm run whitelist`，确认待批名单仅记录 `user_id` 和次数，**不含消息正文**。
* [ ] （可选）本地执行 `npm run approve -- <uid>` 并重启 `bridge.mjs`，再发消息确认已放行。

## 6. 主动推送（`POST /push`）

* [ ] 在主人已缓存 `context_token` 的前提下，调用 `POST /push` 发送文本或媒体，确认返回 `message_id` 且手机立刻收到。
* [ ] 对从未发过消息的 `to_user_id` 调用 `/push`，确认返回 `409 no_context_token`。

## 7. 断网、单实例保护、重启恢复与运维清理

* [ ] **游标保护**：确认磁盘写失败、`507 inbox_full`、非 0 `errcode` 时游标不推进；空长轮询返回空 `get_updates_buf` 时不清空已有游标；并发 `/poll` 不回退游标（离线单测已验证）。
* [ ] **单实例锁保护**：尝试对同一账号重复启动第二个 `bridge.mjs`，确认第二个实例拒绝启动并报错退出（不破坏正在运行的实例）。
* [ ] **断网恢复与安静无误报**：断网 30 秒期间发 1 条微信，恢复网络后消息被正常拉取并回复；安静无消息超过 10 分钟不触发看门狗误报。
* [ ] **优雅重启不丢消息**：向 `bridge.mjs` 发送 `SIGINT`/`SIGTERM` 后重启，确认内存待重试消息落盘 `.requeue.json` 且不丢不重回，重启后自动读取 `bridge.env` 配置。
* [ ] **媒体清理**：执行 `npm run prune-media -- --days 7` 正常返回清理统计且不误删新文件。

## 8. 会话过期报信（绝不自动出码）

* [ ] 触发或模拟会话过期（`ret`/`errcode: -14`），确认中转清空 `session.json` 并将 `poll_error` 置为 `session_expired`（且不会因 `401 unauthorized` 误报）。
* [ ] 确认 `bridge.mjs` 仅报信 **1 次**并写入 `.session-alert.json`，绝不自动调用 `/login/qr`。
* [ ] 人工显式执行 `npm run login` 重新扫码后，确认 `.session-alert.json` 自动清除且收发恢复（旧在途请求晚到 `-14` 不会误删新会话）。

## 9. 多账号隔离与 MCP 接入（可选进阶验收）

* [ ] **多账号隔离**：执行 `./setup.sh --binding work --port 8788` 创建第二个账号实例，运行 `npm run bindings` 确认 `default` 与 `work` 状态目录、端口、白名单、锁文件完全隔离且不暴露密钥；执行 `npm run send-media -- --binding work --image ./test.png --push` 确认命中 `work` 实例端口与凭证。
* [ ] **MCP 接入**：在支持 MCP 的客户端（Claude Code / Cursor / Codex / Gemini CLI）配置 `adapters/mcp-server.mjs`，调用 `wechat_health` 和 `wechat_push_text` 验证成功。
