# wechat-agent-bridge

[简体中文](README.zh.md) · **English**

[![Node.js >=18](https://img.shields.io/badge/Node.js-%3E%3D18-339933?logo=nodedotjs&logoColor=white)](package.json)
[![npm runtime dependencies: 0](https://img.shields.io/badge/npm_dependencies-0-475569)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue)](LICENSE)

**Message your AI assistant from WeChat on your phone and get the reply in the same chat.** Scan a QR code to bind the WeChat bot, then connect your assistant through files, a webhook, Muse, or MCP.

[Quick start](#quick-start) · [Architecture](#architecture) · [Three measured routes](#three-measured-routes) · [FAQ](#faq) · [Changelog](CHANGELOG.md)

<a href="docs/assets/agent-bridge-overview.png"><img src="docs/assets/agent-bridge-overview.png" alt="Architecture diagram: WeChat and your existing AI agent communicate through the open-source bridge" width="760"></a>

## Features

| Feature | How it works |
| --- | --- |
| **QR login with no public port** | Uses WeChat iLink (ClawBot). The local relay listens only on `127.0.0.1` and reaches WeChat over outbound HTTPS. |
| **Bring your own assistant** | File inbox and outbox, a webhook with optional HMAC signing, Muse compatibility mode, or stdio MCP. |
| **Two-way media and chat features** | Text, images, files, and short videos, with typing indicators, restored quotes, and long-reply splitting. Voice is inbound only; upstream transcripts are kept when available. |
| **Burst merging and send confirmation** | Sliding merge window, short polling before dispatch, and a final check before sending. A send counts as successful only with a non-empty `message_id`. Failed deliveries can be inspected and manually requeued. |
| **Owner-only by default, isolated accounts** | Messages outside the allowlist never reach the assistant. Each binding keeps its own session, allowlist, and local data. |
| **Lightweight runtime** | Node.js ≥18 on Windows, macOS, and Linux, with zero third-party npm runtime dependencies. |

## What’s new in v2.0

New file-mode requests receive a task ID. The owner can check a task with `/status`; the bridge can continue looking for a completed reply in the background, even when no new message arrives. Attachment delivery uses the original private chat. If WeChat does not confirm a submitted send, the bridge keeps the output and does not resend automatically.

**Real-device check:** One new test request returned a single 20-byte text attachment automatically in WeChat. The file contents, `/status`, and a slow task were not checked in that run. This is separate from the three route timings below.

<a href="docs/assets/real-wechat-demo.png"><img src="docs/assets/real-wechat-demo.png" alt="WeChat screenshots: Muse replied to a greeting; a separate request automatically returned one 20-byte text file" width="650"></a>

**Upgrading or rolling back?** Follow the [upgrade and rollback guide](docs/upgrade.md#english) to preserve your binding, login, and delivery state. No new QR scan is needed while the session is valid.

## Quick start

> **ChatGPT Dot cloud computer (tested December 17, 2026): not currently supported for live WeChat use.** The project can be installed and the local relay starts, but the cloud computer’s network blocks WeChat’s iLink sign-in endpoint (`ilinkai.weixin.qq.com`, HTTP 403). The setup wizard cannot obtain a QR code, so WeChat sign-in and messaging cannot be completed in that environment.

**Using an agent to set up? Copy this prompt:**

> Get the stable release from https://github.com/zhong23e/wechat-agent-bridge, follow AGENTS.md and Quick start to run the preflight checks, start the wizard, and connect my existing agent, then wait for me to scan the QR code, confirm in WeChat, and send the test message myself; if no reply arrives, check the relay, login, and backend and tell me exactly where it got stuck.

**Prerequisite:** Install [Node.js 24 LTS](https://nodejs.org/) and check `node -v`. The CLI’s minimum is Node.js 18, but use a maintained LTS for a new installation. There are no npm runtime dependencies to install.

**1. Get the stable source.** [Download the v2.0 ZIP](https://github.com/zhong23e/wechat-agent-bridge/archive/refs/tags/v2.0.zip) from [Releases](https://github.com/zhong23e/wechat-agent-bridge/releases/tag/v2.0), extract it, and open the extracted folder containing `package.json` in your terminal. Or clone the same release:

```bash
git clone --depth 1 --branch v2.0 https://github.com/zhong23e/wechat-agent-bridge.git
cd wechat-agent-bridge
```

**2. Check the environment and start the wizard from that folder.** The commands are the same on Windows, macOS, and Linux:

```bash
npm run preflight
npm run setup
```

Preflight should report `"ok": true`. If PowerShell blocks the npm script shim, use `npm.cmd run preflight` and `npm.cmd run setup` instead. If an assistant helps with setup, have it read [AGENTS.md](AGENTS.md) first. You must complete the QR confirmation yourself.

**3. Bind your WeChat account.** Scan and confirm in your WeChat app, then send the bot a message such as “hello” when the wizard asks. Press Enter at the allowlist prompt to keep the owner-only default.

**4. Connect your agent and verify the first reply.**

| Option | Mode | Next step |
| :---: | --- | --- |
| `1` | `file` | Set up your assistant to read `bindings/<binding>/file-bridge/inbox/` and write replies to its `outbox/` as described in [AGENTS.md](AGENTS.md). The Muse hook and one-shot tests below use this mode. |
| `2` | `webhook` | Enter `WEBHOOK_URL`. HMAC signing is recommended; the wizard stores its signing secret separately from regular configuration. |
| `3` | `muse` | Use `.inbox-seen.jsonl` compatibility mode with an existing Muse keeper loop. This is separate from the file-hook route measured below. |
| `4` | `mcp` | Copy the printed stdio MCP configuration into your client and restart the client. |

```bash
npm run health
```

Look for `relay_up: true` and `logged_in: true`. Then send `Reply with bridge-ok` from your own WeChat to the bot. Success means seeing `bridge-ok` from your connected agent in the **same chat**, not merely passing the health check. If the relay is healthy but there is no reply, verify that your selected backend is running and attached to the same binding; see the [real-device checklist](docs/real-device-checklist.md).

## Architecture

```text
WeChat mobile / ClawBot
        ↕  iLink HTTPS long polling · CDN media
Local relay src/local-relay.mjs (127.0.0.1, session, cursor, media, send confirmation)
        ├── scripts/bridge.mjs (allowlist, burst merge, pre-send check, replies)
        │     ├── file → local inbox/outbox → local assistant or Muse wake hook
        │     │           └── owner-only one-shot tests → mock backend / DeepSeek
        │     ├── webhook → HTTP callback
        │     └── muse → .inbox-seen.jsonl compatibility mode
        └── adapters/mcp-server.mjs → stdio MCP client
```

The relay persists the inbox and deduplication state before advancing the upstream cursor. While a burst is buffered, the bridge polls briefly and dispatches as soon as the merge window ends. Idle polling remains long. Media transfers are encrypted, and the relay validates filenames and sizes before writing files. See the [architecture](docs/architecture.md) and [iLink protocol](docs/ilink-protocol.md) notes.

## Three measured routes

**2026-12-17 · Real-device runs on the same WeChat bridge.** The table counts successful samples; timeouts are reported separately. These are small samples, not performance guarantees.

| Route | Successful samples | Observed times (s) | Reported result | Timing window |
| --- | :---: | --- | ---: | --- |
| **Mock backend** `/ai test` | 1 | 4.39 | **4.39 s** | Bridge enqueue → upstream WeChat send confirmation |
| **DeepSeek** `/ai deepseek-test` | 3 | 6.7 / 5.8 / 6.5 | **6.5 s** median | Bridge enqueue → upstream WeChat send confirmation |
| **Muse hook** (file adapter) | 3 | 30 / 24 / 32 | **30 s** median | Message sent in WeChat → reply received |

- **The mock is a bridge baseline.** The sample spent **3.01 s** in the merge window and **1.38 s** from running the probe to send confirmation. A simulated timeout did not produce a late reply, and the next normal message returned to Muse. **4.39 s is one observed result, not a hard lower bound.** No model is called on this route.
- **DeepSeek used `deepseek-flash` with thinking disabled and a 64-output-token cap.** Each successful run used 5 input tokens and produced **30 / 27 / 11** output tokens, respectively. A separate attempt before the credential was replaced timed out at about **10 s**, returned no reply, and is excluded from the table. The operator also measured **13 / 13 / 10.56 s** when sending the switch command and waiting for its confirmation were included. That is a separate timing window.
- **WeChat showed the typing indicator for Muse.** Its end-to-end numbers include wake-up, generation, and delivery. No separate wake-up measurements were reported, and this timing window differs from the bridge logs.
- **Dispatch delay before and after the fix:** the same enqueue-to-backend-start segment fell from **20.35 s** to **3.01 s**. When the merge window ends, the bridge now dispatches buffered input without waiting for an extra idle long poll.

The two probe routes log `queued_at_ms`, `model_started_at_ms`, and `sent_to_wechat_at_ms` for enqueue, backend start, and upstream send confirmation. A confirmation is not a read receipt. Timeouts and unconfirmed sends are not successful latency samples.

### Reproduce a one-shot switch

On a binding configured with the [Muse file hook](docs/muse-wake.md), send the command as the owner, wait for confirmation, then send a short synthetic test message.

| Command | Next message | Afterward |
| --- | --- | --- |
| `/ai test` | Exactly one reply labeled `【假后端测试】`. No key or model call is needed. | Muse is restored. Use the literal `模拟超时` to test that a late reply is discarded. |
| `/ai deepseek-test` | Optional paid API test. Run only with the owner's approval and `DEEPSEEK_API_KEY` injected as a secret environment variable. Only the short text is sent, without attachments, quotes, history, or WeChat IDs. | Muse is restored. Failures are not retried or sent later. There are at most 10 API attempts per deployment directory; restarting does not reset the limit. |

## Security and data boundaries

- **Keep sessions and keys in the deployment environment.** Do not put sessions, `DEEPSEEK_API_KEY`, relay tokens, or webhook secrets in code, ordinary configuration, shell history, logs, or deployment archives.
- **Require upstream confirmation.** An upstream `ret: 0` without a valid `message_id` is not a successful send. The upstream cursor advances only after persistence.
- **Keep the relay private.** The relay binds to loopback. WeChat API and CDN destinations are checked against the WeChat HTTPS allowlist; a configured webhook or DeepSeek is a separate outbound connection.
- **Require manual re-login.** If the WeChat session expires (`-14`), the bridge alerts once and does not generate a QR code automatically. Outbound voice is blocked.

## FAQ

**Do I need to scan again after a restart?** Not while the session is valid. Leave `npm start` running in one terminal, then run `npm run bridge` in another. In MCP mode, let the client start the adapter rather than starting another inbox consumer for that binding. If the session has expired, run `npm run login` and scan manually.

**Can family or colleagues use my bot?** Unknown senders are ignored by default. Run `npm run whitelist` to find a pending ID, then `npm run approve -- <user_id>` and restart the bridge.

**Can one machine serve multiple WeChat accounts?** Yes. Use a separate binding and port for each account. For example:

```bash
node scripts/setup.mjs --binding work --port 8788
npm run bindings
```

Run one inbox consumer per binding. One-shot backend tests do not require rescanning the QR code.

**Can I send an image, file, or short video from the command line?** Yes. If the chat context has already been cached, use the following example and swap `--image` for `--file` or `--video` as needed. Outbound voice notes are not supported.

```bash
npm run send-media -- --image ./pic.png --text "Freshly exported chart" --push
```

**Why is the mock backend faster than Muse?** The mock returns a fixed test reply without running a model. The Muse hook wakes the assistant when a file arrives and waits for it to generate a reply. Use the mock to assess bridge overhead, not model performance.

## Operations and development

| Command | Purpose |
| --- | --- |
| `npm run preflight` | Check the Node version, core files, and local environment. |
| `npm run health -- --binding work` | Check relay, login, and pending work for a specific binding. |
| `npm run requeue -- --list` | Inspect dead letters. Replace `--list` with a message ID to queue it for redelivery. |
| `npm run prune-media -- --days 7 --max-mb 500` | Prune local decrypted media by age and total size. |
| `npm run mcp` | Start the stdio MCP adapter. |
| `npm test` | Run the offline automated tests without a WeChat login or API key. |

Before binding a live account, follow the [real-device checklist](docs/real-device-checklist.md). See [AGENTS.md](AGENTS.md), the [Muse hook and probe guide](docs/muse-wake.md), and the [changelog](CHANGELOG.md) for setup and implementation details.

## Contributing and support

Read the [contribution guide](CONTRIBUTING.md), file a [sanitized bug report](https://github.com/zhong23e/wechat-agent-bridge/issues/new/choose), or [report a vulnerability privately](SECURITY.md).

## References and acknowledgments

Protocol details and operational ideas draw on Tencent iLink / ClawBot (`@tencent-weixin/openclaw-weixin`), [wechat-ilink-muse-bridge](https://github.com/gfydfhcf/wechat-ilink-muse-bridge), and [wx-bot](https://github.com/lawrencewzen/wx-bot).

## License

[MIT](LICENSE).
