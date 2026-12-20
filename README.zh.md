# wechat-agent-bridge

**简体中文** · [English](README.md)

[![Node.js >=18](https://img.shields.io/badge/Node.js-%3E%3D18-339933?logo=nodedotjs&logoColor=white)](package.json)
[![npm 运行时依赖：0](https://img.shields.io/badge/npm_dependencies-0-475569)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue)](LICENSE)

**用手机微信给你的 AI 助手发消息，直接在同一个聊天窗口收回复。** 微信扫码只负责绑定机器人，文件、Webhook、Muse 或 MCP 负责接收和处理消息。

[快速开始](#快速开始--quick-start) · [架构](#架构) · [三条实测路线](#三条实测路线) · [FAQ](#faq) · [改动记录](CHANGELOG.md)

## 快速开始 / Quick Start

懒得自己敲命令？把下面这句英文直接复制发给你的 AI 助手（Claude Code、Cursor、Codex 之类的都行），它就会帮你把代码拉下来、跑完检查并启动安装。等屏幕出二维码了，你拿出手机扫一下、发句测试消息，就算配好了。

```text
Get the stable release from https://github.com/zhong23e/wechat-agent-bridge, read AGENTS.md, and use the adapter table below to choose and name the route for my existing Agent (File, Webhook, Muse, or MCP); from the folder with package.json, run npm run preflight and npm run demo before starting npm run setup, then pause for me to scan, confirm, and send the test message in WeChat myself; if there is no reply, use npm run doctor with the selected binding and tell me whether the relay, login, or Agent is the next thing to check.
```

> **ChatGPT Dot 云电脑（2026 年 12 月 17 日实测）：目前无法正常使用微信收发。** 项目可以安装，本机中转也能启动，但云电脑的网络拦截了微信 iLink 登录接口（`ilinkai.weixin.qq.com`，HTTP 403），安装向导无法取得登录二维码，因此无法在该环境完成微信登录或收发消息。

**准备：** 安装 [Node.js 24 LTS](https://nodejs.org/)，用 `node -v` 检查。CLI 最低接受 Node.js 18，但新装请用仍受维护的 LTS。不需要安装第三方 npm 运行时依赖。

**1. 获取稳定版源码。** 从 [v2.1 发布页](https://github.com/zhong23e/wechat-agent-bridge/releases/tag/v2.1)下载[源码 ZIP](https://github.com/zhong23e/wechat-agent-bridge/archive/refs/tags/v2.1.zip)并解压，在终端进入有 `package.json` 的文件夹。装了 Git 也可以：

```bash
git clone --depth 1 --branch v2.1 https://github.com/zhong23e/wechat-agent-bridge.git
cd wechat-agent-bridge
```

**2. 在项目根目录预检并启动向导。** Windows、macOS、Linux 命令相同：

```bash
npm run preflight
npm run setup
```

预检应显示 `"ok": true`。所选端口已占用或原服务健康检查异常时，向导会提示检查，不另起一个中转。本次启动的进程五秒内未通过健康检查时，向导只清理它自己启动的进程。通用桥完成初始化才记录 PID，已运行的桥不受影响。如果 PowerShell 拦截 npm 脚本，改用 `npm.cmd run preflight` 和 `npm.cmd run setup`。如果让 AI 辅助安装，先让它读 [AGENTS.md](AGENTS.md)。扫码确认由你本人完成。

**不扫码也能试。** `npm run demo` 在临时目录用真实桥、模拟微信上游和文件 Agent 跑一遍，显示接单、一次回复和模拟确认；不登录微信、不连接外部服务、不调用模型。 也可以运行 `npm run demo -- --attachment`，验证临时附件只上传、确认一次，并逐字节校对模拟接收结果；不涉及真机或微信联网。

运行 `npm run demo -- --suite` 一次验证 14 个本机场景，覆盖文件助手文字与计时、后端切换、附件重启恢复与组合回件、助手失败与取消、Webhook 投递与重试、MCP 回执、模拟 Muse 守护流程及绑定隔离。有一项失败就会报错，不登录、不调模型。 运行 `npm run demo -- --switch` 单独演示：同一模拟私聊，只让假后端回一次，下一条恢复原文件助手。 只想跑部分本地检查时可用 `npm run demo -- --suite --only file-timings,muse-legacy`。

如需以 JSON 查看套件的场景 ID、参数、适配器和用途而不运行场景，请用 `npm run --silent demo -- --list`。

需要机器可读的离线验收结果时，运行 `npm run --silent demo -- --suite`。全部选中的场景通过时退出码为 0，每项标为 `passed`。有故障时退出码非 0：`failed` 是首个失败项，`not_run` 是尚未执行的项目；`summary` 汇总各状态数量。离线通过不代表你的微信已登录，也不代表你的 Agent 已连通。

运行 `npm run demo -- --timings` 可取一个本地文件助手模拟样本，分开看接单、产出及模拟确认耗时；不是模型、手机或微信服务的实测。 不想执行时，用 `npm run demo -- --help` 先查看可选的离线场景。 `npm run demo -- --muse-legacy` 只在本机模拟旧式 Muse keeper 交接，不运行云端 Muse、不使用账号，也不等于验证 File + Hook 路线。

运行 `npm run demo -- --webhook-retry` 可离线验证：签名请求先被限流一次，带同一派发标记的后续尝试才执行助手，最终只确认一次。无需登录或调用模型。

运行 `npm run demo -- --attachment-bundle` 可让真实本地桥向模拟接收方回传两份虚构文件，校验原会话、文件内容、顺序和逐份确认。

运行 `npm run demo -- --attachment-restart`，可试文件在模拟桥停机时落盘、重启后按原字节回传，再重启核验已确认文件不补发。

运行 `npm run demo -- --webhook`，可以纯本机练习 Webhook 签名和回包。`npm run webhook-example` 是只监听回环地址的接入示例，在本地环境中设置 `WEBHOOK_SECRET` 后才能启动。

运行 `npm run demo -- --webhook-async`，可见助手验签后用 HTTP 204 接单、稍后把一条结果回到同一个模拟聊天。接自己的助手时，任务可靠入队后才返回示例中的 `localWebhookAccepted`；普通空值不算接单。 Webhook 接单后，之后到达的追问会作为新任务；已接单的任务若本地上传或发送失败，桥会记录故障，不再次调用助手。

同步 Webhook 回件可返回 `{"file_paths":["report.pdf","chart.png"]}`，按顺序发送多份文件（最多四个附件，连同附言分段最多八项发送）。请将 `WEBHOOK_OUTPUT_DIR` 配置为已存在的专用输出目录，凭证保存在别处，并在返回前写完文件。使用输出目录内的相对路径或经校验的绝对路径，不要混用 `file_path` 与 `file_paths`。按[腾讯公开的发送方式](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md#sendmessage)，中转向原聊天逐份提交，分别核对回执。遇到失败或缺少回执就停止后续发送，记录已确认进度，不自动补发。 运行 `npm run requeue -- --list` 可查看已确认和预计项数，不显示附件名称。已离线验证，未做真机验证。 运行 `npm run demo -- --webhook-bundle` 可在本地演练签名双文件回件。 Webhook 单个附件和附言也分开发送；附件结果不明时不会再发附言。

运行 `npm run demo -- --multi-binding`，可离线试同时运行两套桥：两个模拟登录收到相同的发件人和消息编号，各自收件、各回一条，不串线。这不等于给一个真实微信账号同时绑两个机器人。

运行 `npm run demo -- --mcp` 可离线验证真实 MCP：读取去传输凭据的快照、核对收到的附件字节、凭回执只回复一次，再只确认选中的收件。

[MCP 原私聊工作流与请求模板](docs/mcp-workflow.zh.md)。

**3. 绑定自己的微信。** 手机扫码并确认，按向导提示给机器人发一句「你好」。中转在登录时认出你的账号后，只把该账号发来的消息算作验证通过。白名单提示时直接回车即可保持仅主人模式。

**4. 接入 Agent，验收第一条回复。**

| 选项 | 模式 | 接下来做什么 |
| :---: | --- | --- |
| `1` | `file` | 让助手读 `bindings/<绑定名>/file-bridge/inbox/` 并按 [AGENTS.md](AGENTS.md) 把回复写入对应的 `outbox/`。下方的 Muse 钩子与一次性测试使用该模式。 |
| `2` | `webhook` | 填写 `WEBHOOK_URL`；建议配置 HMAC 签名密钥，向导会将其与普通配置分开保存。 |
| `3` | `muse` | 使用 `.inbox-seen.jsonl` 兼容模式，沿用已有 Muse 值守流程。它不同于下方实测的文件钩子。 |
| `4` | `mcp` | 把向导打印的 stdio MCP 配置复制给客户端并重启客户端。 |

```bash
npm run health
```

确认 `relay_up: true` 和 `logged_in: true`，再用自己的微信给机器人发「请回复 bridge-ok」。**同一个微信窗口**收到你接入的 Agent 回复 `bridge-ok` 才算跑通。健康检查只证明中转和登录；如果健康但不回，先确认所选后端正在运行并指向同一个绑定，再查看[真机验收清单](docs/real-device-checklist.md)。

## 架构

<a href="docs/assets/agent-bridge-overview.png"><img src="docs/assets/agent-bridge-overview.png" alt="架构示意：微信与现有 AI Agent 通过开源桥双向通信" width="760"></a>

```text
手机微信 / ClawBot
        ↕  iLink HTTPS 长轮询 · CDN 媒体
本机中转 src/local-relay.mjs（127.0.0.1，处理登录态、游标、媒体和发送确认）
        ├── scripts/bridge.mjs（白名单、连发合并、发送前复查、回包）
        │     ├── file → 本地 inbox/outbox → 本地助手或 Muse 唤醒钩子
        │     │           └── 主人单次测试 → 假后端 / DeepSeek
        │     ├── webhook → HTTP 回调
        │     └── muse → .inbox-seen.jsonl 兼容模式
        └── adapters/mcp-server.mjs → stdio MCP 客户端
```

轮询成功后，先落盘收件箱和去重状态，再推进上游游标；HTTP 失败或消息格式不正确的回包不能推进游标，合法的空闲回包仍兼容。iLink JSON 回包上限 8 MiB，不影响走 CDN 的附件体积上限。有消息等合并时进行短轮询，到期优先派发；闲置时仍用长轮询。媒体走加密上传／下载，文件名和体积在落盘前校验。详见[架构说明](docs/architecture.md)和 [iLink 协议](docs/ilink-protocol.md)。

消息含多个附件时，可在当前绑定配置设置 `MEDIA_DOWNLOAD_CONCURRENCY=2`（范围 1–4，默认 1）。不会打乱附件顺序或放宽单文件限制；并发更多也会占用更多连接。

例如 `DOWNLOAD_MEDIA=false` 与 `DOWNLOAD_MEDIA=0` 都会关闭入站附件下载。相关开关支持 0/1 或 true/false，拼错会在启动时提示。

当前绑定设置 `QUOTE_CACHE_DAYS=0` 可关闭本地引用缓存读写，不删除原有历史；微信消息内附带的引用仍可用。1–30 天可选，默认 30 天。

## 特性

| 能力 | 实现 |
| --- | --- |
| **扫码登录，无需公网端口** | 走微信 iLink（ClawBot）通道；本机中转只监听 `127.0.0.1`，通过出站 HTTPS 收发。 |
| **接入自己的助手** | 文件收发、带可选 HMAC 签名的 Webhook、Muse 兼容模式或 stdio MCP。 |
| **双向媒体与聊天体验** | 文本、图片、文件与短视频；支持正在输入、引用还原、长回复分段。语音仅支持入站，保留上游可用的转写。 |
| **连发合并与发送确认** | 滑动合并窗口、派发前短轮询、发送前复查；HTTP 响应成功且收到有效 `message_id` 才记成功，失败可本地排查；未确认或只发出部分的回复保留记录，不重投。 |
| **默认仅主人，多账号隔离** | 非白名单消息不会交给助手处理；不同绑定隔离会话、白名单和本地数据。 |
| **轻量运行** | Node.js ≥18，支持 Windows、macOS、Linux，无第三方 npm 运行时依赖。 |

## 三条实测路线

**2026-12-17 · 同一微信桥的真机测试。** 表中为成功样本，单独列出超时；样本少，用来比较当次表现，不是普遍承诺。

| 路线 | 成功样本 | 实测（秒） | 本批代表值 | 计时口径 |
| --- | :---: | --- | ---: | --- |
| **假后端** `/ai test` | 1 | 4.39 | **4.39 秒** | 桥入队 → 微信上游发送确认 |
| **DeepSeek** `/ai deepseek-test` | 3 | 6.7 / 5.8 / 6.5 | **6.5 秒**中位数 | 桥入队 → 微信上游发送确认 |
| **Muse 钩子**（文件适配器） | 3 | 30 / 24 / 32 | **30 秒**中位数 | 微信端发出 → 收到回复的全程 |

- **假后端是桥接基线。** 该样本中，合并窗口耗时 **3.01 秒**，执行探针到发送确认 **1.38 秒**。模拟超时没有迟到补发，下一条普通消息恢复 Muse。**4.39 秒是一次实测，不是固定下限**，假后端也不调用模型。
- **DeepSeek 设定为 `deepseek-flash`、关闭思考，最多 64 个输出 tokens。** 三次各用 5 个输入 tokens，输出依次为 **30 / 27 / 11**。换凭据前另有一次约 **10 秒**的超时，没有回复，未计入成功样本。把发送开关命令、等确认再发探针也算进去时，操作者记录的体感耗时为 **13 / 13 / 10.56 秒**，与表内口径分开。
- **Muse 真机显示了「正在输入」。** 该路线的全程数据包含唤醒、生成和回包；没有单独的唤醒计时，且起止点与桥内日志不同，不做精确差值归因。
- **派发延迟修复前后：** 相同的「入队 → 后端开始」一段由 **20.35 秒**变为 **3.01 秒**。修复后合并窗口到期会优先派发，不再多等一轮空闲长轮询。

桥内两条探针的日志用 `queued_at_ms`、`model_started_at_ms`、`sent_to_wechat_at_ms` 区分入队、开始执行和上游确认。发送确认不代表对方已经看到；超时或未确认时不把该样本算入成功时延。 `elapsed_ms` 用单调时钟记录相同区间，不受系统时间调整影响；未获回执时，涉及确认的耗时为 null。

### 复现单次切换

在已配好 [Muse 文件钩子](docs/muse-wake.md)的绑定中，由主人单独发命令并等确认，再发一条无私人信息的短文字。

| 命令 | 下一条消息 | 之后 |
| --- | --- | --- |
| `/ai test` | 只回一条 `【假后端测试】`；无需密钥，不调模型。 | 恢复默认 Muse；可以用 `模拟超时` 验证迟到回包被丢弃。 |
| `/ai deepseek-test` | 可选付费 API 试验。需要新版桥与中转验证同一个登录、同一个私聊。仅在主人批准并通过私密环境变量注入 `DEEPSEEK_API_KEY` 后使用。只发短文本，不带附件、引用、历史或微信 ID。 | 恢复默认 Muse；失败不重试、不补发。同一部署目录最多 10 次 API 尝试，重启不重置。 |

测试相关命令需要单独发纯文字，引用和媒体说明不会被识别为命令。在同一个私聊发 `/ai status` 可查看有没有待用测试。只查询，不调用模型或用掉测试机会。付费测试在确认后的两分钟内有效。想放弃时，在同一个私聊发 `/ai cancel` 即可关闭还没用掉的测试，不调用模型。

## 安全与数据边界

- **登录态与密钥留在部署环境。** 不把会话、`DEEPSEEK_API_KEY`、中转或 Webhook 密钥放进源码、普通配置、命令行历史、日志或部署包。
- **收到上游确认才记成功。** 上游只返回 `ret: 0`、没有有效 `message_id` 时，不把它算作发送成功。只有先落盘，才推进上游游标。本机中转的发送确认、上传授权等控制回包上限 1 MiB，不限制收件快照或附件。
- **中转不暴露公网。** 微信 API 和 CDN 的上游地址按微信 HTTPS 白名单校验。媒体上传须先获有效授权，上传、下载不跟随 CDN 跳转；另配置的 Webhook 或 DeepSeek 是单独的出站访问。中转、Webhook 使用最终地址；桥、MCP 与 iLink 请求不跟随跳转。
- **过期不自动扫码。** 微信会话过期（`-14`）时告警一次，由主人决定何时重新登录；出站语音在各入口拦截。

## 一次性提醒

用户只需在微信里用平常的话提出提醒。一次性接入及助手后台工具契约见[自然语言提醒](docs/reminders-agent.md#微信里怎么用)。

正常运行本地中转以及桥或 MCP 收件客户端。在同一项目目录另开终端运行 `npm run reminder -- run` 并保持运行。若使用命名绑定，两边设置相同的 `BINDING` 和本地回环中转地址。提醒进程不会单独轮询收件箱、启动中转或调用模型。

只有主人明确要求时，可信的本地 Agent 才可用 `npm run reminder -- add "2030-01-01T20:00:00+08:00" "交报告" --owner-requested`（替换示例日期和正文）。时间必须带 UTC 偏移或 Z。微信正文不会自动创建提醒。用 `npm run reminder -- list` 查看状态，或用 `npm run reminder -- cancel ID` 取消尚未领取的提醒。

提醒只发送到已核实的主人原私聊，登录及会话证明须仍然相符。重启时，超时五分钟以上且尚未领取的提醒记为过期。领取后不可撤回，提交中断或缺少确认记为未知，绝不自动补发。状态在本地查看；已确认指上游接受，不代表已读。需要电脑和本地中转正常运行。此功能的真机投递和长期会话有效性尚未实测。

## FAQ

**微信里怎么看桥的命令？** 文件模式下，主人在已绑定的原私聊单独发 `/bridge help`，即可查看任务和测试命令，不唤醒 Agent。普通 `/help` 仍由 Agent 处理。 主人可在原私聊用 `/bridge timing` 查看最多 20 条近期已确认文件任务的中位和最慢用时，口径是接单到微信上游确认，不等于模型用时或手机已读。

**重启机器需要重新扫码吗？** 会话仍有效就不用。先运行 `npm start` 保持本机中转运行，再开一个终端运行 `npm run bridge`。MCP 模式由客户端启动适配器，不用再开同一绑定的收件桥。会话过期则运行 `npm run login`，由本人扫码。

**为什么启动桥时显示 PID 未知？** 旧锁可能还在初始化。先等一会儿，查清这个绑定的桥进程；只有确认该绑定没有桥在运行，才备份并移走无法读取的本地 `.bridge.lock`。 回收旧锁时若进程中断，可能留下 `.bridge.lock.reclaim`；同样要先确认该绑定的桥进程都已停止，再备份并移走这个标记。

只想查看内容和附件序号时，可加 `projection: "redacted"`：保留正文、附件序号和回执，不返回发件人 ID、上下文令牌、下载链接或媒体密钥。不会扫描或打码消息正文。

**MCP 可以不读上下文令牌就回复吗？** 在确认回执前用 `wechat_reply_retained_text`，提供当前 `binding`、保留条目 `id` 和正文（最多 2,048 UTF-8 字节）。只向已验证的主人原私聊提交一次。重复提交已确认的同一请求只返回原消息 ID；结果不明不重发，请在原聊天核对。

要检查回复而不发出新消息，可在收件回执仍保留时，用同一个 `binding`、`id` 调 `wechat_retained_reply_status`。它只区分此回执回复接口未提交、已确认和确认结果不明，不是微信历史回溯，也不会补发。 若返回 `inbox_reply_state_unavailable`，先保留该回执并到原私聊核对，不要直接重发。

**MCP 能取收到的附件吗？** 在确认回执前调用 `wechat_download_attachment`，提供当前保留快照的 `binding`、条目 `id`，和附件在消息条目里从零开始的 `index`。只支持已验证的主人原私聊里的图片、文件和视频。它把副本保存到所选绑定的媒体目录，只返回路径和大小，不返回媒体密钥、不确认或发送消息。

**MCP 能不能只查积压、不看消息？** `wechat_inbox_status` 只返回所选本地中转的待处理数量和容量，不轮询微信、不生成回执、不改队列。它不是微信未读数；较旧的中转不支持这个操作。

**怎么避免 MCP 过早清空收件箱？** 先调用 `wechat_read_retained_inbox` 无损查看，客户端保存并处理后，再用 `wechat_ack_inbox` 提交原快照绑定及已处理的回执 ID。可传 `limit`（1–200）只取最早一小批，`total_pending` 和 `has_more` 描述本次快照的整体与未列出项。同一绑定只留一个收件端。旧中转会提示不支持，不会改用读即删；原 `wechat_read_inbox` 的 `ack` 参数仍保留兼容。 默认保留式收件视图和确认会排除已知属于旧登录的记录。 证实当前登录后，只看数量的 `wechat_inbox_status` 也按同一范围计算。没有保存登录证明的老记录仍按兼容规则处理；请让桥和中转采用同一版本，以便桥独立隔离已知旧记录。旧版 `wechat_read_inbox` 只在 `ack` 是布尔值 `true` 时才尝试清空；建议按回执确认。

**怎么知道桥有没有收到微信？** 文件模式下，主人在原私聊发 `/bridge doctor`，会看到桥是否收到了这条检查，以及当前私聊待处理和需核对的任务数。它不唤醒、也不核验外部助手。

**MCP 健康检查会返回什么？** `wechat_health` 只返回登录状态、机器人标识尾号、已知轮询错误类别、主人标识和是否缓存回复上下文等排障字段，不返回凭证值或中转原始错误正文。遇到 `relay_unauthorized` 先查中转地址与鉴权；遇到 `relay_health_unavailable` 先检查中转是否运行及健康、身份接口是否可用。

**MCP 发送会返回什么？** 发送确认后只返回消息回执、可识别的桥追踪编号；媒体另有类型和上传字节数。未知中转错误不会返回原文。没指定媒体收件人时，先由中转确认有登录态及主人标识，再打开文件。未确认不等于没发出去。

**MCP 调用超时怎么办？** 每次请求中转最多等 20 秒，包括读取回包。读操作可能返回 `relay_timeout` 或 `relay_unreachable`；若提示 `wechat_delivery_unknown`，先检查原微信聊天再决定是否重发；`inbox_ack_unknown` 表示那批收件可能已被确认移除。

**可以让家人或同事使用吗？** 默认不转发陌生人的消息。用 `npm run whitelist` 查看待批 ID，执行 `npm run approve -- <对方ID>`，再重启通用桥。

**一台机器能接多个微信账号吗？** 可以，给不同账号指定不同的绑定和端口。例如：

```bash
node scripts/setup.mjs --binding work --port 8788
npm run bindings
```

同一个绑定只运行一个负责收件的进程。命名绑定只用自己的中转凭证文件或显式传入的 `RELAY_TOKEN`；只有 `default` 会兼容老项目根目录中的凭证。模型探针切换不需要重新扫码。

**能从命令行发图片、文件或短视频吗？** 可以。不传 `--to` 时，中转须先正常返回登录态及主人标识。目标聊天发过消息且当前登录已缓存该会话时，用下面的图片命令；把 `--image` 换成 `--file` 或 `--video` 即可发送对应媒体。不能发送语音条。每次中转请求最多等 20 秒（含回包正文）；结果不明时先核对原聊天，不直接重发。 重新登录或从不区分登录态的旧版升级后，请先在目标聊天发送一条新消息，再主动发出。

```bash
npm run send-media -- --image ./pic.png --text "刚导出的图" --push
```

选择多份附件，或同时发送附件和说明时，CLI 在同一个可核实的中转登录下逐条提交。`message_ids` 只列上游已确认的回执。如果有内容未确认，到原聊天核对，不要整批重发。

**假后端为什么会比 Muse 快？** 它只跑桥和一个固定测试回复，不执行模型。Muse 钩子在新文件到达后才唤醒助手，还要等生成。不能拿假后端的时间当模型性能指标。

## 运维与开发

| 命令 | 用途 |
| --- | --- |
| `npm run preflight` | 检查 Node 版本、核心文件和本地环境。 |
| `npm run bridge -- --check-config --show-settings` | 同时查看实际生效的合并、轮询和媒体参数，不显示地址、路径或凭证内容；不是响应测速。 |
| `npm run bridge -- --check-config --require-webhook-output` | 启用 Webhook 多文件回件前，确认当前绑定使用 Webhook，且已配置现有的产物目录。不启动桥、不上传、不发请求。 |
| `npm run bridge -- --check-config --require-webhook-signing` | 要求能确认签名密钥已配置，仅检查状态，不读取密钥、不发请求，也不能证明实际验签成功。可和产物目录检查一起用。 |
| `npm run bridge -- --check-config` | 预检查实际启动配置与凭证来源是否存在，不开凭证文件、不加运行锁、不联网；不证明凭证有效或微信已登录。 |
| `npm run health -- --binding work` | 查看指定绑定的中转、登录和待处理状态；中转没在限时内响应时显示 `relay_timeout`。 |
| `node scripts/setup.mjs --help` | 查看安装和运维命令，不启动安装向导。 |
| `npm run bindings -- --conflicts` | 核对保存的配置是否让多个绑定指向同一个本地回环端口；只列本地绑定名和端口，不探测服务，不拿远端同号端口当冲突。 |
| `npm run bindings -- --share` | 只分享绑定与可见配置、凭证、会话和警报文件数量，不读内容，不显示名称、网址或路径，也不核验登录是否仍有效。 |
| `npm run task-queue -- --binding <name>` | 只读查看指定绑定本地文件任务的数量、状态和最近编号；不读聊天正文、不改任务、不联微信。它展示账本记录，不重新核验送达。 |
| `npm run task-queue -- --require-no-active` | 仅检查所选绑定的本地文件任务账本：0 表示当时没看到活跃任务，2 表示有，1 表示缺失或无法读取。发送结果不明另计。它不代表可以安全重启、Agent 已停止或不会有新消息。加 `--wait 60` 可最多等 60 秒，再输出一次本地观测（可用 1–600 秒）。没有可读账本时立即退出。 |
| `npm run task-queue -- --state attention --limit 20` | 先筛选再限制条数；可用 `active`、`attention` 或 `unknown` 等具体状态。`matched` 是命中数，`total` 和 `counts` 仍统计整个所选账本。 |
| `npm run task-queue -- --watch --state active` | 在终端看本地任务变化。开始和结果变化时各输出一行 JSON；Ctrl+C 停止。不连网、不改任务。 |
| `npm run task-queue -- --receipt F-0123456789` | 按任务号看本地计时和脱敏的失败阶段／类别，不显示聊天、凭据或文件路径，不重查、不重发。 `local_receipt_pending` 表示曾在本地暂存上游回执但主记录还没确认，不要重发。 |
| `npm run task-queue -- --receipt F-0123456789 --reply-file-state` | 只检查对应回件文件的本地状态：存在、空、未找到或无法核验。不打开内容、不保证回件有效、不发送、不补发。 |
| `npm run task-queue -- --receipt F-0123456789 --brief zh` | 只打印一条简短的本地状态。可用 en 或省略语言得到英文，不会联网确认、写入或重发。加 `--watch` 可以持续查看，只在简短状态有变化时输出。 |
| `npm run task-queue -- --receipt F-0123456789 --share` | 打印一条本地任务的脱敏诊断：只含状态、阶段耗时和已知原因，不含任务号、绑定名、正文、原始响应或文件路径，不会上传或发送。 |
| `npm run worker-heartbeat -- --check --wait 5` | 最多等待指定秒数（1–90），查看是否收到文件助手的本地新心跳。不启动助手、不写心跳、不联系微信，也不检查模型。 |
| `npm run worker-heartbeat -- --check` | 已有文件绑定启动后，协作助手可运行 `npm run worker-heartbeat -- --binding work` 写入一次本地心跳；用 `npm run worker-heartbeat -- --binding work --check` 只读查看（默认 60 秒内为新鲜）。只能说明助手最近报告过，不能证明模型在线或正处理某个任务，两条命令都不联系微信。 主人也可在已验证的原私聊用 `/bridge doctor` 查看同一信号。 |
| `npm run task-queue -- --claims --ages` | 按领取状态显示任务自本地接单以来的最长已观察等待时间，以及无可用时间戳的任务数。不显示任务号或正文。 |
| `npm run task-queue -- --claims` | 汇总当前绑定未结束任务的已领取、未领取和无法核实数量，不显示任务号，领取不等于仍在执行。 |
| `npm run task-queue -- --receipt F-0123456789 --claim-state` | 核对当前绑定中该任务是否已被本地助手领取。领取不代表助手还在执行；不会清除、重启或重发任务。加 `--watch` 可持续查看此回执和本地领取标记，不修改它们。 |
| `npm run task-queue -- --receipt F-0123456789 --wait 60` | 最多等待 60 秒，直到现有任务的本地状态结束（可设 1–600 秒）。只输出一次最终 JSON：退出码 0 表示账本记录了上游确认，1 表示未确认或无法查询，2 表示等待超时。不重试、不联系微信。 |
| `npm run task-queue -- --timings` | 汇总本绑定留存且已确认的文件任务：各阶段样本量、中位数、最近秩 P95 和最慢值。可加 `--since 24h`（1 分钟至 30 天），按接单时间选择近期任务，缺失或异常时间另计。缺失计时不算零，不等于模型性能。 加 `--share` 可生成供手动分享的汇总，不含绑定名称、任务号或绝对时间。 |
| `npm run task-claim -- --next --preview` | 只预览下一个可领取的已核验文件任务，不占用任务、不展示正文；结果只代表当前快照。可加 `--wait 30` 等候已核验任务（1–60 秒），但不会领取。超时无任务仍返回 `no_task_available`，状态缺失或不可读则报错。 |
| `npm run task-claim -- --next` | 领取本绑定中接单时间最早、经核对且尚未领取的本地文件任务。返回任务文件名和回执，或 `no_task_available`；不启动任务，也不自动重领。 |
| `npm run task-claim -- --receipt F-0123456789` | 按微信里的任务号领取一条当前绑定下经核对的任务，输出对应的本地任务名；有歧义或已领取就不执行。 |
| `npm run task-claim -- --task <inbox-basename>` | 多个协作本机文件 Agent 可在开工前抢占同一任务，只有一个成功。领取不等于开始执行或已回传，异常退出后不自动接管。 |
| `npm run task-started -- --task <inbox-basename>` | 让文件 Agent 明确报告已开始；原私聊可查看进度，不等于已回传。也可以用 `--receipt F-…` 直接指定任务号。 |
| `npm run task-failed -- --task <inbox-basename>` | 文件 Agent 确实失败时报告状态，不发送回复内容，也不覆盖已有回件。回原私聊用 `/status` 查结果。也可以用 `--receipt F-…` 直接指定任务号。 |
| `npm run task-canceled -- --task <inbox-basename> --check` | 只查看已核验的取消请求与确认状态，不停止任务、不写确认文件、不展示取消凭证。 |
| `npm run task-canceled -- --task <inbox-basename> --cancel-id <control-id>` | 文件 Agent 确实停止相应任务后，按本次匹配取消号确认；这个命令不替助手终止进程。 |
| `npm run task-reply -- --receipt F-0123456789 --file ./report.pdf` | 直接用微信里显示的任务号，不必知道收件箱文件名。只匹配所选绑定的活动任务，并在本地排队，不代表送达。 |
| `npm run task-reply -- --task <inbox-basename> --file ./report.pdf` | 为所选绑定中的活动任务提交 Agent 回件，不覆盖已有回件。返回的是本地入队，不是微信送达。 |
| `npm run task-reply -- --task <inbox-basename> --file ./report.pdf --file ./data.csv` | 同一个任务可重复传 `--file`，一共最多四个媒体附件。新版桥等全部文件齐全后按顺序回原聊天；部分送达后结果不明，不会自动重发。请同时更新 CLI 和桥。 |
| `npm run task-reply -- --task <inbox-basename> --text-file ./reply.md` | 把至多 16 KiB 的 UTF-8 文件作为回复正文，无需复制多行内容到命令行。它替代 `--text`；长文请用 `--file` 作为附件。不打印正文、不直接投递。 |
| `npm run send-media -- --file ./report.pdf --dry-run` | 只查看附件类型、大小和发送方式，不读取内容、不接触中转。 |
| `npm run doctor -- --binding <name>` | 只读诊断绑定配置、回环中转与登录状态，按 `next_step` 找下一步；就绪只是可以开始测试 Agent，不代表已经回包。不会跟随重定向、访问外网或输出凭证。 |
| `npm run doctor -- --require-bridge` | 同时查本机桥锁，区别未启动、旧锁与待核实的回收状态；不启动、不改锁。PID 存在不代表已响应。MCP 由对应客户端检查。 |
| `npm run doctor -- --require-worker-heartbeat` | 还要求选定文件绑定的协作助手在 60 秒内报告过本地心跳。可与 `--require-bridge-poll`、`--share` 同用；不会启动助手，也不证明模型在线。 |
| `npm run doctor -- --require-bridge-poll` | 额外要求同一次本地桥启动在两分钟内确有成功轮询，区分近期成功、过旧、失败和无证据，不给出 PID 或原始错误。不是助手回复或投递确认。 |
| `npm run doctor -- --verify-relay-build` | 对照回环中转启动时的源码指纹和当前安装，即便版本号相同也能发现实际运行了不同副本。报告匹配、不同或证据缺失；不重启、不读凭证、不检查 Agent。 |
| `npm run doctor -- --share` | 在终端生成可供排障的脱敏报告：运行环境、本机检查和任务／死信统计，不输出消息、编号、路径或凭据，也不自动提交 Issue。发送前先自行核对。 |
| `npm run requeue -- --transfer` | 只读对账中断的重投，不重发、不显示原文；本地找不到记录也不等于已送达。 |
| `npm run requeue -- --dispatch` | 查看结果不明的派发编号。停止桥并人工核对这一笔后，用 `--review-dispatch <id>` 本地归档凭据、解除等待，不重发。 |
| `npm run requeue -- --shutdown-holds` | 停桥时正常队列无法写入，可查看另存的私有恢复批次统计；不回放旧任务。 |
| `npm run requeue -- --list` | 查看脱敏死信；无参数只读。指定消息 ID 或明确加 `--all` 只重投符合条件的失败；未确认或部分发出的回复请先查看原聊天。 |
| `npm run prune-media -- --days 7 --max-mb 500 --dry-run` | 按时间和容量预览本地解密媒体清理；去掉 `--dry-run` 才会删除。 |
| `npm run --silent mcp-config -- --binding <name> --absolute-node` | 图形 MCP 客户端从 PATH 找不到 Node 时，可填当前运行此命令的 Node 绝对路径。只适用于同一台电脑，不包含中转凭证。 |
| `npm run --silent mcp-config -- --binding <name>` | 为已经配置好的 MCP 绑定重新导出客户端 JSON。不登录、不启动服务、不读中转凭据。在客户端所在电脑运行，同一绑定只保留一个收件进程。 |
| `npm run mcp` | 启动 stdio MCP 适配器。 |
| `npm test` | 运行离线自动化测试，无需微信登录或 API 密钥。 |

首次接入真实账号前，按[真机清单](docs/real-device-checklist.md)逐项检查。更多接入细节见 [AGENTS.md](AGENTS.md)、[Muse 唤醒及探针](docs/muse-wake.md)和[改动记录](CHANGELOG.md)。

## v2.1 新变化

- **一次性提醒不绑定 AI 厂商。** 可信助手登记时先写好实际提醒文案，用原任务回件确认登记；同机进程到点只向已验证的主人私聊发保存好的文案，不再唤醒模型。
- **接单不刷屏。** 文件任务不自动发送接单文字，保留正在输入、本地任务号、主动查询和最终回复。
- **回传和安装更易核验。** 附件独立确认，投递未知不自动重发；支持只读诊断和可输出逐项结果的离线场景清单。
- **验证情况：** v2.1 的 530 项离线测试和预检已通过；新改动未做微信真机或真实模型测试。

文件模式收到新任务时会在本地分配任务号，不主动发送接单文字。主人在原私聊发 `/tasks` 可看最近五个任务号及账本状态；`/tasks active` 只看待处理并显示每条接单至今的用时，`/tasks attention` 只看失败、过期或结果不明，`/tasks done` 只看微信上游已确认回传的任务，`/tasks 2` 或 `/tasks attention 2` 可翻页查更早的任务（新任务可能改变页次）；`/status F-任务号` 查详情：未完成会显示接单至今的用时，已完成则固定到微信上游确认；这不是纯模型用时，也不表示手机已读。已知失败会提示先查哪里，不回显原始报错；结果不明确时仍先核对，不建议直接重发。即使微信没有新消息，桥也会继续在后台等完整回件。附件只发回原私聊；提交后如果没有收到微信上游确认，桥会保留产物，不自动补发。

**真机验证：** 一次新任务在微信里自动回传了一份 20 字节的文本附件。这次未核对文件内容、`/status` 或慢任务。下方三条路线的测速与这次文件验收独立。

<a href="docs/assets/real-wechat-demo.png"><img src="docs/assets/real-wechat-demo.png" alt="微信实拍：Muse 回复问候，另一个请求自动回传了一份 20 字节的文本文件" width="650"></a>

**升级或回滚？** 按[升级与回滚](docs/upgrade.md#简体中文)保留绑定、登录和任务状态。会话仍有效就不用重新扫码。

## 反馈与贡献

先读[贡献说明](CONTRIBUTING.md)。普通问题请[提交脱敏反馈](https://github.com/zhong23e/wechat-agent-bridge/issues/new/choose)，安全漏洞请[私密报告](SECURITY.md)。

## 参考与致谢

协议行为与工程思路参考腾讯 iLink / ClawBot（`@tencent-weixin/openclaw-weixin`）、[wechat-ilink-muse-bridge](https://github.com/gfydfhcf/wechat-ilink-muse-bridge) 和 [wx-bot](https://github.com/lawrencewzen/wx-bot)。

## 许可证

[MIT](LICENSE)。
