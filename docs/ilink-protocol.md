# iLink 协议要点（实测）

## 消息与媒体

- 消息类型：1=文字，2=图片，3=语音，4=文件，5=视频。
  `getuploadurl` 的 `media_type` 是另一套枚举：图片=1，视频=2，文件=3。
- 收到的更新在 `msgs` 字段里，不是 `updates` / `update_list`（写错会丢消息）。
- 发图片：getuploadurl → 本地 AES-128-ECB + PKCS7 加密
  （随机 16 字节 key；`cipher_size = (floor(raw/16)+1)*16`）→
  密文 POST 到 CDN，成功标志是 HTTP 200 + 响应头 `x-encrypted-param`；
  然后 sendmessage，`image_item.media.aes_key` 填 base64 编码后的
  hex 字符串 ASCII（getuploadurl 回的 `aeskey` 本身就是 hex 字符串）。
- 限制：图片 ≤20 MiB，视频 ≤50 MiB，文件 ≤100 MiB，每条消息 ≤4 个附件。
- 收图：AES-128-ECB 解密；key 解析：base64 解码后 16 字节是原始 key，
  32 字节是 hex ASCII、再解 hex。
- 语音不要发：iLink 接受调用但手机上永远不显示，会被静默丢掉。

## 调用头

`Authorization: Bearer <token>` **加** `AuthorizationType: ilink_bot_token`，
加 `iLink-App-Id: bot`、`iLink-App-ClientVersion: 132106`，
以及随机的 `X-WECHAT-UIN`（4 个随机字节的 base64）。

## 登录

- 查二维码状态必须用完整二维码值，只传前缀会查出假的 expired。
- "Confirmed" 状态是瞬时的，必须持续轮询去抓，事后一次性检查会错过。
- 跨机房重定向：扫码后 `get_qrcode_status` 可能返回 `status: "scaned_but_redirect"` 与 `redirect_host`，后续轮询需切换至 `https://<redirect_host>`（仅允许 `*.weixin.qq.com` 防 SSRF）。
- 二维码有效期 300 秒；同时发 PNG（文件名每次唯一，复用会显示缓存旧码）
  和 liteapp 链接；先启动持续轮询再发码。
- 会话过期时服务器返回错误码 -14（可能出现在 `ret` 或 `errcode`），没有刷新接口；
  二维码刷新（最多 3 次）只管登录那几分钟，不管会话寿命。
- 登录过期不要自动出码：只报信，等主人要码再出。
- 长轮询 `getupdates` 响应可能包含 `longpolling_timeout_ms` 动态超时建议，且空响应返回空 `get_updates_buf` 时绝不能覆盖已有游标；非 0 `errcode`（如 `-2` 限流）须按上游错误处理。
- 入站引用消息 `item_list[].ref_msg` 可能携带 `title` 与嵌套 `message_item`；通道侧仅支持入站引用解析，出站构造 `ref_msg` 手机端不渲染引用卡片。

## 发送成功判定

官方协议里 sendMessage 正常回包示例是 `{"ret":0,"errmsg":""}`（不含 message_id），
但实测服务端限流丢弃时同样只回 `ret:0` 且对方收不到；
成功时回包带 `message_id`。**以 message_id 为准**，详见 architecture.md。
