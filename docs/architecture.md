# 当前架构 / Current architecture

这个仓库发布的是**本机中转**。以前的 Cloudflare Worker/KV 和故障切换脚本不在当前发布包内，不是 v2.1 的安装或故障恢复步骤。

```text
WeChat / ClawBot
  ↕ iLink HTTPS · media CDN
src/local-relay.mjs + src/relay-core.mjs  (loopback only)
  ├─ scripts/bridge.mjs → File / Webhook / Muse
  └─ adapters/mcp-server.mjs → stdio MCP client
```

- **绑定和认证：** 本机中转只监听 `127.0.0.1`。每个绑定单独保存会话和凭证；默认只允许主人。初次绑定和过期后的重新扫码由用户本人完成。
- **收件和派发：** 中转先持久化入站消息，再推进上游游标。主桥合并连发；批次待处理时短轮询，空闲时长轮询；回复前检查是否收到更新消息。
- **回复确认：** 非空上游 `message_id` 才代表提交获确认，不等于已读。v2.1 文件模式会登记任务，并在后台等待完整回件；文件只返回原私聊，提交结果不明时保留产物，不自动补发。
- **数据边界：** 微信和媒体 CDN 走受约束的 HTTPS；配置 Webhook 或 DeepSeek 会打开独立的出站通路。不要把已经解密的媒体、会话、API 密钥或收件日志放进提交、截图或支持请求。
- **部署：** 先启动中转，再为同一绑定启动一个主桥或 MCP 收件端，不要重复启动轮询者。升级和回滚参见[运维指引](upgrade.md#简体中文)。

The release ships the local loopback relay, not the historical Cloudflare Worker/KV setup. Relay, agent adapter, and per-binding state are separate. See the [English README architecture](../README.md#architecture), [iLink notes](ilink-protocol.md), and [upgrade guide](upgrade.md#english).

With a current verified relay, cached quotes stay in the same login and original direct conversation. Without that private scope, the bridge can show the provider's inline quote but does not restore text from another cached conversation. Previous cache entries are not migrated to a new login.

Named credential directories under the local bindings directory must not be links or junctions. Configure a separate File Agent handoff folder explicitly if needed; it is not a second binding or credential store.
