# Natural-language reminders / 自然语言提醒

## For the person using WeChat

Say “Remind me to submit the report tomorrow at 8 p.m. Beijing time”, “What reminders do I have?”, or “Cancel the report reminder.” You do not need a command or reminder ID. If the time or the reminder you mean is unclear, the assistant should ask one short question.

## One-time setup for any compatible Agent

When setting a reminder, write the complete, natural message the person should receive, not a task label. The CLI saves the final text and returns it as `delivery_text`. The runner sends it at the scheduled time without waking a model. Add `--verbatim` after `--owner-requested` only when the owner explicitly requests exact wording.

Use the same local project folder and binding as the running relay and bridge (or MCP inbox consumer). The installer keeps the separate reminder runner running with `npm run reminder -- run`. Give your existing Agent access to the **local reminder CLI** through its normal trusted tool or subprocess integration. For example, a File Agent running on this computer can invoke it directly. A Muse, MCP, or Webhook integration can use the same workflow only if its Agent has an authorized way to invoke that exact local tool and can verify the request came from the owner’s original private chat. The bridge does not interpret natural language or grant shell access; a text-only or remote Agent with no local tool integration cannot register reminders. Do not publish the relay or invent another send route.

- **Add:** Resolve the owner's explicit request into an absolute ISO date/time with offset, using their known time zone; ask if missing or ambiguous. Call `npm run reminder -- add "2030-01-01T20:00:00+08:00" "Submit the report" --owner-requested` with the actual time and text. Pass text as one argument, never as executable shell fragments. Only acknowledge success if exit status is zero and the returned status is `pending`. Say the time and text, not the ID. This is a local reservation, not proof of eventual delivery. If the runner is not known to be running, say so rather than promising delivery.
**Reply immediately through the normal Agent reply path.** Registration itself sends nothing to WeChat. On a zero exit with `pending` and `next_action: reply_once_to_original_request`, send exactly one ordinary reply to the request (for example, “Okay, I’ll remind you to drink water in one minute.”). In File mode, use `npm run task-reply -- --receipt <original-file-task-id> --text "<confirmation>"` in the same binding (or the existing File/Muse reply mechanism). Do not call push for this confirmation, and do not reuse the scheduled `delivery_text` as the confirmation. If registration fails, use that same normal reply path to say it was not set and what the user can clarify.

- **View:** Call `npm run reminder -- list --details` locally. It returns the verified owner's original private-chat entries (including text) and does not send anything. Use it only in that verified owner's private chat. Never paste internal IDs, credential information, or raw output into chat. If the current chat cannot be verified, explain that you cannot check the list right now; do not use the unscoped maintenance listing as a fallback.
- **Cancel:** Match the user's description against pending entries. If several match, ask which time or wording they mean. Cancel only the selected entry with `npm run reminder -- cancel ID --owner-requested`. Confirm only after status `canceled`. If already claimed, report the actual state instead of saying it was canceled.
- **Delivery:** `confirmed` means the upstream acknowledged it, not that it was read. `unknown` means the result could not be confirmed; never send it again automatically. `failed` and `expired` mean it did not get an affirmative send confirmation; explain calmly when the user asks. Do not send keepalive messages, renewal prompts, or claim an official daily quota. Normal owner chats may update observed context, but do not guarantee the next reminder will work.

Verified with a real local CLI and simulated relay, not a real model or WeChat reminder.

## 微信里怎么用

直接说「明晚八点（北京时间）提醒我交报告」「我有哪些提醒」或「取消交报告那个提醒」。不用输命令或记编号。时间或对应的提醒不清楚时，助手只问一句。

## 安装一次，之后由助手使用工具

设置时先写好到点要发的完整一句话，例如「到喝水时间啦，记得喝杯水。」不要只填「喝水」。CLI 会保存最终投递文字并以 `delivery_text` 返回，到点直接发送，不叫醒模型。主人明确要求逐字发送时，在 `--owner-requested` 后加 `--verbatim`。

安装者在本地中转同一项目、同一绑定启动 `npm run reminder -- run`，保持它和原有桥或 MCP 收件客户端运行。给已有 Agent 配置受信任的本地 reminder CLI：同机运行并有本地工具权限的 File Agent 可以直接调用；Muse、MCP 或 Webhook 接入只有在 **能获准调用同一个本地工具且能验证主人的原私聊** 时才能照做。桥不替模型理解自然语言，不会自行给远端模型开放本机权限。只有文本回复能力的助手不能登记，也不要让它假装登记。不要把中转暴露到公网或另找发送渠道。

- **设置：** 用户明确提出后，把时间换成带时区偏移的绝对日期。已有可信时区就用它，遇到歧义只问一句。用 `npm run reminder -- add "2030-01-01T20:00:00+08:00" "交报告" --owner-requested`（换成用户实际时间与内容，正文只作一个参数，不能拼成可执行命令）。退出码为 0 且状态为 `pending` 才确认登记，告诉用户时间和内容即可，不发编号。登记不等于到时一定发得出；若不知道提醒进程是否在运行，不承诺送达。
**用原任务的正常回件通道立即回复一句。** 登记命令本身不会发微信。退出码为 0 且返回 `pending` 与 `next_action: reply_once_to_original_request` 后，普通回一句「好，一分钟后提醒你喝水。」File 模式可在同一绑定用 `npm run task-reply -- --receipt <原文件任务号> --text "<确认文案>"`，或沿用已有 File/Muse 回件方式；不要另外走推送，不把将来到点的 `delivery_text` 当这次确认，不给用户发任务号。设置失败也用同一正常回件通道说清没设好、还缺什么。

- **查看：** 后台运行 `npm run reminder -- list --details`，只用它读取已验证主人原私聊的真实状态。不能验证就说暂时查不了，不改用无范围筛选的运维列表；不要把原始输出、凭证或内部编号发给用户。
- **取消：** 从仍待发送的记录里匹配用户描述；有多条同名就问是几点的哪条。后台运行 `npm run reminder -- cancel ID --owner-requested`，只有实际返回 `canceled` 才确认取消。已领取不能假装撤销。
- **投递异常：** `confirmed` 只代表上游确认，不代表已读；`unknown` 表示缺少确认，不自动重发。`failed` 或 `expired` 表示没有投递成功的确认；等用户问起再用白话说明。不主动发保活或续期提示，不宣称每天官方能发多少条。主人正常来信可更新会话观察，但不保证未来仍可主动发出。

目前仅验证本地 CLI 与模拟中转交接，未实测真实模型或微信提醒。
