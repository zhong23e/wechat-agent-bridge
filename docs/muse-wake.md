# 常驻唤醒：有消息才叫醒 AI（Muse 实测配方）

定时任务每隔几分钟查一次收件箱，又慢又烧额度。正确姿势是
**常驻看门狗 + 事件唤醒**：一个小脚本一直挂着，每 1 秒瞄一眼
收件箱，没消息完全安静，有消息立刻把 AI 叫醒回复。

## 1. 通用看门狗（任意 Agent）

```bash
node scripts/watch-inbox.mjs            # 常驻，每 1 秒查一次
node scripts/watch-inbox.mjs --once     # 查到第一条就退出（钩子式运行器用）
node scripts/watch-inbox.mjs --exec "your-wake-command"
```

- 有新消息时输出一行 JSON：`{"event":"wechat_message","file":"...","text":"..."}`，
  或执行 `--exec` 命令（环境变量 `WECHAT_INBOX_FILE` / `WECHAT_MESSAGE_TEXT`）。
- 按文件名去重（记录在 `file-bridge/.watch-inbox.seen`），重启不重复叫醒。
- AI 被叫醒后读 `bindings/<binding>/file-bridge/inbox/<file>`，
  把回复写到 `outbox/<同名>.reply.json`（`{"text":"..."}`），桥自动发回微信。

## 2. Muse 钩子配方（2026-12-17 真机实测）

Muse 的钩子最短 5 秒一轮，但钩子脚本内部可以自己循环：
脚本内每 1 秒查一次收件箱、连续查约 4 分钟再交班，效果就是
常驻 1 秒检测、没消息不唤醒、不烧额度。

钩子脚本要点（完整版见仓库外 Muse 钩子 `wechat-bridge-inbox`）：

```bash
#!/usr/bin/env bash
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"
INBOX="$HOME/<bridge>/bindings/default/file-bridge/inbox"
STATE="$HOME/hooks/state/wechat-bridge-inbox.seen"
for i in $(seq 1 240); do
  for f in "$INBOX"/*.json; do
    [ -e "$f" ] || continue
    base="$(basename "$f")"
    grep -qx "$base" "$STATE" 2>/dev/null && continue
    echo "$base" >> "$STATE"
    wake "wechat message arrived" "{\"file\":\"$base\"}"
    exit 0
  done
  sleep 1
done
silent "no wechat inbox message" '{}'
```

## 3. 固定房间：让同一个 AI 一直回

钩子默认唤醒的是临时 Agent，每次不记事。给微信单独开一个
Muse 专属聊天（side chat），把钩子的投递目标指向它，之后每次
都是同一个 AI 接着上次聊，记得住微信里的上下文，也能读长期记忆。
速度不受影响：检测 1 秒内，剩下是 AI 叫醒和思考的时间（实测约十几秒）。

## 4. 红线

- 回复里绝不带 `context_token`、`user_id` 等标识。
- 不发语音（通道会静默丢弃，桥已硬拦截）。
- 登录过期只报信，不自动出码。

## 5. 真机踩坑（2026-12-17）

- 连发合并窗口必须是滑动的：每来一条重新计时，安静满窗口才发批。
  固定窗口会把「图片 + 紧跟一句这个是什么」切成两条各回一次。
- 同批消息不管打字间隔都合并；AI 思考期间补发的靠发送前复查合并重跑。
- 唤醒去重不能只记「见过」：唤醒被作废时消息会被吞。文件在收件箱
  放超过 90 秒没处理，必须重新唤醒。
- 冷启动唤醒实测回复 20-40 秒，瓶颈在叫醒 Agent，不在桥。

## 6. 一次性切换测试（file → 假后端 → Muse）

适用于 Muse 使用 `ADAPTER=file` 的绑定。启动参数、默认后端和登录态都不变；
非主人即使在白名单上，发送 `/ai test` 也会被静默忽略。

1. 用主人微信单独发 `/ai test`，等桥确认「已开启一次假后端测试」。
2. 发一条短文字（例如「切换探针 47821」）。应只收到一条 `【假后端测试】`
   回包；假后端不读历史、不写 Muse 收件箱、不调用任何模型。
3. 再发一条普通文字，应由 Muse 照常回复。可不带提示地问它刚才的测试编号，
   确认 Muse 没有收到假后端那一轮的输入。
4. 再单独发 `/ai test`，确认后发送 `模拟超时`。这个约 1.2 秒才返回的假结果
   会在 0.5 秒截止后作废，微信不会收到迟到回复；稍等两秒后再发普通文字，
   仍应由 Muse 回复。不要靠重启验证切回；待测标记本来就不跨重启。

桥的输出会有一条 `ai_test_latency` JSON，记录 `queued_at_ms`（消息进入桥队列）、
`model_started_at_ms`（开始执行选中后端；本轮是模拟）、
`sent_to_wechat_at_ms`（上游回非空 `message_id` 后记录，不代表已读）。
三列是 Unix 毫秒；超时或未确认发送时第三列为空，不能当作成功样本。
以后真测 API 时，可用同一口径比较 `sent_to_wechat_at_ms - queued_at_ms` 的 p50/p95；
超时率和发送未确认率另报。计时日志不含消息正文、账号或凭据。

控制命令和假后端消息不会并入连发或发送前复查，也不会写进 Muse 的引用索引。
桥在 `.run/ai-test-attempted.json` 记录最近的尝试来去重；这不是已发送账本。
发送无确认时只记录结果，不自动重发，也不会把试验消息转给 Muse。

## 7. 合并窗口与 20 秒额外等待

收到消息后，桥只用短轮询收集合并窗口内的追发；追发会重新计时。
已达到合并期限时，先派发缓冲消息，不再等一次空闲长轮询。
短轮询按剩余时间选取 200–1000 毫秒（中转最短 200 毫秒）。
队列为空仍使用长轮询，发送前仍会单独短查有没有补充消息。

真机复测用相同文字和间隔取多组样本。每个假后端样本前先单独发
`/ai test` 并等确认，再测探针，不把确认计入探针时间。比较
`model_started_at_ms - queued_at_ms`（桥内等待）和
`sent_to_wechat_at_ms - model_started_at_ms`（本轮后端到发送确认）。
未确认或超时单独计数；测 Muse 的完整耗时用微信端发出和收到的时间。


## 8. 可选的 DeepSeek 一次性实测

仅在 `ADAPTER=file` 的 Muse 绑定可用，默认仍由 Muse 回复。原 `/ai test`
还是免费的假后端，不用密钥，也不会触发 DeepSeek。要实测 API，须先得到主人同意；
请主人在部署环境把 `DEEPSEEK_API_KEY` 作为机密环境变量注入桥进程，
不要放入工程、`bridge.env`、启动参数、命令行历史、私聊或部署包。

1. 用主人微信单独发 `/ai deepseek-test`，等收到会计费的确认，再发一条合成短句，
   如「只回复 pong」。这个开关只影响一条消息，确认未送达就不开启。
2. 只会向 `https://api.deepseek.com/chat/completions` 请求一次 `deepseek-flash`，
   关闭思考，不使用工具，最多 64 个输出 tokens。请求只带下一条短文本
   （至多 256 UTF-8 字节），不带微信标识、附件、引用或上下文历史。
   有附件、引用或超长则拒绝，不消耗次数。只使用无私人信息的测试句。
3. 成功收到一条 `【DeepSeek 测试】` 回复；再发一条普通消息，应该回到 Muse。
   失败、超时（10 秒）、未确认发送也直接结束，不重试、不补发、不把这条试验消息
   交给 Muse。客户端取消不保证服务端没有计费。

同一部署目录下所有绑定共用 **最多 10 次 API 请求尝试**。每次发请求前原子预占
一个 `.run/deepseek-pilot/` 槽位；额度不足、限流、超时或进程意外退出均不会退回槽位。
重启不会重置。不要删除该目录或用另一个工作目录绕过本轮上限。

`ai_test_latency` 日志用 `backend: deepseek` 区分真测；DeepSeek 报告用量时，
还记录 `input_tokens` 和 `output_tokens`。用同样的短句和间隔各测几条，与 Muse 比
微信端总耗时中位数、最慢样本及超时数；不要把开关确认或未完成的样本算成成功时延。
上线前 `node --test` 不向外网发送请求，覆盖额度上限、单次开关、请求内容和超时。
