# 架构：双后端中转与故障转移

## 为什么双后端

Muse 的虚拟机会不定期重启并杀掉后台进程，家目录保留、进程状态不保留。
单机中转一死，微信消息就断。解法是同一套接口跑两个后端：

- **local**：本机中转，只监听 `127.0.0.1:8787`，会话存本机文件，
  无 KV 额度限制，轮询可拉到最快（夜间不休眠）。
- **cloudflare**：Worker + KV，夜间轮询休眠 60 秒保 KV 写入额度
  （免费版 KV 写入 1000 次/天）。

开关文件 `.relay-backend` 内容为 `local` 或 `cloudflare`，
所有本机脚本通过 `relay-config.mjs` 解析后端地址，切换不用改代码。

## 切换（switch_relay.sh）

顺序：拿文件锁 → 预检目标后端 `/health`（切到 cloudflare 时目标必须
`logged_in=true`，否则拒绝并回滚）→ 原子写 `.relay-backend` →
停旧轮询（按 `/proc` 精确 argv 匹配，禁止模糊 pkill）→
按目标启停本机中转 → 重启轮询 → 验证恰好一个轮询进程、
其 WORKER_URL 与目标一致、`/health` 正常；任一不满足回滚。

## 自动故障转移

- 当前 local 且本机 `/health` 连不上或 `logged_in=false`：
  先尝试拉起本机中转，等 5 秒再查；恢复就留在 local；
  还是不行才查 Cloudflare，**三条同时满足才切**：
  `bot_tail` 非空、`poll_error` 为空、`logged_in=true`。
  只看 `logged_in` 不可信（出现过显示在线但会话已过期）。
- 当前 cloudflare 且本机恢复 `logged_in=true`：切回 local。
- 会话在两个后端之间会分叉：在一个后端重新扫码后，
  另一个还是旧会话，要么再扫一次，要么把会话文件原样复制过去。

## 轮询与保活

- 顺序长轮询：每次 `/poll` 最长 60 秒，有消息立刻返回，
  成功马上下一轮，出错 2 秒重试；未登录时 60 秒退避。
- 认领到的消息追加写入 `.inbox-seen.jsonl`（含 context_token 与 replied 标记），
  后台进程 stdout 不实时推送，只靠日志会漏回。
- 每 1 分钟保活检查：读收件箱 → 回未回消息 → `ensure_processes.sh`
  确认轮询单例（与切换共用同一把锁）→ 查登录状态（过期只报信，
  **不自动出码**，等主人要码再出）→ 故障转移检查。
- 防重复：调 `/send` 前重读 `.inbox-seen.jsonl`，replied 仍为 false 才发；
  标记时也重读再写，不拿旧内容覆盖。

## 发送诊断铁律

`/send` 回包里有 `message_id` = 发出去了；
只有 `ret:0`、没有 `message_id` = 没发出去（即使 HTTP 200）。
服务端限流时会静默丢弃消息但回成功，这是实测对照出来的分水岭。
中转层据此把无 `message_id` 的发送直接回 `502 send_not_confirmed`，
上层按失败重试，绝不标记已回复。

## 安全边界

- 出站只连 `*.weixin.qq.com`；本地接口只绑 127.0.0.1 且带 Bearer token。
- `bot_token` 只存 KV / 本机会话文件，永不返回给调用方、不写日志；
  对外只暴露机器人尾号。
- RELAY_TOKEN 只存本机文件（0600），不进命令行、不进日志、不进 Git。
- 二维码、聊天内容不要发到任何公开地方。
