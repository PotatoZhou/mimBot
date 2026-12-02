# mimbot

单文件 IM agent，支持 QQ、微信公众号、微信客服和企业微信。

需要 Node.js 22.6+，无运行时依赖。

```sh
git clone https://github.com/PotatoZhou/mimBot.git
cd mimBot
PLATFORM=qq QQ_ACCESS_TOKEN=xxx LLM_API_KEY=xxx node --experimental-strip-types agent.ts
```

其他平台把 `PLATFORM` 改成 `wechat_mp`、`wechat_cs` 或 `wecom`，所需环境变量见 `node --experimental-strip-types agent.ts --help`。

本地模型：`node --experimental-strip-types agent.ts pull-model`

测试：`npm test` 和 `npm run typecheck`。
