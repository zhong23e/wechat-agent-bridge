# wechat-agent-bridge

[简体中文](README.zh.md) · **English**

[![Node.js >=18](https://img.shields.io/badge/Node.js-%3E%3D18-339933?logo=nodedotjs&logoColor=white)](package.json)
[![npm runtime dependencies: 0](https://img.shields.io/badge/npm_dependencies-0-475569)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue)](LICENSE)

**Message your AI assistant from WeChat on your phone and get the reply in the same chat.** Scan a QR code to bind the WeChat bot, then connect your assistant through files, a webhook, Muse, or MCP.

[Quick Start](#quick-start--快速开始) · [Architecture](#architecture) · [Three measured routes](#three-measured-routes) · [FAQ](#faq) · [Changelog](CHANGELOG.md)

## Quick Start / 快速开始

Don’t want to run the setup commands yourself? Copy the prompt below and send it to your AI coding agent (Claude Code, Cursor, Codex, etc.). It will grab the release, run the checks, and launch the setup wizard for you—then pause when the QR code shows up so you can scan it on your phone and send a test message.

懒得自己敲命令？把下面这句英文直接复制发给你的 AI 助手（Claude Code、Cursor、Codex 之类的都行），它就会帮你把代码拉下来、跑完检查并启动安装。等屏幕出二维码了，你拿出手机扫一下、发句测试消息，就算配好了。

```text
Get the stable release from https://github.com/zhong23e/wechat-agent-bridge, read AGENTS.md, and use the adapter table below to choose and name the route for my existing Agent (File, Webhook, Muse, or MCP); from the folder with package.json, run npm run preflight and npm run demo before starting npm run setup, then pause for me to scan, confirm, and send the test message in WeChat myself; if there is no reply, use npm run doctor with the selected binding and tell me whether the relay, login, or Agent is the next thing to check.
```

> **ChatGPT Dot cloud computer (tested December 17, 2026): not currently supported for live WeChat use.** The project can be installed and the local relay starts, but the cloud computer’s network blocks WeChat’s iLink sign-in endpoint (`ilinkai.weixin.qq.com`, HTTP 403). The setup wizard cannot obtain a QR code, so WeChat sign-in and messaging cannot be completed in that environment.

**Prerequisite:** Install [Node.js 24 LTS](https://nodejs.org/) and check `node -v`. The CLI’s minimum is Node.js 18, but use a maintained LTS for a new installation. There are no npm runtime dependencies to install.

**1. Get the stable source.** [Download the v2.1 ZIP](https://github.com/zhong23e/wechat-agent-bridge/archive/refs/tags/v2.1.zip) from [Releases](https://github.com/zhong23e/wechat-agent-bridge/releases/tag/v2.1), extract it, and open the extracted folder containing `package.json` in your terminal. Or clone the same release:

```bash
git clone --depth 1 --branch v2.1 https://github.com/zhong23e/wechat-agent-bridge.git
cd wechat-agent-bridge
```

**2. Check the environment and start the wizard from that folder.** The commands are the same on Windows, macOS, and Linux:

```bash
npm run preflight
npm run setup
```

Preflight should report `"ok": true`. The wizard will not start another relay if the selected port is occupied or its existing listener does not pass health checks. If its own new process does not get healthy within five seconds, it stops that process instead of leaving a partial startup running. The wizard records a bridge PID only after that process initializes; an already running bridge is left alone. If PowerShell blocks the npm script shim, use `npm.cmd run preflight` and `npm.cmd run setup` instead. If an assistant helps with setup, have it read [AGENTS.md](AGENTS.md) first. You must complete the QR confirmation yourself.

**Try the bridge without an account.** `npm run demo` runs the real bridge with a fake relay upstream and a file-mode Agent in a throwaway directory. It shows acceptance, one reply and simulated confirmation. No WeChat login, network service or model is required. Use `npm run demo -- --attachment` to verify one uploaded attachment and its exact bytes with the local simulated receiver. It does not test a real WeChat device.

Run `npm run demo -- --suite` to check 14 offline scenarios in one command, covering File Agent text and timing, backend switching, recovered and bundled files, failure and cancellation, Webhook delivery and retry, MCP receipts, a simulated Muse keeper, and binding isolation. A failed scenario exits nonzero; no account or model is used. Use `npm run demo -- --switch` to verify one fake-backend reply followed by an ordinary File Agent reply on the same simulated chat. Choose just the named offline checks with `npm run demo -- --suite --only file-timings,muse-legacy`.

To print the suite’s scenario IDs, flags, adapters, and purposes as JSON without running anything, use `npm run --silent demo -- --list`.

For a machine-readable offline acceptance check, run `npm run --silent demo -- --suite`. A successful run exits 0 with every selected scenario marked `passed`. On failure, the suite exits nonzero: `failed` marks the first failed scenario and `not_run` marks the scenarios it did not attempt. `summary` counts each outcome. Offline success does not verify your WeChat login or your Agent.

Use `npm run demo -- --timings` to see one loopback File Agent sample broken into acceptance, local work and simulated confirmation. This does not measure a real model, phone or WeChat service. Use the offline demo’s `--help` flag to see its scenarios without running them. `npm run demo -- --muse-legacy` verifies only the older native Muse keeper handoff in a local fixture. It does not run hosted Muse, use your account or cover the File + Hook route.

Run `npm run demo -- --webhook-retry` to verify the signed example rejects one request before executing the Agent, then accepts the correlated retry once. No real account or model is used.

Run `npm run demo -- --attachment-bundle` to run a real local bridge and send two synthetic files to the simulated receiver. It checks both sets of bytes, order, the original chat and one confirmation per file.

Run `npm run demo -- --attachment-restart` to try a file queued while the demo bridge is stopped. A restart returns the exact bytes, and a second restart checks that an already-confirmed file is not sent again.

Run `npm run demo -- --webhook` to verify a signed Webhook and reply entirely offline. `npm run webhook-example` is a loopback-only starting point for your own handler, requiring `WEBHOOK_SECRET` in the local environment.

Run `npm run demo -- --webhook-async` to see the Agent accept a signed task with HTTP 204 and later return one reply to the same simulated chat. In your own handler, return the example’s `localWebhookAccepted` only after securing the job in your queue; an ordinary empty/undefined return is not acceptance. A follow-up after the Webhook accepts work is a new task. If local upload or delivery fails after acceptance, the bridge records the failure and does not call the Agent again.

For a synchronous Webhook reply, return `{"file_paths":["report.pdf","chart.png"]}` (up to four attachments and eight outgoing items including any caption parts) to send several files in order. Configure `WEBHOOK_OUTPUT_DIR` to an existing dedicated output directory, keep credentials elsewhere, and write all files there before returning. Paths are relative to that directory or verified absolute paths inside it; do not mix `file_path` with `file_paths`. Following [Tencent’s published sender behavior](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md#sendmessage), the bridge submits each file as a separate item to the original chat and checks each receipt. It stops on a missing or failed receipt, records partial progress, and does not replay the bundle. Use `npm run requeue -- --list` to see confirmed and planned parts without exposing the file names. Verified offline, not on a real device. Run `npm run demo -- --webhook-bundle` to rehearse the signed two-file route offline. A single Webhook attachment and its caption also use separate submissions; the bridge does not send a caption after an unknown attachment outcome.

Run `npm run demo -- --multi-binding` to try two actual bridge processes against separate simulated logins: both receive the same synthetic sender and message ID, yet each delivers only its own reply. This is an offline isolation check, not multiple bots on one real account.

Run `npm run demo -- --mcp` to try the real MCP stdio adapter entirely offline: read a redacted snapshot, verify received attachment bytes, reply once by receipt, then acknowledge only the selected message.

[Private MCP workflow and copyable requests](docs/mcp-workflow.md).

**3. Bind your WeChat account.** Scan and confirm in your WeChat app, then send the bot a message such as “hello” when the wizard asks. If the relay identified your account during sign-in, the wizard waits for a message from that account, not another sender. Press Enter at the allowlist prompt to keep the owner-only default.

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

<a href="docs/assets/agent-bridge-overview.png"><img src="docs/assets/agent-bridge-overview.png" alt="Architecture diagram: WeChat and your existing AI agent communicate through the open-source bridge" width="760"></a>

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

The relay accepts poll data only after a successful HTTP response with valid message records (iLink JSON bodies are capped at 8 MiB; CDN file limits are separate), and persists the inbox and deduplication state before advancing the upstream cursor. While a burst is buffered, the bridge polls briefly and dispatches as soon as the merge window ends. Idle polling remains long. Media transfers are encrypted, and the relay validates filenames and sizes before writing files. See the [architecture](docs/architecture.md) and [iLink protocol](docs/ilink-protocol.md) notes.

For messages with several attachments, the bridge can opt into `MEDIA_DOWNLOAD_CONCURRENCY=2` in its binding configuration (range 1–4, default 1). It preserves attachment order and keeps existing per-file limits; more concurrent Downloads can use more connections.

For example, `DOWNLOAD_MEDIA=false` or `DOWNLOAD_MEDIA=0` disables fetching incoming attachments. Supported on/off settings accept 0/1 or true/false; invalid values stop startup.

Set `QUOTE_CACHE_DAYS=0` to skip reading/writing the local quote cache without deleting existing history. Provider inline quotes still work. Values 1–30 limit cache retention, with 30 the default.

## Features

| Feature | How it works |
| --- | --- |
| **QR login with no public port** | Uses WeChat iLink (ClawBot). The local relay listens only on `127.0.0.1` and reaches WeChat over outbound HTTPS. |
| **Bring your own assistant** | File inbox and outbox, a webhook with optional HMAC signing, Muse compatibility mode, or stdio MCP. |
| **Two-way media and chat features** | Text, images, files, and short videos, with typing indicators, restored quotes, and long-reply splitting. Voice is inbound only; upstream transcripts are kept when available. |
| **Burst merging and send confirmation** | Sliding merge window, short polling before dispatch, and a final check before sending. A send requires both a successful HTTP response and a valid `message_id`. Inspect failed deliveries locally. Uncertain or partially delivered replies are held rather than replayed. |
| **Owner-only by default, isolated accounts** | Messages outside the allowlist never reach the assistant. Each binding keeps its own session, allowlist, and local data. |
| **Lightweight runtime** | Node.js ≥18 on Windows, macOS, and Linux, with zero third-party npm runtime dependencies. |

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

The two probe routes log `queued_at_ms`, `model_started_at_ms`, and `sent_to_wechat_at_ms` for enqueue, backend start, and upstream send confirmation. A confirmation is not a read receipt. Timeouts and unconfirmed sends are not successful latency samples. The `elapsed_ms` object measures the same intervals on a monotonic clock so wall-clock adjustments do not distort them. Confirmed durations are null if delivery was not confirmed.

### Reproduce a one-shot switch

On a binding configured with the [Muse file hook](docs/muse-wake.md), send the command as the owner, wait for confirmation, then send a short synthetic test message.

| Command | Next message | Afterward |
| --- | --- | --- |
| `/ai test` | Exactly one reply labeled `【假后端测试】`. No key or model call is needed. | Muse is restored. Use the literal `模拟超时` to test that a late reply is discarded. |
| `/ai deepseek-test` | Optional paid API test. Requires the same verified private chat and login on an updated bridge and relay. Run only with the owner's approval and `DEEPSEEK_API_KEY` injected as a secret environment variable. Only the short text is sent, without attachments, quotes, history, or WeChat IDs. | Muse is restored. Failures are not retried or sent later. There are at most 10 API attempts per deployment directory; restarting does not reset the limit. |

Use standalone plain text for all probe commands. Quotes and media captions are not commands. Send `/ai status` in that private chat to see whether a one-shot test is waiting. The check does not run or consume the probe. An armed paid test expires two minutes after its confirmation. Send `/ai cancel` in the same private chat to clear an unused test without calling a model.

## Security and data boundaries

- **Keep sessions and keys in the deployment environment.** Do not put sessions, `DEEPSEEK_API_KEY`, relay tokens, or webhook secrets in code, ordinary configuration, shell history, logs, or deployment archives.
- **Require upstream confirmation.** An upstream `ret: 0` without a valid `message_id` is not a successful send. The upstream cursor advances only after persistence. Local relay control replies such as send confirmations and upload tickets are capped at 1 MiB; that limit does not apply to inbox snapshots or attachments.
- **Keep the relay private.** The relay binds to loopback. WeChat API and CDN destinations are checked against the WeChat HTTPS allowlist. Media transfers require successful upload authorization and do not follow CDN redirects; a configured webhook or DeepSeek is a separate outbound connection. Configure direct relay and Webhook endpoints; the runtime bridge, MCP and iLink requests do not follow redirects.
- **Require manual re-login.** If the WeChat session expires (`-14`), the bridge alerts once and does not generate a QR code automatically. Outbound voice is blocked.

## One-time reminders

Users can just ask in ordinary language. For the setup an Agent needs and the exact local tool contract, see [natural-language reminders](docs/reminders-agent.md).

Run the normal local relay and keep the bridge or MCP inbox consumer running. From the same checkout and binding, open a separate terminal for `npm run reminder -- run` and leave it running. On a named binding, set the same `BINDING` and loopback relay address in both terminals. The runner does not poll your inbox independently, start the relay, or invoke a model.

Only after the owner explicitly asks, a trusted local Agent may run `npm run reminder -- add "2030-01-01T20:00:00+08:00" "Submit the report" --owner-requested` (replace the sample date and text). Time must include a UTC offset or Z. No chat message automatically registers reminders. Check `npm run reminder -- list` or cancel an unclaimed reminder with `npm run reminder -- cancel ID`.

Reminders only use a verified original owner private chat and its current login. After restart, an unclaimed reminder more than five minutes overdue expires. Once claimed it cannot be canceled; an interrupted or unconfirmed submission is unknown and is never retried. Status is local; confirmed means the upstream acknowledged it, not that you read it. Keep the computer and local relay running. Real-device delivery and long-term context validity have not been tested for this feature.

## FAQ

**How do I discover file-mode commands in WeChat?** As the owner, send `/bridge help` as a standalone text in the connected private chat. It lists file-task and test commands without waking the Agent; plain `/help` remains available to the Agent. Use `/bridge timing` in the verified owner chat to see the median and slowest among up to 20 recent measured, confirmed file tasks. It is acceptance-to-upstream time, not model latency or a read receipt.

**Do I need to scan again after a restart?** Not while the session is valid. Leave `npm start` running in one terminal, then run `npm run bridge` in another. In MCP mode, let the client start the adapter rather than starting another inbox consumer for that binding. If the session has expired, run `npm run login` and scan manually.

**Why is starting another bridge blocked with an unknown PID?** The existing lock may still be initializing. Wait, then check the process for that binding. Only back up and move an unreadable local `.bridge.lock` after you have confirmed that no bridge process is using that binding. If stale-lock recovery itself was interrupted, the same check is required before moving the retained `.bridge.lock.reclaim` marker.

For inspection without raw transport data, pass `projection: "redacted"`. The snapshot keeps message text, attachment indexes and receipt IDs but omits sender IDs, context tokens, transport URLs and keys. Your message text itself is not scanned or redacted.

**Can MCP reply without reading the transport token?** `wechat_reply_retained_text` uses the current `binding`, retained entry `id` and your text (up to 2,048 UTF-8 bytes). It can submit once to the verified original owner chat before the entry is acknowledged. Repeating an already confirmed request returns the earlier message ID; an uncertain submission is not retried. Inspect the original chat when delivery is uncertain.

To inspect an existing reply without submitting anything, use `wechat_retained_reply_status` with the same `binding` and `id` while still retained. It tells you whether this receipt reply path recorded no submission, confirmation, or an unknown confirmation. The check never resends. If it reports `inbox_reply_state_unavailable`, keep the pending receipt and verify the original private chat before considering any new send.

**Can an MCP client receive attachments?** Call `wechat_download_attachment` with the current retained snapshot’s `binding`, entry `id` and zero-based `index` in its item list, before acknowledging it. Only images, files and videos from the verified original owner chat are supported. It saves one local copy under the binding’s media folder and returns its path and size, not the media key. It never sends or acknowledges a message.

**Can MCP check the backlog without reading messages?** Call `wechat_inbox_status` to see only the selected relay’s pending count and capacity. It does not poll WeChat, create receipts or modify the queue. These are local counts, not a count of unread WeChat messages. Older relays do not support this call.

**How do I avoid clearing an MCP inbox too soon?** Call `wechat_read_retained_inbox`, persist the messages your client handles, then call `wechat_ack_inbox` with the same snapshot binding and only those receipt IDs. Use optional `limit` (1–200) to handle the oldest pending messages in small batches; `total_pending` and `has_more` describe that snapshot. Keep one consumer per binding. Older relays report unsupported rather than clearing the inbox. The default retained view and its acknowledgment exclude records known to come from a previous login. The count-only `wechat_inbox_status` matches the visible login scope once positively known. Older records without saved login proof remain compatible; keep bridge and relay on the same release so the bridge can quarantine known old work separately. The legacy `wechat_read_inbox` accepts only a literal boolean `true` for whole-inbox acknowledgment; prefer specific retained receipts.

**Did the bridge receive my message?** In the original private chat, the owner can send `/bridge doctor` in file mode. It confirms receipt of this check and counts that chat’s active and attention tasks. It does not contact or verify your assistant.

**What does MCP health return?** `wechat_health` reports login state, the bot suffix, a known poll error category, owner ID and whether its reply context is cached. It does not return credential values or arbitrary relay error bodies. Check the relay URL and credential if it reports `relay_unauthorized`; for `relay_health_unavailable`, check that the relay is running and serves both health and identity endpoints.

**What does MCP sending return?** A confirmed send returns a message receipt, the bridge client ID when present, and basic upload metadata for media. Unknown relay errors are classified without including their original payload. If no media recipient is specified, the relay must report a logged-in owner before the adapter opens the file. An unconfirmed send is not proof nothing arrived.

**Why did an MCP call time out?** Each relay request has a 20-second limit, including reading the response. A failed read returns `relay_timeout` or `relay_unreachable`. For `wechat_delivery_unknown`, check the original WeChat chat before sending again. `inbox_ack_unknown` means the acknowledgment may already have removed that inbox batch.

**Can family or colleagues use my bot?** Unknown senders are ignored by default. Run `npm run whitelist` to find a pending ID, then `npm run approve -- <user_id>` and restart the bridge.

**Can one machine serve multiple WeChat accounts?** Yes. Use a separate binding and port for each account. For example:

```bash
node scripts/setup.mjs --binding work --port 8788
npm run bindings
```

Run one inbox consumer per binding. A named binding uses its own relay token file or an explicitly provided `RELAY_TOKEN`; only `default` can use the old root/project token fallback. One-shot backend tests do not require rescanning the QR code.

**Can I send an image, file, or short video from the command line?** Yes. Without `--to`, the relay must positively report a logged-in owner before the CLI proceeds. Once the intended chat has sent a message and the current login has cached its context, use the following example and swap `--image` for `--file` or `--video` as needed. Outbound voice notes are not supported. Each relay request has a 20-second limit including its response body. If delivery is unknown, check the original chat instead of resending. After a re-login or an upgrade from a release without login-scoped context, have the intended chat send a new message before using proactive sending.

```bash
npm run send-media -- --image ./pic.png --text "Freshly exported chart" --push
```

Several selected attachments, or an attachment plus a caption, are submitted one at a time only while the same relay login is verifiable. Read `message_ids` for confirmed parts. If a part is unconfirmed, verify the original chat rather than resending the entire bundle.

**Why is the mock backend faster than Muse?** The mock returns a fixed test reply without running a model. The Muse hook wakes the assistant when a file arrives and waits for it to generate a reply. Use the mock to assess bridge overhead, not model performance.

## Operations and development

| Command | Purpose |
| --- | --- |
| `npm run preflight` | Check the Node version, core files, and local environment. |
| `npm run bridge -- --check-config --show-settings` | Also show the effective pacing and media settings without displaying addresses, paths or credential values. Does not measure reply latency. |
| `npm run bridge -- --check-config --require-webhook-output` | Check that this binding uses Webhook and has a configured output directory before trying file bundles. No bridge, file uploads or requests are started. |
| `npm run bridge -- --check-config --require-webhook-signing` | Require evidence that a signing secret is configured, without opening it, authenticating or proving a real request would verify. Can be combined with the output directory check. |
| `npm run bridge -- --check-config` | Validate the bridge’s startup settings and credential source presence without opening credential files, taking the bridge lock, or contacting a service. Does not prove the credential or login works. |
| `npm run health -- --binding work` | Check relay, login, and pending work for a specific binding; an unresponsive relay reports `relay_timeout`. |
| `node scripts/setup.mjs --help` | List setup and maintenance commands without starting the wizard. |
| `npm run bindings -- --conflicts` | Flag saved bindings that specify the same loopback relay port. Reports local binding names and ports only; it does not probe services or flag a remote host with the same port. |
| `npm run bindings -- --share` | Share only counts of bindings and visible local configuration, credential, saved-session and alert files, not their contents, paths, names or addresses. Does not check if a login is currently valid. |
| `npm run task-queue -- --binding <name>` | Read the selected binding’s local file-task counts and recent receipts. Does not read chat text, change jobs or contact WeChat. These are journal observations, not a fresh delivery check. |
| `npm run task-queue -- --require-no-active` | Require a readable selected local journal with no active file tasks. Exit 0 means none observed, 2 means active tasks, 1 means missing or unreadable. Unknown delivery results are counted separately. This snapshot is not proof that it is safe to restart, that the Agent stopped, or that new messages cannot arrive. Add `--wait 60` to wait for one final local observation (1–600 seconds). Missing or unreadable data still fails immediately. |
| `npm run task-queue -- --state attention --limit 20` | Filter receipts before limiting the list; use `active`, `attention`, or a state such as `unknown`. `matched` is the filtered count; `total` and `counts` cover the selected journal. |
| `npm run task-queue -- --watch --state active` | Watch the selected local journal in your terminal. Prints one JSON line initially and again only when the view changes. Ctrl+C stops it. No network polling or task changes. |
| `npm run task-queue -- --receipt F-0123456789` | See one receipt’s local timing intervals and scrubbed delivery diagnostic. No raw chat, auth values or file paths. It never rechecks or resends. A `local_receipt_pending` hint means an upstream receipt was saved locally, but the main record is still unresolved. Do not resend. |
| `npm run task-queue -- --receipt F-0123456789 --reply-file-state` | Report only whether the matching local output file is present, empty, missing or unverifiable. This does not open its contents, confirm a valid result, send anything or retry delivery. |
| `npm run task-queue -- --receipt F-0123456789 --brief` | Read one short status from the local journal (English by default, add zh for Simplified Chinese). A local observation only; does not recheck delivery, write or resend. Add `--watch` to print only changes to the plain local status. |
| `npm run task-queue -- --receipt F-0123456789 --share` | Print a redacted snapshot of one local task’s state, durations and known diagnostic. No receipt, binding name, task contents, raw response or file path. Nothing is uploaded or sent. |
| `npm run worker-heartbeat -- --check --wait 5` | Wait up to the supplied seconds (1–90) for a fresh local File Agent signal. Does not start a worker, write a heartbeat, contact WeChat or verify the model. |
| `npm run worker-heartbeat -- --check` | A cooperating File Agent can run `npm run worker-heartbeat -- --binding work` to write one local signal. Check it without changing anything with `npm run worker-heartbeat -- --binding work --check` (60 seconds by default). Fresh means the worker recorded a signal, not that the model is online or doing a specific task. Neither command contacts WeChat. The owner can see the same optional signal with `/bridge doctor` in the verified private chat. |
| `npm run task-queue -- --claims --ages` | Add longest observed wait since local acceptance for each claim category, plus a count of tasks without a usable timestamp. No receipts or task contents are shown. |
| `npm run task-queue -- --claims` | Count verified, absent, and unverifiable local claims for this binding’s unfinished tasks. Does not expose task IDs or assert a worker is executing. |
| `npm run task-queue -- --receipt F-0123456789 --claim-state` | Report whether that binding has a verified local claim for this receipt. A claim is not proof that the Agent is executing. Does not clear, restart, or resend the task. Add `--watch` to follow this receipt and its local claim marker without changing either. |
| `npm run task-queue -- --receipt F-0123456789 --wait 60` | Wait up to 60 seconds for an existing local receipt (1–600 supported). Prints one final JSON result; exit 0 means upstream confirmation was recorded, 1 means not confirmed or unavailable, and 2 means the wait timed out. Does not retry or contact WeChat. |
| `npm run task-queue -- --timings` | Summarize each recorded stage of retained, confirmed file tasks by sample count, median, nearest-rank P95 and maximum. Add `--since 24h` (from 1 minute to 30 days) to limit rows by recorded acceptance time, with missing/invalid times counted separately. Missing timing is not zero; these are local bridge observations, not model benchmarks. Add `--share` for a manually shareable aggregate without the binding name, task IDs or absolute timestamps. |
| `npm run task-claim -- --next --preview` | Preview the next verified unclaimed file task with no reservation or payload output; availability is a momentary snapshot. Add `--wait 30` to wait 1-60 seconds for a verified candidate without claiming it. No task by the deadline still returns `no_task_available`; missing or unreadable state is an error. |
| `npm run task-claim -- --next` | Claim the oldest verified, unclaimed local file task in this binding. Prints its task basename and receipt, or `no_task_available`; does not start the job or replay an existing claim. |
| `npm run task-claim -- --receipt F-0123456789` | Claim a single verified local job from its WeChat receipt. Prints the matching local task basename; rejects ambiguity and cannot reclaim an existing job. |
| `npm run task-claim -- --task <inbox-basename>` | Cooperating local file Agents can claim the same task only once before doing work. A claim is not a running or delivered status; recovery is not automatic. |
| `npm run task-started -- --task <inbox-basename>` | Have the file Agent explicitly report that it started. The owner can see that status in the original chat; it does not imply delivery. You can use `--receipt F-…` instead of the basename. |
| `npm run task-failed -- --task <inbox-basename>` | Report a definite file Agent failure without publishing chat content. It cannot replace an existing reply. Check `/status` in the original chat. You can use `--receipt F-…` instead of the basename. |
| `npm run task-canceled -- --task <inbox-basename> --check` | Check the verified cancellation request and its confirmation state without stopping work, creating an acknowledgment, or revealing the control token. |
| `npm run task-canceled -- --task <inbox-basename> --cancel-id <control-id>` | A file Agent reports a verified stop after actually stopping the matching job. This does not terminate any process itself. |
| `npm run task-reply -- --receipt F-0123456789 --file ./report.pdf` | Use the shown task receipt instead of the inbox file name. Resolves only an active task in the selected binding and queues a reply locally; it does not confirm delivery. |
| `npm run task-reply -- --task <inbox-basename> --file ./report.pdf` | Publish an Agent file reply for an active task in the selected binding, without overwriting an earlier reply. This is local queueing, not delivery confirmation. |
| `npm run task-reply -- --task <inbox-basename> --file ./report.pdf --file ./data.csv` | Repeat `--file` to return several files from the same task (up to four media attachments total). The updated bridge waits for all files, sends each in order to the original chat, and does not replay a partially confirmed delivery. Keep the CLI and bridge on the same version. |
| `npm run task-reply -- --task <inbox-basename> --text-file ./reply.md` | Publish a bounded (16 KiB) UTF-8 document as reply text without copying it into the shell. Use this instead of `--text` for multiline content, or use `--file` to deliver a longer document as an attachment. Does not print the content or send directly. |
| `npm run send-media -- --file ./report.pdf --dry-run` | Preview attachment type, size and destination mode without reading contents or contacting the relay. |
| `npm run doctor -- --binding <name>` | Read-only diagnosis of binding configuration, local relay and login. Follow `next_step`; a ready result means you can test your agent, not that it has replied. No redirects, external requests, or credential output. |
| `npm run doctor -- --require-bridge` | Require local bridge-lock evidence too. A live PID is not proof the bridge responds; test your Agent separately. MCP clients are checked separately. |
| `npm run doctor -- --require-worker-heartbeat` | Also require a File Agent signal recorded within the last 60 seconds by the selected binding. Can compose with `--require-bridge-poll` and `--share`; does not start the Agent or prove model availability. |
| `npm run doctor -- --require-bridge-poll` | Also require a locally recorded successful poll within the last two minutes for the currently recorded bridge startup. Separates fresh, stale, failing and missing evidence without exposing PIDs or errors. This is not an Agent or delivery check. |
| `npm run doctor -- --verify-relay-build` | Compare the running loopback relay’s startup source fingerprint against this install, even when version labels match. Reports match, difference or unavailable evidence; no restart, credential access, or Agent check. |
| `npm run doctor -- --share` | Print a redacted support report with runtime, local check results and aggregate task/failure counts. It never files an issue or includes message text, ids, paths or credentials. Review it before pasting it into an issue. |
| `npm run requeue -- --transfer` | Inspect local evidence of an interrupted requeue without replaying it or exposing the original payload. A missing entry does not prove it was sent. |
| `npm run requeue -- --dispatch` | List uncertain dispatch IDs. After stopping the bridge and reviewing that exact item, use `--review-dispatch <id>` to archive its private evidence and release the hold. It never retries or sends the item. |
| `npm run requeue -- --shutdown-holds` | Inspect private recovery-batch counts after a graceful shutdown could not write the normal queue. Nothing is automatically replayed. |
| `npm run requeue -- --list` | Inspect redacted dead-letter diagnostics. With no selector it is read-only; use a message ID or explicit `--all` to requeue eligible items. Check the original chat for uncertain or partial sends; requeue skips those. |
| `npm run prune-media -- --days 7 --max-mb 500 --dry-run` | Preview local decrypted-media cleanup by age and total size. Run without `--dry-run` to delete the selected files. |
| `npm run --silent mcp-config -- --binding <name> --absolute-node` | For a GUI MCP client unable to find Node on PATH, use the exact Node executable running this command. The output is specific to this computer and still contains no relay credential. |
| `npm run --silent mcp-config -- --binding <name>` | Reprint an existing MCP binding’s JSON configuration without logging in, starting a service or reading a relay credential. Run on the same computer as the client; keep only one inbox consumer. |
| `npm run mcp` | Start the stdio MCP adapter. |
| `npm test` | Run the offline automated tests without a WeChat login or API key. |

Before binding a live account, follow the [real-device checklist](docs/real-device-checklist.md). See [AGENTS.md](AGENTS.md), the [Muse hook and probe guide](docs/muse-wake.md), and the [changelog](CHANGELOG.md) for setup and implementation details.

## What’s new in v2.1

- **One-time reminders without a model lock-in.** A trusted Agent prepares the exact message ahead of time and confirms registration through its normal reply. The local runner sends the stored message at the scheduled time using the verified owner chat; no model runs at delivery.
- **Quiet File Agent admission.** There is no automatic acceptance text. Typing indicators, task IDs in the local journal, explicit task commands and final replies remain.
- **Safer deliveries and easier setup.** Separate, confirmed attachment receipts, no automatic retry when delivery is uncertain, read-only diagnostics and an offline demo catalog with per-scenario results.
- **Verification:** 530 offline tests and preflight passed for v2.1; no live WeChat or model test was performed for these changes.

New file-mode requests get a local task ID without an automatic chat reply. In the original private chat, the owner can list up to five recent task IDs and recorded statuses with `/tasks`. Use `/tasks active` for unfinished work with a short time-since-acceptance label, `/tasks attention` for failures, expiry or uncertain results, `/tasks done` for confirmed deliveries, and `/status F-...` for one task. Add a page number to browse older visible receipts, for example `/tasks 2` or `/tasks attention 2`. Pages reflect the current journal and can shift when new tasks arrive. Task details show time since acceptance while work is active, or time from acceptance to the upstream confirmation once complete. That is not model-only latency or a read receipt. Known delivery problems add a short next step without exposing the original error or suggesting a resend when delivery is uncertain. The bridge can continue looking for a completed reply in the background, even when no new message arrives. Attachment delivery uses the original private chat. If WeChat does not confirm a submitted send, the bridge keeps the output and does not resend automatically.

**Real-device check:** One new test request returned a single 20-byte text attachment automatically in WeChat. The file contents, `/status`, and a slow task were not checked in that run. This is separate from the three route timings below.

<a href="docs/assets/real-wechat-demo.png"><img src="docs/assets/real-wechat-demo.png" alt="WeChat screenshots: Muse replied to a greeting; a separate request automatically returned one 20-byte text file" width="650"></a>

**Upgrading or rolling back?** Follow the [upgrade and rollback guide](docs/upgrade.md#english) to preserve your binding, login, and delivery state. No new QR scan is needed while the session is valid.

## Contributing and support

Read the [contribution guide](CONTRIBUTING.md), file a [sanitized bug report](https://github.com/zhong23e/wechat-agent-bridge/issues/new/choose), or [report a vulnerability privately](SECURITY.md).

## References and acknowledgments

Protocol details and operational ideas draw on Tencent iLink / ClawBot (`@tencent-weixin/openclaw-weixin`), [wechat-ilink-muse-bridge](https://github.com/gfydfhcf/wechat-ilink-muse-bridge), and [wx-bot](https://github.com/lawrencewzen/wx-bot).

## License

[MIT](LICENSE).
