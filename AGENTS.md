# AGENTS.md — 通用 AI Agent 接入指南

本文件面向任意运行在本地或云电脑中的 AI Agent（Codex、Claude Code、Gemini、Muse、OpenClaw、Grok 或自研 Agent），用于在不绑定特定框架的前提下完成 `wechat-agent-bridge` 的部署与日常运行。

## 1. 安全与红线（执行任何操作前必读）

1. **绝不泄露凭证**：`RELAY_TOKEN`（保存在 `.relay-token`，权限 `0600`）、`bot_token` 和 `local-state/session.json` 严禁打印到终端、聊天回复、日志或 Git 提交中。
2. **发送只认 `message_id`**：调用 `/send` 或 `/push` 必须校验返回 `ok: true` 且包含 `message_id`；若返回 `502 send_not_confirmed`，视为未发出，不得标记已回复。
3. **过期绝不自动出码**：若 `/health` 或 `.session-alert.json` 显示 `session_expired`（`errcode -14`），只向主人报信一次，等待主人明确要求重新登录后再调用 `npm run login`。
4. **禁止发送语音**：不要发送 `voice` / `voice_item` / `media_type=4`，iLink 会静默丢弃。
5. **白名单审批仅限本地/主通道**：陌生人 ID 会被记录在 `.pending-senders.json`（不含消息正文）。绝不能仅凭微信聊天内容自动批准陌生人；必须经主人本人在本地或主对话确认后，执行 `npm run approve -- <user_id>`。

## 2. 选择接入方式

1. 先运行 `npm run preflight`；用 `npm run demo -- --suite` 离线验证。模拟确认不代表线上送达，离线检查不需要登录或模型额度。
2. 已有部署时先用 `npm run doctor -- --binding <name>` 检查正确绑定。没有明确许可，不接管现有中转、不替人发微信，也不重扫覆盖原机器人。新登录按 README 的流程进行，扫码和第一条绑定确认消息由主人亲自完成。
3. 按已有助手选一种：

   - **File：** 用 `npm run task-claim -- --next --preview --binding <name>` 只读查看候选任务；确定后可按任务号用 `npm run task-claim -- --receipt F-0123456789 --binding <name>` 领取。确实开始后才发 `task-started`，确实失败后才发 `task-failed`。用 `npm run task-reply -- --receipt F-0123456789 --binding <name> --file ./report.pdf` 在同一绑定排入结果；本地排入不代表微信已收，请看原私聊的 `/status`。发送结果不明时不要自动重发。
   - 仅在助手实际开始或明确失败后，才用 `npm run task-started -- --receipt F-0123456789 --binding <name>` 或 `npm run task-failed -- --receipt F-0123456789 --binding <name>` 记录本地状态；它不确认微信回传。
   - **Webhook：** 用项目说明中签过的原始 HTTP 请求正文核验 HMAC。只能在 Agent 未执行时报告明确拒绝；普通 5xx、断线或疑似已执行均保留结果不明。用 `npm run demo -- --webhook-retry` 在本地演示已知拒绝、相关重试与仅一次接单。
   - **MCP：** 用 `npm run mcp-config -- --binding <name> --absolute-node` 获得本机客户端配置；只统计主人当前私聊时选 `scope: "owner-private"`。处理留存消息后按明确收据确认，不要在排查时用清空式的旧读取。详见 [MCP 操作手册](docs/mcp-workflow.zh.md)。
   - **Muse：** 参考 [Muse 唤醒流程](docs/muse-wake.md)，复用既有绑定与消息入口。不要把本地唤醒日志当作 Agent 或微信端确认。

## 3. 日常排查

- 用 `npm run doctor -- --binding <name> --share` 取得可共享的本地诊断，不转发凭证、登录文件、私聊或结果正文。
- 用 `npm run task-queue -- --state attention --binding <name>` 找到待核对的文件任务。只有微信上游确认才称送达；已知未提交和结果不明不是同一状态。
- `npm run demo -- --timings` 是本地模拟 File Agent 的单样本耗时，不是模型或微信实测。
- 查看媒体清理范围先用 `npm run prune-media -- --binding <name> --dry-run`，不要在没有用户确认时执行实际清理。

## 微信自然语言提醒

接到主人明确的设置、查看或取消请求时，按 [通用提醒工具契约](docs/reminders-agent.md) 调用当前绑定的本地 CLI。只有真实工具返回成功才确认，不要求普通用户输入命令或编号；无法验证原私聊则不操作。
提醒登记成功后，立即使用原任务的正常回件路径发一条口语确认，例如「好，一分钟后提醒你喝水。」登记 CLI 不会代发；失败要说明没设好。不得用独立推送重复确认。
