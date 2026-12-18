# 真机验收清单 / Real-device checklist

适用于 v2.1；当前只通过离线验收，不能沿用旧版真机结论。CI 和离线测试不能证明微信真机收发。v2.0 发布验收观察到 Muse 一次文字往返，以及另一个任务自动回传一份 20 字节 TXT；**该次未核对 TXT 正文、`/status` 或慢任务**。验收新部署时请单独记录以下结果，不要把未试项目标成通过。

## 首条回复（安装必做）

- [ ] 从 [v2.1 发布页](https://github.com/zhong23e/wechat-agent-bridge/releases/tag/v2.1)下载的干净目录开始。检查 Node 版本，运行 `npm run preflight`，预检为 `"ok": true`。`npm test` 可不扫码、不用 API 密钥独立运行。
- [ ] 在项目根目录运行 `npm run setup`。由主人本人扫码并在手机确认，按提示发第一条绑定消息。保留默认仅主人；同一绑定只运行一个收件端。
- [ ] 接好实际使用的 Agent。`npm run health` 报告 `relay_up: true` / `logged_in: true` 后，由主人发「请回复 bridge-ok」。收到同一窗口中该 Agent 的 `bridge-ok` 才算首条回复通过。

## 文件回传（使用文件模式或升级时）

- [ ] 用升级后新发的任务要求生成并自动回传一份无敏感信息的 TXT。确认先有任务号、同一窗口只收到一份、打开核对正文；未自动返回不算通过，不手动补发冒充自动。
- [ ] 对新建的慢任务，记录从接单到自动回件。让等待超过普通前台等待窗口；期间不补发消息。用 `/status <任务号>` 查看状态，记录实际结果。
- [ ] 若曾提交但未获确认，保留产物并先核对原聊天，**不要盲目重投**。中转确认不是已读；只在明确知道之前没发出时手动处理。
- [ ] 验收旧版本升级或保留同一绑定的重启，按[升级与回滚文档](upgrade.md#简体中文)停止两端、保留状态。不要并行运行旧桥和新桥。

## 可选验收（按你使用的能力）

- [ ] 连发合并、回复前有新消息、引用、长文本分段和正在输入提示。延迟应单独记录，不把任一单次结果当承诺。
- [ ] 分别核验实际用的图片、文件、短视频，并打开附件确认可用。语音仅入站，上游不提供转写时不假定有文字。
- [ ] 核验白名单、多绑定隔离及所选 Webhook / Muse / MCP 路线。只在隔离的测试场景验证未经授权用户、断网、重启和会话失效；无需故意使生产会话过期。
- [ ] 公共反馈只附脱敏现象和复现步骤；不要粘贴聊天原文、原始日志、二维码、文件名中的个人信息、登录态或任何密钥。见 [SECURITY.md](../SECURITY.md)。

**English quick check:** Run preflight and setup, complete sign-in yourself, and receive a real reply from the selected agent in the same chat. Test a new fast and slow file request separately if you rely on file delivery. Check the content, one-copy delivery, and `/status`; note which steps you actually observed.
