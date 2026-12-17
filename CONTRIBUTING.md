# Contributing / 贡献

- For ordinary bugs, use the [bug report form](https://github.com/zhong23e/wechat-agent-bridge/issues/new/choose). Keep reports and test fixtures synthetic or sanitized. Report vulnerabilities [privately](SECURITY.md), not in public issues.
- For a fix, branch from `main`, make a focused change, and cover the behavior with an offline test. Run `npm run preflight` and `npm test` on a maintained Node.js LTS. If behavior changes, update both READMEs or the linked guide.
- In your pull request, say what changed, what you ran, and what was not tested on real WeChat. Do not include login state, keys, chats, decrypted media, or production logs.

普通问题请用 [Bug 表单](https://github.com/zhong23e/wechat-agent-bridge/issues/new/choose)，漏洞按 [SECURITY.md](SECURITY.md) 私密报告。从 `main` 开分支，用合成数据写离线测试，运行 `npm run preflight`、`npm test`；涉及使用方式时同步更新相关文档。PR 请注明实际测试及未真机验证的范围，不要提交登录态、密钥、原始聊天、解密媒体或生产日志。
