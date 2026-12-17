# wechat-agent-bridge

**简体中文** · [English](README.md)

[![Node.js >=18](https://img.shields.io/badge/Node.js-%3E%3D18-339933?logo=nodedotjs&logoColor=white)](package.json)
[![npm 运行时依赖：0](https://img.shields.io/badge/npm_dependencies-0-475569)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue)](LICENSE)

**用手机微信给你的 AI 助手发消息，直接在同一个聊天窗口收回复。** 微信扫码只负责绑定机器人，文件、Webhook、Muse 或 MCP 负责接收和处理消息。

[快速开始](#快速开始) · [架构](#架构) · [三条实测路线](#三条实测路线) · [FAQ](#faq) · [改动记录](CHANGELOG.md)

<a href="docs/assets/agent-bridge-overview.png"><img src="docs/assets/agent-bridge-overview.png" alt="架构示意：微信与现有 AI Agent 通过开源桥双向通信" width="760"></a>

## 特性

| 能力 | 实现 |
| --- | --- |
| **扫码登录，无需公网端口** | 走微信 iLink（ClawBot）通道；本机中转只监听 `127.0.0.1`，通过出站 HTTPS 收发。 |
| **接入自己的助手** | 文件收发、带可选 HMAC 签名的 Webhook、Muse 兼容模式或 stdio MCP。 |
| **双向媒体与聊天体验** | 文本、图片、文件与短视频；支持正在输入、引用还原、长回复分段。语音仅支持入站，保留上游可用的转写。 |
| **连发合并与发送确认** | 滑动合并窗口、派发前短轮询、发送前复查；收到非空 `message_id` 才记成功，支持查看死信与手动重投。 |
| **默认仅主人，多账号隔离** | 非白名单消息不会交给助手处理；不同绑定隔离会话、白名单和本地数据。 |
| **轻量运行** | Node.js ≥18，支持 Windows、macOS、Linux，无第三方 npm 运行时依赖。 |

## v2.0 新变化

文件模式收到新任务时会返回任务号，主人可发送 `/status` 查询。即使微信没有新消息，桥也会继续在后台等完整回件。附件只发回原私聊；提交后如果没有收到微信上游确认，桥会保留产物，不自动补发。

**真机验证：** 一次新任务在微信里自动回传了一份 20 字节的文本附件。这次未核对文件内容、`/status` 或慢任务。下方三条路线的测速与这次文件验收独立。

<a href="docs/assets/real-wechat-demo.png"><img src="docs/assets/real-wechat-demo.png" alt="微信实拍：Muse 回复问候，另一个请求自动回传了一份 20 字节的文本文件" width="650"></a>

**升级或回滚？** 按[升级与回滚](docs/upgrade.md#简体中文)保留绑定、登录和任务状态。会话仍有效就不用重新扫码。

## 快速开始

> **ChatGPT Dot 云电脑（2026 年 12 月 17 日实测）：目前无法正常使用微信收发。** 项目可以安装，本机中转也能启动，但云电脑的网络拦截了微信 iLink 登录接口（`ilinkai.weixin.qq.com`，HTTP 403），安装向导无法取得登录二维码，因此无法在该环境完成微信登录或收发消息。

**让 Agent 帮你安装？复制这句话：**

> 请从 https://github.com/zhong23e/wechat-agent-bridge 获取稳定版，按 AGENTS.md 和快速开始预检、运行向导并接好我现有的 Agent；二维码准备好后等我亲自用微信扫码、确认并给机器人发测试消息；如果没回包，请检查中转、登录和后端，告诉我具体卡在哪一步。

**准备：** 安装 [Node.js 24 LTS](https://nodejs.org/)，用 `node -v` 检查。CLI 最低接受 Node.js 18，但新装请用仍受维护的 LTS。不需要安装第三方 npm 运行时依赖。

**1. 获取稳定版源码。** 从 [v2.0 发布页](https://github.com/zhong23e/wechat-agent-bridge/releases/tag/v2.0)下载[源码 ZIP](https://github.com/zhong23e/wechat-agent-bridge/archive/refs/tags/v2.0.zip)并解压，在终端进入有 `package.json` 的文件夹。装了 Git 也可以：

```bash
git clone --depth 1 --branch v2.0 https://github.com/zhong23e/wechat-agent-bridge.git
cd wechat-agent-bridge
```

**2. 在项目根目录预检并启动向导。** Windows、macOS、Linux 命令相同：

```bash
npm run preflight
npm run setup
```

预检应显示 `"ok": true`。如果 PowerShell 拦截 npm 脚本，改用 `npm.cmd run preflight` 和 `npm.cmd run setup`。如果让 AI 辅助安装，先让它读 [AGENTS.md](AGENTS.md)。扫码确认由你本人完成。

**3. 绑定自己的微信。** 手机扫码并确认，按向导提示给机器人发一句「你好」。白名单提示时直接回车即可保持仅主人模式。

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

先落盘收件箱和去重状态，再推进上游游标。有消息等合并时进行短轮询，到期优先派发；闲置时仍用长轮询。媒体走加密上传／下载，文件名和体积在落盘前校验。详见[架构说明](docs/architecture.md)和 [iLink 协议](docs/ilink-protocol.md)。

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

桥内两条探针的日志用 `queued_at_ms`、`model_started_at_ms`、`sent_to_wechat_at_ms` 区分入队、开始执行和上游确认。发送确认不代表对方已经看到；超时或未确认时不把该样本算入成功时延。

### 复现单次切换

在已配好 [Muse 文件钩子](docs/muse-wake.md)的绑定中，由主人单独发命令并等确认，再发一条无私人信息的短文字。

| 命令 | 下一条消息 | 之后 |
| --- | --- | --- |
| `/ai test` | 只回一条 `【假后端测试】`；无需密钥，不调模型。 | 恢复默认 Muse；可以用 `模拟超时` 验证迟到回包被丢弃。 |
| `/ai deepseek-test` | 可选付费 API 试验。仅在主人批准并通过私密环境变量注入 `DEEPSEEK_API_KEY` 后使用。只发短文本，不带附件、引用、历史或微信 ID。 | 恢复默认 Muse；失败不重试、不补发。同一部署目录最多 10 次 API 尝试，重启不重置。 |

## 安全与数据边界

- **登录态与密钥留在部署环境。** 不把会话、`DEEPSEEK_API_KEY`、中转或 Webhook 密钥放进源码、普通配置、命令行历史、日志或部署包。
- **收到上游确认才记成功。** 上游只返回 `ret: 0`、没有有效 `message_id` 时，不把它算作发送成功。只有先落盘，才推进上游游标。
- **中转不暴露公网。** 微信 API 和 CDN 的上游地址按微信 HTTPS 白名单校验；另配置的 Webhook 或 DeepSeek 是单独的出站访问。
- **过期不自动扫码。** 微信会话过期（`-14`）时告警一次，由主人决定何时重新登录；出站语音在各入口拦截。

## FAQ

**重启机器需要重新扫码吗？** 会话仍有效就不用。先运行 `npm start` 保持本机中转运行，再开一个终端运行 `npm run bridge`。MCP 模式由客户端启动适配器，不用再开同一绑定的收件桥。会话过期则运行 `npm run login`，由本人扫码。

**可以让家人或同事使用吗？** 默认不转发陌生人的消息。用 `npm run whitelist` 查看待批 ID，执行 `npm run approve -- <对方ID>`，再重启通用桥。

**一台机器能接多个微信账号吗？** 可以，给不同账号指定不同的绑定和端口。例如：

```bash
node scripts/setup.mjs --binding work --port 8788
npm run bindings
```

同一个绑定只运行一个负责收件的进程，模型探针切换不需要重新扫码。

**能从命令行发图片、文件或短视频吗？** 可以。已缓存会话上下文时，用下面的图片命令；把 `--image` 换成 `--file` 或 `--video` 即可发送对应媒体。不能发送语音条。

```bash
npm run send-media -- --image ./pic.png --text "刚导出的图" --push
```

**假后端为什么会比 Muse 快？** 它只跑桥和一个固定测试回复，不执行模型。Muse 钩子在新文件到达后才唤醒助手，还要等生成。不能拿假后端的时间当模型性能指标。

## 运维与开发

| 命令 | 用途 |
| --- | --- |
| `npm run preflight` | 检查 Node 版本、核心文件和本地环境。 |
| `npm run health -- --binding work` | 查看指定绑定的中转、登录和待处理状态。 |
| `npm run requeue -- --list` | 查看死信；把 `--list` 换成消息 ID 可交给桥重投。 |
| `npm run prune-media -- --days 7 --max-mb 500` | 按时间和容量清理本地解密媒体。 |
| `npm run mcp` | 启动 stdio MCP 适配器。 |
| `npm test` | 运行离线自动化测试，无需微信登录或 API 密钥。 |

首次接入真实账号前，按[真机清单](docs/real-device-checklist.md)逐项检查。更多接入细节见 [AGENTS.md](AGENTS.md)、[Muse 唤醒及探针](docs/muse-wake.md)和[改动记录](CHANGELOG.md)。

## 反馈与贡献

先读[贡献说明](CONTRIBUTING.md)。普通问题请[提交脱敏反馈](https://github.com/zhong23e/wechat-agent-bridge/issues/new/choose)，安全漏洞请[私密报告](SECURITY.md)。

## 参考与致谢

协议行为与工程思路参考腾讯 iLink / ClawBot（`@tencent-weixin/openclaw-weixin`）、[wechat-ilink-muse-bridge](https://github.com/gfydfhcf/wechat-ilink-muse-bridge) 和 [wx-bot](https://github.com/lawrencewzen/wx-bot)。

## 许可证

[MIT](LICENSE)。
