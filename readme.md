<div align="center">

# mimbot

**核心一个文件，平台一个文件，可外接任意 IM。**

[![Node.js](https://img.shields.io/badge/node-%3E%3D22.6-brightgreen.svg)](https://nodejs.org/)
[![Runtime deps](https://img.shields.io/badge/runtime%20deps-0-brightgreen.svg)](package.json)
[![Platforms](https://img.shields.io/badge/platforms-4-blue.svg)](#平台)
[![TypeScript](https://img.shields.io/badge/typecheck-TypeScript-3178C6.svg?logo=typescript)](https://www.typescriptlang.org/)

</div>

mimbot 是 IM agent。核心在 `agent.ts`，内置平台在 `adapter.ts`，没有构建步骤和运行时依赖。它接收消息，调用 OpenAI 兼容模型，再把回复发回同一个会话。

## 快速开始

需要 Node.js 22.6 或更高版本。

```sh
git clone https://github.com/PotatoZhou/mimBot.git
cd mimBot
export LLM_API_KEY="..."
export PLATFORM=qq
export QQ_ACCESS_TOKEN="..."
node --experimental-strip-types agent.ts
```

不安装依赖也可以直接运行：

```sh
npx -y tsx agent.ts
```

`PLATFORM` 默认是 `qq`。全部环境变量见 `node --experimental-strip-types agent.ts --help`。

### 本地模型

mimbot 不下载模型，也不管理 Ollama。先自己运行 `ollama serve` 并拉取模型，例如 `ollama pull qwen2.5:1.5b`，然后把接口地址指向它：

```sh
export LLM_BASE_URL=http://localhost:11434/v1
export LLM_API_KEY=ollama
export LLM_MODEL=qwen2.5:1.5b
node --experimental-strip-types agent.ts
```

任何 OpenAI 兼容的 `/v1` 服务都可以这样接。

## 能做什么

- 从 adapter 接收统一消息，把回复发回原会话。
- 让模型调用工具：联网搜索、HTTP GET、读写文件、白名单命令、主动发消息。
- 同一会话的消息串行处理，聊天历史按完整问答裁剪。
- 内置重试、日志、`/healthz` 健康检查和优雅退出。

## 平台

内置在 `adapter.ts` 的平台：`qq`、`wechat_mp`、`wechat_cs`、`wecom`。

QQ 使用外部 OneBot v11 协议端反向连接 mimbot，需要 `QQ_ACCESS_TOKEN`，可选 `QQ_WS_HOST`、`QQ_WS_PORT`、`QQ_WS_PATH`。

企业微信、公众号和微信客服使用 XML 回调，需要公网 HTTPS 反向代理；对应 `WECOM_*`、`WECHAT_MP_*`、`WECHAT_CS_*` 环境变量。回调监听地址由 `WEBHOOK_HOST`、`WEBHOOK_PORT`、`WEBHOOK_PATH` 控制。

### 接入其他 IM

不要改 `agent.ts`。写一个文件，默认导出工厂函数，再用 `ADAPTER_FILE` 指向它：

```ts
import type { IAdapter, UnifiedMessage } from './agent.ts'

let timer: NodeJS.Timeout | undefined

export default function createAdapter(platform: string, env: NodeJS.ProcessEnv): IAdapter {
  return {
    platform,
    async start(onMsg) {
      timer = setInterval(() => {
        const msg: UnifiedMessage = {
          platform, chatId: 'room', isGroup: true,
          senderId: 'u1', text: 'hello', raw: {}, messageId: String(Date.now()),
        }
        void onMsg(msg)
      }, 5000)
    },
    async send(chatId, text) {
      console.log(env.LOG_LEVEL, chatId, text)
    },
    async stop() {
      if (timer) clearInterval(timer)
    },
  }
}
```

```sh
export ADAPTER_FILE=/absolute/path/my-adapter.ts
export PLATFORM=discord
node --experimental-strip-types agent.ts
```

工厂收到 `platform` 和 `env`，返回 `IAdapter`。`ADAPTER_FILE` 按当前工作目录解析；不设置时加载 `agent.ts` 同目录的 `adapter.ts`。外部 adapter 可以自己 `npm install` SDK，mimbot 本身仍然零运行时依赖。

`IAdapter` 必须有 `platform`、`start(onMsg)`、`send(chatId, text, replyTo?)`、`stop()`，可选 `sendMedia(chatId, media, replyTo?)`。`onMsg` 收到 `UnifiedMessage`：`platform`、`chatId`、`isGroup`、`senderId`、`senderName?`、`text`、`raw`、`messageId`。

## 配置

`.env` 会自动读取，也可以直接 export。数值在启动时校验。

| 变量 | 说明 |
| --- | --- |
| `PLATFORM` | 默认 `qq`，外部 adapter 可用任意名字 |
| `ADAPTER_FILE` | 外部 adapter 文件路径 |
| `LLM_BASE_URL` | OpenAI 兼容接口，默认 `https://api.deepseek.com/v1` |
| `LLM_API_KEY` | 必填 |
| `LLM_MODEL` | 默认 `deepseek-chat` |
| `LLM_TIMEOUT_MS` | 请求超时，默认 `120000` |
| `LLM_RETRIES` | 重试次数，默认 `3` |
| `LOG_LEVEL` | `debug`、`info`、`warn`、`error` |
| `LOG_FORMAT` | `json` 输出单行 JSON |
| `MAX_HISTORY_MESSAGES` | 每个会话的历史上限，默认 `40` |
| `HEALTHZ_PORT` | 健康检查端口，默认 `9090`，`0` 关闭 |
| `HEALTHZ_HOST` | 健康检查监听地址，默认 `0.0.0.0` |
| `IMAGE_MODEL` | 设置后启用 `generate_image` 工具 |
| `TTS_MODEL` | 设置后启用 `generate_tts` 工具 |
| `READ_FILE_ROOTS` | `read_file` 允许的目录，用系统路径分隔符隔开 |
| `WRITE_ROOTS` | 设置后启用 `write_file`，写入限制在这些目录内 |
| `COMMAND_ALLOWLIST` | 设置后启用 `run_command`，只允许列出的命令 |
| `HTTP_GET_ALLOW_PRIVATE` | 设为 `1` 才允许 `http_get` 访问私网地址 |

平台相关变量：`QQ_ACCESS_TOKEN`、`QQ_WS_HOST`、`QQ_WS_PORT`、`QQ_WS_PATH`、`WEBHOOK_HOST`、`WEBHOOK_PORT`、`WEBHOOK_PATH`、`WECOM_CALLBACK_TOKEN`、`WECOM_AES_KEY`、`WECOM_CORP_ID`、`WECOM_SECRET`、`WECOM_AGENT_ID`、`WECHAT_MP_CALLBACK_TOKEN`、`WECHAT_MP_AES_KEY`、`WECHAT_MP_APP_ID`、`WECHAT_MP_SECRET`、`WECHAT_CS_CALLBACK_TOKEN`、`WECHAT_CS_AES_KEY`、`WECHAT_CS_CORP_ID`、`WECHAT_CS_SECRET`、`WECHAT_CS_OPEN_KF_ID`。

## 测试

```sh
npm test
npm run typecheck
```

测试用本地 fixture，不需要真实凭证或网络。

## 授权

MIT。见 `package.json`。

---

<div align="center">

**One core file, one adapter file, any IM via a custom adapter.**

</div>

mimbot is an IM agent. The core is `agent.ts` and the bundled platforms are in `adapter.ts`. There is no build step and no runtime dependency. It receives messages, calls an OpenAI-compatible model, and sends replies back to the same chat.

## Quick start

Requires Node.js 22.6 or newer.

```sh
git clone https://github.com/PotatoZhou/mimBot.git
cd mimBot
export LLM_API_KEY="..."
export PLATFORM=qq
export QQ_ACCESS_TOKEN="..."
node --experimental-strip-types agent.ts
```

Without installing anything locally:

```sh
npx -y tsx agent.ts
```

`PLATFORM` defaults to `qq`. Run `node --experimental-strip-types agent.ts --help` for all environment variables.

### Local models

mimbot neither downloads models nor manages Ollama. Run `ollama serve` yourself, pull a model such as `ollama pull qwen2.5:1.5b`, and point the base URL at it:

```sh
export LLM_BASE_URL=http://localhost:11434/v1
export LLM_API_KEY=ollama
export LLM_MODEL=qwen2.5:1.5b
node --experimental-strip-types agent.ts
```

Any OpenAI-compatible `/v1` endpoint works the same way.

## What it does

- Receives unified messages from adapters and replies in the same chat.
- Gives the model tools: web search, HTTP GET, file read/write, allowlisted commands, and proactive send.
- Serializes messages per chat and trims history in whole exchanges.
- Keeps retry, logging, `/healthz`, and graceful shutdown in the runtime.

## Platforms

Bundled in `adapter.ts`: `qq`, `wechat_mp`, `wechat_cs`, `wecom`.

QQ connects to an external OneBot v11 endpoint in reverse WebSocket mode. It needs `QQ_ACCESS_TOKEN`; `QQ_WS_HOST`, `QQ_WS_PORT`, and `QQ_WS_PATH` are optional.

WeCom, WeChat MP, and WeChat CS use XML callbacks and need a public HTTPS reverse proxy. Their settings are `WECOM_*`, `WECHAT_MP_*`, and `WECHAT_CS_*`. Callback listening is controlled by `WEBHOOK_HOST`, `WEBHOOK_PORT`, and `WEBHOOK_PATH`.

### Other IMs

Do not edit `agent.ts`. Write a file that default exports a factory, then point `ADAPTER_FILE` at it:

```ts
import type { IAdapter, UnifiedMessage } from './agent.ts'

let timer: NodeJS.Timeout | undefined

export default function createAdapter(platform: string, env: NodeJS.ProcessEnv): IAdapter {
  return {
    platform,
    async start(onMsg) {
      timer = setInterval(() => {
        const msg: UnifiedMessage = {
          platform, chatId: 'room', isGroup: true,
          senderId: 'u1', text: 'hello', raw: {}, messageId: String(Date.now()),
        }
        void onMsg(msg)
      }, 5000)
    },
    async send(chatId, text) {
      console.log(env.LOG_LEVEL, chatId, text)
    },
    async stop() {
      if (timer) clearInterval(timer)
    },
  }
}
```

```sh
export ADAPTER_FILE=/absolute/path/my-adapter.ts
export PLATFORM=discord
node --experimental-strip-types agent.ts
```

The factory receives `platform` and `env` and returns an `IAdapter`. `ADAPTER_FILE` is resolved from the current working directory; when unset, `agent.ts` loads `adapter.ts` next to itself. A custom adapter can install its own SDK with npm; mimbot still has no runtime dependency.

`IAdapter` requires `platform`, `start(onMsg)`, `send(chatId, text, replyTo?)`, and `stop()`, with optional `sendMedia(chatId, media, replyTo?)`. `onMsg` receives a `UnifiedMessage`: `platform`, `chatId`, `isGroup`, `senderId`, `senderName?`, `text`, `raw`, and `messageId`.

## Configuration

`.env` is loaded automatically; values can also be exported directly. Numeric settings are validated at startup.

| Variable | Description |
| --- | --- |
| `PLATFORM` | Defaults to `qq`; custom adapters accept any name |
| `ADAPTER_FILE` | Path to a custom adapter file |
| `LLM_BASE_URL` | OpenAI-compatible base URL, defaults to `https://api.deepseek.com/v1` |
| `LLM_API_KEY` | Required |
| `LLM_MODEL` | Defaults to `deepseek-chat` |
| `LLM_TIMEOUT_MS` | Request timeout in ms, defaults to `120000` |
| `LLM_RETRIES` | Retry count, defaults to `3` |
| `LOG_LEVEL` | `debug`, `info`, `warn`, `error` |
| `LOG_FORMAT` | `json` emits single-line JSON logs |
| `MAX_HISTORY_MESSAGES` | Per-chat history cap, defaults to `40` |
| `HEALTHZ_PORT` | Health port, defaults to `9090`; `0` disables |
| `HEALTHZ_HOST` | Health bind address, defaults to `0.0.0.0` |
| `IMAGE_MODEL` | Enables the `generate_image` tool when set |
| `TTS_MODEL` | Enables the `generate_tts` tool when set |
| `READ_FILE_ROOTS` | Allowed roots for `read_file`, separated by the OS path delimiter |
| `WRITE_ROOTS` | Enables `write_file` inside these roots |
| `COMMAND_ALLOWLIST` | Enables `run_command` for the listed commands |
| `HTTP_GET_ALLOW_PRIVATE` | Set to `1` to allow private `http_get` targets |

Platform variables: `QQ_ACCESS_TOKEN`, `QQ_WS_HOST`, `QQ_WS_PORT`, `QQ_WS_PATH`, `WEBHOOK_HOST`, `WEBHOOK_PORT`, `WEBHOOK_PATH`, `WECOM_CALLBACK_TOKEN`, `WECOM_AES_KEY`, `WECOM_CORP_ID`, `WECOM_SECRET`, `WECOM_AGENT_ID`, `WECHAT_MP_CALLBACK_TOKEN`, `WECHAT_MP_AES_KEY`, `WECHAT_MP_APP_ID`, `WECHAT_MP_SECRET`, `WECHAT_CS_CALLBACK_TOKEN`, `WECHAT_CS_AES_KEY`, `WECHAT_CS_CORP_ID`, `WECHAT_CS_SECRET`, `WECHAT_CS_OPEN_KF_ID`.

## Tests

```sh
npm test
npm run typecheck
```

Tests use local fixtures and need no real credentials or network access.

## License

MIT. See `package.json`.
