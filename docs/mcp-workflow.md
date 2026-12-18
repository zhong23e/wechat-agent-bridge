# MCP private chat workflow

The local stdio server accepts up to 2 MiB per JSON request frame. Pass a local file path for a large attachment instead of embedding its bytes in a request. An oversized frame is refused; later normal requests can still run. Tool execution requires a valid JSON-RPC 2.0 request with a non-null request ID. Notifications do not invoke tools. Large inbox replies are also bounded at 8 MiB. Select a smaller retained snapshot rather than repeating a destructive read.

[简体中文](mcp-workflow.zh.md) · [Project setup](../README.md) · [JSONL request template](../examples/mcp-private-workflow.jsonl)

Before an intended media send, use `wechat_preview_media` with the local `file_path` and `kind`. It returns only type and size or a validation error; it does not verify login, read file contents, upload or send.

For `wechat_send_media` with a caption, the attachment and caption are submitted separately only while the same logged-in binding is verifiable. The main receipt is for the attachment. Read `caption_status` separately; if unconfirmed, check the original chat rather than resending the attachment.

Use one MCP client for one bridge binding. The example keeps chat transport credentials inside the relay and uses a receipt for attachment selection, replies and acknowledgment.

## Connect the client

1. Follow [Quick start](../README.md) and choose MCP in the setup wizard. Scan and confirm in your own WeChat; the MCP client does not sign in for you.
2. Leave the selected relay running. For an existing MCP binding, print its local config with `npm run --silent mcp-config -- --binding <name>`, paste it into the client, then restart the client. Do not run a second inbox consumer for that binding.
3. Verify the same flow offline with `npm run demo -- --mcp`. It uses simulated messages and verifies one downloaded file, one reply and one acknowledgment without a WeChat account or model. The demo also checks the metadata-only preview against the downloaded file size.

## Read, handle and acknowledge one message

| Step | Tool | When to use it |
| --- | --- | --- |
| Count | `wechat_inbox_status` | Optional: inspect pending count without reading messages. This is the local relay queue, not WeChat unread count. Add `capacity_detail: true` for physical storage use, which can include older logins even when this login sees no pending messages. For a count limited to the current owner’s verified private chat, use `scope: "owner-private"` without `capacity_detail`. |
| Select | `wechat_read_retained_inbox` with `projection: "redacted"` | Keep the snapshot binding and exactly one entry receipt. The redacted view excludes sender IDs and transport details; its message text is unchanged. |
| Select privately | `scope: "owner-private"` | Optional on the retained read: select only verified direct messages from the current owner. Works with the redacted projection and never falls back to a wider view. |
| Download | `wechat_download_attachment` | If you need a file, image or video, use the **index from that entry**, not its position in the page. The attachment copy is saved locally. The receipt stays pending. |
| Reply | `wechat_reply_retained_text` | Only when you mean to send a reply, pass the same binding and receipt plus your text. Up to 2,048 UTF-8 bytes; it goes to the verified original owner chat. |
| Verify | `wechat_retained_reply_status` | Check the recorded result using the same binding and receipt. This call never sends a message. |
| Finish | `wechat_ack_inbox` | After you handle the entry, acknowledge only its receipt. Do not use a destructive read to empty the rest of the queue. |

Send the [JSONL template](../examples/mcp-private-workflow.jsonl) one request at a time. The values beginning with `REPLACE_WITH_` are placeholders, and `index: 0` is an example. Replace them with the selected snapshot binding, receipt, real attachment index and approved reply. Skip steps you do not need. Do not pipe the whole template into a running client.

## If the result is unclear

- `not_submitted` means this receipt reply tool has no submission recorded. It cannot tell if a different tool or a person already sent a message.
- `confirmation_unknown` or `inbox_reply_unknown`: check the original chat. Do not send the same reply again just to test it or switch to a different sending tool.
- If an acknowledgment is unknown, take another retained snapshot and compare receipt IDs. Do not clear the entire inbox.
- If the relay does not support this workflow or the login changed, reconnect the intended binding or update both components. Do not use raw transport details as a workaround.

The demo also keeps a synthetic non-owner message queued without exposing it to the private MCP workflow.
