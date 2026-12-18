# Upgrade and rollback / 升级与回滚

## English

1. **Plan and back up.** Note the current version, binding, working directory, port, and how the two processes start. Stop accepting new work, finish or reconcile open file tasks, then stop the bridge and relay for that binding. Keep a private copy of the old release and the stopped runtime state.
2. **Stage the next release.** Download it from [Releases](https://github.com/zhong23e/wechat-agent-bridge/releases), unpack it separately, and run `npm run preflight`. Update the relay and bridge together. Keep the existing binding name, startup configuration, and runtime paths. Do not copy empty setup data over working state or rerun QR setup while the session is valid.
3. **Restore service and verify.** Start the relay and one bridge (or one MCP consumer) using your existing launch method. Check `npm run health -- --binding <name>`; then, from your own WeChat, send a new text probe. If using file delivery, also verify one new fast task and one slow task, each with a single attachment, correct content, and `/status`. Pre-upgrade pending tasks are not a valid v2.1 smoke test.
4. **Roll back safely.** Stop both new processes before restoring the previous code and start method. Keep the current runtime state if the old version can read it. Do not restore an older state over newer delivery records or automatically replay uncertain sends. If state compatibility is unknown, keep both copies private, disable sends, and reconcile the original chat and pending tasks before restarting. A backup is not a way to revive an expired WeChat session.

**What must stay private:** `bindings/<name>/` contains session state, config/tokens, inbox/outbox, media, and delivery journals. The legacy default layout instead keeps these at the project root (including `local-state/`, `.relay-token`, `.bridge.env`, `file-bridge/`, and `.run/`). Preserve any separately configured runtime path. These files, and their backups, are not release assets.

## 简体中文

1. **留退路。** 记下当前版本、绑定名、端口、运行目录和启动方式。先不接新任务，把还在处理或尚未确认投递的任务核对清楚，再停对应的桥和中转。私下备份旧版代码及停止后的运行状态。
2. **准备新版。** 从 [Releases](https://github.com/zhong23e/wechat-agent-bridge/releases) 下载到另一目录并运行 `npm run preflight`。同时更新中转和桥，保留原绑定名、启动配置和运行状态路径。不要用新目录的空配置覆盖原状态；会话有效时不重跑扫码向导。
3. **恢复并验收。** 按原方式启动中转和一个收件端，对原绑定执行 `npm run health -- --binding <名称>`，再由本人在微信发一条新的文字探针。使用文件回件的，另外各测一个新快任务和新慢任务，核对各只收一份、正文正确及 `/status` 的实际状态。不要拿升级前挂起的旧任务当 v2.1 验收。
4. **安全回滚。** 先停新版的两端，再恢复旧代码和启动方式。旧版能读当前状态就保留当前状态；不要用过时备份覆盖新版已更新的投递记录，也不要自动重投结果不明的任务。若无法确认状态兼容，保存两份状态，保持停发并核对原私聊与待办后再恢复。备份不能恢复已经过期的微信会话。

**哪些不能公开：** `bindings/<名称>/` 下有会话、配置、凭证、收发文件和投递记录。旧版默认绑定可能将这些放在根目录（如 `local-state/`、`.relay-token`、`.bridge.env`、`file-bridge/` 和 `.run/`）；若另设了运行状态目录，也一并保留。运行态和备份不得上传仓库、打进部署包或贴到 Issue。

## v2.1 reminder upgrade / v2.1 提醒升级

Start the updated relay, then a single bridge or MCP consumer for the binding. If using reminders, run the reminder runner separately on the same computer and binding, and reload the Agent’s local instructions. Before replacing an existing runner, stop it cleanly and preserve its reminder records; never clear an unknown outcome to retry. See [the Agent workflow](reminders-agent.md). Offline checks do not replace a new real-device acceptance check.

先启动新版中转，再启动该绑定唯一的桥或 MCP 收件端。启用提醒时，在同机同绑定单独启动提醒进程，并让助手加载新版接入说明。已有提醒进程时先正常停止，保留提醒记录；不要清除结果未知的任务去补发。见[助手说明](reminders-agent.md)。离线通过不能代替新版真机验收。
