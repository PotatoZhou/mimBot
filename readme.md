# mimbot

[English](#english) · [中文](#中文)

## English

An IM agent that runs directly on Node.js. The core is `agent.ts`; bundled platform adapters live in `adapter.ts`. There is no build step and no runtime dependency. New platforms are added through external adapters.

Adapters normalize messages into `UnifiedMessage`. The core calls an OpenAI-compatible model, keeps per-sender memory, and runs model-requested tools. Text, voice, and images use the same path.

### Quick start

Requires Node.js 24 or newer. For QQ, point an external OneBot v11 endpoint at mimbot over reverse WebSocket:

```sh
git clone https://github.com/PotatoZhou/mimBot.git
cd mimBot
export LLM_API_KEY="..."
export PLATFORM=qq
export QQ_ACCESS_TOKEN="..."
node --experimental-strip-types agent.ts
```

`QQ_WS_HOST`, `QQ_WS_PORT`, and `QQ_WS_PATH` set the listening address, port, and path. Defaults are `127.0.0.1`, `8080`, and `/onebot/v11/ws`.

Without installing project dependencies:

```sh
npx -y tsx agent.ts
```

`PLATFORM` defaults to `qq`. Run `node --experimental-strip-types agent.ts --help` for the full environment list.

### Inspecting memory

```sh
node --experimental-strip-types agent.ts memories [sender]
```

Prints the latest 20 local memory entries. `sender` accepts a full `platform:senderId` key or a bare sender id. The command is read-only and does not start the agent.

### Local models

mimbot does not download or manage models. Start `ollama serve` yourself, pull a model, then point the base URL at it:

```sh
export LLM_BASE_URL=http://localhost:11434/v1
export LLM_API_KEY=ollama
export LLM_MODEL=qwen2.5:1.5b
node --experimental-strip-types agent.ts
```

Any OpenAI-compatible `/v1` endpoint works the same way.

### Messages, media, and memory

Inbound voice is transcribed through `/audio/transcriptions` when `STT_MODEL` is set. Inbound images are attached as data URLs when `VISION_MODEL` is set; that model handles the turn. Without either setting, media is logged and skipped, and text still works.

Outbound media uses the `generate_image` and `generate_tts` tools, enabled by `IMAGE_MODEL` and `TTS_MODEL`. QQ sends OneBot base64 segments; WeChat-family adapters send voice as a file.

Local memory lives in `.mimbot-memory.sqlite`, capped at 1000 entries. Recall ranks entries by keyword overlap and recency, then inserts the top `MEMORY_TOP_K` as one system message. Successful replies write the user message and assistant reply, isolated by `platform:senderId`. Set `MEMORY_BACKEND=none` to disable it.

`MEMORY_BACKEND=memos`, `MEMOS_API_KEY`, or `MEMOS_BASE_URL` enables MemOS REST. With a key it uses the cloud `/search/memory` and `/add/message` endpoints; without one it uses self-hosted `/search` and `/add`. Search and write failures are logged and do not interrupt replies.

Messages in one chat are serialized and history is trimmed by complete exchanges. Retries, logging, `/healthz`, and graceful shutdown are built in.

Tools: `http_get` is available by default. `read_file` needs `READ_FILE_ROOTS`, `write_file` needs `WRITE_ROOTS`, and `run_command` needs `COMMAND_ALLOWLIST`. Private `http_get` targets require `HTTP_GET_ALLOW_PRIVATE=1`.

### Platforms

Bundled in `adapter.ts`: `qq`, `wechat_mp`, `wechat_cs`, `wecom`.

QQ listens for a OneBot v11 reverse WebSocket connection and requires `QQ_ACCESS_TOKEN`. WeCom, WeChat MP, and WeChat CS use XML callbacks behind a public HTTPS reverse proxy. Their settings are `WECOM_*`, `WECHAT_MP_*`, and `WECHAT_CS_*`; callback listening is controlled by `WEBHOOK_HOST`, `WEBHOOK_PORT`, and `WEBHOOK_PATH`.

#### Custom adapters

Do not edit `agent.ts`. Write a file that default-exports a factory, then point `ADAPTER_FILE` at it:

```ts
import type { IAdapter, UnifiedMessage } from './agent.ts'

export default function createAdapter(platform: string, env: NodeJS.ProcessEnv): IAdapter {
  return {
    platform,
    async start(onMsg) {
      // Build a UnifiedMessage from platform events and call onMsg(msg)
    },
    async send(chatId, text, replyTo) {
      // Send text to chatId using credentials from env
    },
    async stop() {
      // Close connections and release resources
    },
  }
}
```

```sh
export ADAPTER_FILE=/absolute/path/my-adapter.ts
export PLATFORM=discord
node --experimental-strip-types agent.ts
```

The factory receives `platform` and `env` and returns an `IAdapter`. `ADAPTER_FILE` resolves from the current working directory; when unset, `agent.ts` loads `adapter.ts` next to itself. An external adapter may install its own SDK; mimbot itself has no runtime dependency.

`IAdapter` requires `platform`, `start(onMsg)`, `send(chatId, text, replyTo?)`, and `stop()`, with optional `sendMedia(chatId, media, replyTo?)`. `onMsg` receives `UnifiedMessage`: `platform`, `chatId`, `isGroup`, `senderId`, `senderName?`, `text`, `raw`, `messageId`, `media?`. A media item is `{ kind, mimeType, data?, url? }`.

### Configuration

`.env` is loaded automatically; values can also be exported. Numeric values are validated at startup.

| Variable | Description | 说明 |
| --- | --- | --- |
| `PLATFORM` | Defaults to `qq`; custom adapters accept any name | 默认 `qq`；外部 adapter 可用任意名称 |
| `ADAPTER_FILE` | Path to an external adapter | 外部 adapter 文件路径 |
| `LLM_BASE_URL` | OpenAI-compatible base URL, default `https://api.deepseek.com/v1` | OpenAI 兼容接口，默认 `https://api.deepseek.com/v1` |
| `LLM_API_KEY` | Required | 必填 |
| `LLM_MODEL` | Defaults to `deepseek-chat` | 默认 `deepseek-chat` |
| `LLM_TIMEOUT_MS` | Request timeout in ms, default `120000` | 请求超时（毫秒），默认 `120000` |
| `LLM_RETRIES` | Retry count, default `3` | 重试次数，默认 `3` |
| `STT_MODEL` | Enables voice transcription; `STT_BASE_URL` and `STT_API_KEY` optional | 设置后启用语音转写；`STT_BASE_URL`、`STT_API_KEY` 可选 |
| `STT_TIMEOUT_MS` | Transcription timeout in ms, default `120000` | 转写超时（毫秒），默认 `120000` |
| `VISION_MODEL` | Model used for turns with inbound images | 有入站图片时使用的模型 |
| `MEMORY_BACKEND` | `local` (default), `memos`, or `none` | `local`（默认）、`memos` 或 `none` |
| `MEMORY_FILE` | Local SQLite memory file, default `.mimbot-memory.sqlite` | 本地记忆 SQLite 文件，默认 `.mimbot-memory.sqlite` |
| `MEMORY_TOP_K` | Recalled entries, default `5` | 召回条数，默认 `5` |
| `MEMOS_BASE_URL` | MemOS base URL; uses the cloud default when a key is set and this is not | MemOS 地址；带 key 但未设置时用云端默认地址 |
| `MEMOS_API_KEY` | MemOS Cloud key; without it the self-hosted API is used | MemOS Cloud key；不带 key 时走自托管接口 |
| `MEMOS_CUBE_ID` | Self-hosted memory cube id | 自托管 cube id |
| `MEMOS_TIMEOUT_MS` | MemOS timeout in ms, default `30000` | MemOS 超时（毫秒），默认 `30000` |
| `LOG_LEVEL` | `debug`, `info`, `warn`, `error` | `debug`、`info`、`warn`、`error` |
| `LOG_FORMAT` | `json` emits single-line JSON logs | `json` 输出单行 JSON |
| `MAX_HISTORY_MESSAGES` | Per-chat history cap, default `40` | 每个会话的历史上限，默认 `40` |
| `HEALTHZ_PORT` | Health port, default `9090`; `0` disables | 健康检查端口，默认 `9090`；`0` 关闭 |
| `HEALTHZ_HOST` | Health bind address, default `0.0.0.0` | 健康检查监听地址，默认 `0.0.0.0` |
| `IMAGE_MODEL` | Enables the `generate_image` tool | 设置后启用 `generate_image` 工具 |
| `TTS_MODEL` | Enables the `generate_tts` tool | 设置后启用 `generate_tts` 工具 |
| `READ_FILE_ROOTS` | Allowed roots for `read_file`, separated by the OS path delimiter | `read_file` 允许的目录，用系统路径分隔符隔开 |
| `WRITE_ROOTS` | Enables `write_file` inside these roots | 设置后启用 `write_file`，写入限制在这些目录内 |
| `COMMAND_ALLOWLIST` | Enables `run_command` for the listed commands | 设置后启用 `run_command`，只允许列出的命令 |
| `HTTP_GET_ALLOW_PRIVATE` | Set to `1` to allow private `http_get` targets | 设为 `1` 才允许 `http_get` 访问私网地址 |

Platform variables / 平台变量:

- QQ / QQ：`QQ_ACCESS_TOKEN`, `QQ_WS_HOST`, `QQ_WS_PORT`, `QQ_WS_PATH`
- Webhooks / 回调共用：`WEBHOOK_HOST`, `WEBHOOK_PORT`, `WEBHOOK_PATH`
- WeCom / 企业微信：`WECOM_CALLBACK_TOKEN`, `WECOM_AES_KEY`, `WECOM_CORP_ID`, `WECOM_SECRET`, `WECOM_AGENT_ID`
- WeChat MP / 公众号：`WECHAT_MP_CALLBACK_TOKEN`, `WECHAT_MP_AES_KEY`, `WECHAT_MP_APP_ID`, `WECHAT_MP_SECRET`
- WeChat CS / 微信客服：`WECHAT_CS_CALLBACK_TOKEN`, `WECHAT_CS_AES_KEY`, `WECHAT_CS_CORP_ID`, `WECHAT_CS_SECRET`, `WECHAT_CS_OPEN_KF_ID`

### Checks

```sh
npm test
npm run typecheck
```

Tests use local fixtures and need no credentials or network.

### License

MIT. See `package.json`.

---

## 中文

一个直接用 Node 运行的 IM 机器人。核心是 `agent.ts`，内置平台 adapter 在 `adapter.ts`；无构建步骤，运行时零依赖。新平台通过外部 adapter 接入。

adapter 把消息统一成 `UnifiedMessage`，核心调用 OpenAI 兼容模型、保存每个发信人的记忆并执行模型请求的工具。文本、语音和图片走同一条链路。

### 快速开始

需要 Node.js 24 或更新版本。QQ 需要外部 OneBot v11 以反向 WebSocket 连接 mimbot：

```sh
git clone https://github.com/PotatoZhou/mimBot.git
cd mimBot
export LLM_API_KEY="..."
export PLATFORM=qq
export QQ_ACCESS_TOKEN="..."
node --experimental-strip-types agent.ts
```

`QQ_WS_HOST`、`QQ_WS_PORT`、`QQ_WS_PATH` 设置监听地址、端口和路径，默认是 `127.0.0.1`、`8080`、`/onebot/v11/ws`。

不安装项目依赖也可以运行：

```sh
npx -y tsx agent.ts
```

`PLATFORM` 默认是 `qq`。完整环境变量见 `node --experimental-strip-types agent.ts --help`。

### 查看记忆

```sh
node --experimental-strip-types agent.ts memories [sender]
```

输出最近 20 条本地记忆。`sender` 可以是完整的 `platform:senderId`，也可以是裸 sender id。该命令只读，不会启动 agent。

### 本地模型

mimbot 不负责下载或管理模型。自己启动 `ollama serve` 并拉取模型后，把接口地址指过去：

```sh
export LLM_BASE_URL=http://localhost:11434/v1
export LLM_API_KEY=ollama
export LLM_MODEL=qwen2.5:1.5b
node --experimental-strip-types agent.ts
```

任何 OpenAI 兼容的 `/v1` 接口都可以这样接。

### 消息、媒体和记忆

设置 `STT_MODEL` 后，入站语音通过 `/audio/transcriptions` 转成文本。设置 `VISION_MODEL` 后，入站图片以 data URL 进入视觉模型，本轮由该模型回复。两者未设置时媒体只记日志并跳过，文本照常处理。

出站媒体由 `generate_image` 和 `generate_tts` 工具负责，分别用 `IMAGE_MODEL` 和 `TTS_MODEL` 开启。QQ 用 OneBot 的 base64 段发送；公众号、微信客服和企业微信的语音按文件发送。

本地记忆写在 `.mimbot-memory.sqlite`，最多 1000 条。召回按关键词重合度和时间排序，取 `MEMORY_TOP_K` 条作为一条 system 消息插入历史；成功回复后写入用户消息和助手回复，按 `platform:senderId` 隔离。`MEMORY_BACKEND=none` 关闭记忆。

`MEMORY_BACKEND=memos`、`MEMOS_API_KEY` 或 `MEMOS_BASE_URL` 启用 MemOS REST。带 key 时走云端 `/search/memory` 和 `/add/message`；不带 key 时走自托管 `/search` 和 `/add`。搜索或写入失败只记日志，不打断回复。

同一会话的消息串行处理，历史按完整问答裁剪。重试、日志、`/healthz` 和优雅退出都在核心里。

工具方面，`http_get` 默认可用；`read_file` 需要 `READ_FILE_ROOTS`，`write_file` 需要 `WRITE_ROOTS`，`run_command` 需要 `COMMAND_ALLOWLIST`。`http_get` 访问私网地址还要显式设置 `HTTP_GET_ALLOW_PRIVATE=1`。

### 平台

内置在 `adapter.ts` 的平台：`qq`、`wechat_mp`、`wechat_cs`、`wecom`。

QQ 监听 OneBot v11 反向 WebSocket 连接，需要 `QQ_ACCESS_TOKEN`。企业微信、公众号和微信客服使用 XML 回调，需要公网 HTTPS 反向代理；对应 `WECOM_*`、`WECHAT_MP_*`、`WECHAT_CS_*`。回调监听由 `WEBHOOK_HOST`、`WEBHOOK_PORT`、`WEBHOOK_PATH` 控制。

### 接入其他 IM

不要修改 `agent.ts`。写一个默认导出工厂函数的文件，再用 `ADAPTER_FILE` 指向它；代码示例见 [Custom adapters](#custom-adapters)。

工厂收到 `platform` 和 `env`，返回 `IAdapter`。`ADAPTER_FILE` 按当前工作目录解析；未设置时加载 `agent.ts` 同目录的 `adapter.ts`。外部 adapter 可以自己安装 SDK，mimbot 本身仍然零运行时依赖。

`IAdapter` 必须有 `platform`、`start(onMsg)`、`send(chatId, text, replyTo?)`、`stop()`，可选 `sendMedia(chatId, media, replyTo?)`。`onMsg` 收到 `UnifiedMessage`：`platform`、`chatId`、`isGroup`、`senderId`、`senderName?`、`text`、`raw`、`messageId`、`media?`。媒体项是 `{ kind, mimeType, data?, url? }`。

### 配置

`.env` 会自动读取，也可以直接 export，数值在启动时校验。配置表见 [Configuration](#configuration)，为中英对照。

### 检查

```sh
npm test
npm run typecheck
```

测试使用本地 fixture，不需要真实凭证或网络。

### 授权

MIT。见 `package.json`。
