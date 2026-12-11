# mimbot

一个用 Node 直接跑的 IM 机器人。核心逻辑在 `agent.ts`，内置平台的 adapter 在 `adapter.ts`。不用构建，运行时没有依赖；要接新平台，写一个外部 adapter 就行。

adapter 把不同 IM 的消息统一成 `UnifiedMessage` 交给核心。核心调用 OpenAI 兼容模型生成回复，按发信人保存和召回记忆，并在模型需要时执行工具。文本、语音、图片都走这条链路。

## 快速开始

需要 Node.js 24 或更新版本。以 QQ 为例，先准备一个 OneBot v11 协议端，让它以反向 WebSocket 连接 mimbot：

```sh
git clone https://github.com/PotatoZhou/mimBot.git
cd mimBot
export LLM_API_KEY="..."
export PLATFORM=qq
export QQ_ACCESS_TOKEN="..."
node --experimental-strip-types agent.ts
```

`QQ_WS_HOST`、`QQ_WS_PORT`、`QQ_WS_PATH` 分别是监听地址、端口和路径，默认是 `127.0.0.1`、`8080`、`/onebot/v11/ws`。

不想安装项目依赖，也可以直接用 tsx 跑：

```sh
npx -y tsx agent.ts
```

不设置 `PLATFORM` 时默认使用 `qq`。完整环境变量见 `node --experimental-strip-types agent.ts --help`。

### 本地模型

mimbot 不下载模型，也不管 Ollama。自己启动 `ollama serve` 并拉取模型后，把接口指过去：

```sh
export LLM_BASE_URL=http://localhost:11434/v1
export LLM_API_KEY=ollama
export LLM_MODEL=qwen2.5:1.5b
node --experimental-strip-types agent.ts
```

任何 OpenAI 兼容的 `/v1` 接口都可以这样接。

## 消息、媒体和记忆

入站语音在设置 `STT_MODEL` 后通过 `/audio/transcriptions` 转成文本。入站图片在设置 `VISION_MODEL` 后以 data URL 随本轮消息进入视觉模型，本轮改用该模型回复。没设置时媒体只记日志并跳过，文本照常处理。

出站媒体由 `generate_image` 和 `generate_tts` 工具负责，分别用 `IMAGE_MODEL` 和 `TTS_MODEL` 开启。QQ 用 OneBot 的 base64 段发送；公众号、微信客服和企业微信的语音按文件发送。

默认记忆写在 `.mimbot-memory.sqlite`，最多保留 1000 条。召回按关键词重合度和时间排序，取 `MEMORY_TOP_K` 条作为一条 system 消息插进历史；成功回复后写入用户消息和助手回复，按 `platform:senderId` 隔离。`MEMORY_BACKEND=none` 关闭记忆。

`MEMORY_BACKEND=memos`、`MEMOS_API_KEY` 或 `MEMOS_BASE_URL` 任一设置后改用 MemOS REST。带 key 时走云 API 的 `/search/memory` 和 `/add/message`；不带 key 时走自托管的 `/search` 和 `/add`，可用 `MEMOS_CUBE_ID` 指定 cube。搜索或写入失败只记日志，不打断回复。

同一会话的消息串行处理，历史按完整问答裁剪。重试、日志、`/healthz` 和优雅退出都在核心里。

工具方面，`http_get` 可以直接用；`read_file` 需要 `READ_FILE_ROOTS`，`write_file` 需要 `WRITE_ROOTS`，`run_command` 需要 `COMMAND_ALLOWLIST`。`http_get` 访问私网地址还要显式设置 `HTTP_GET_ALLOW_PRIVATE=1`。

## 平台

`adapter.ts` 内置四个平台：`qq`、`wechat_mp`、`wechat_cs`、`wecom`。

QQ 监听一个 OneBot v11 反向 WebSocket 端点，需要 `QQ_ACCESS_TOKEN`。

公众号、微信客服和企业微信使用 XML 回调，需要公网 HTTPS 反向代理。分别用 `WECHAT_MP_*`、`WECHAT_CS_*`、`WECOM_*` 配置。回调监听地址由 `WEBHOOK_HOST`、`WEBHOOK_PORT`、`WEBHOOK_PATH` 控制。

### 接入其他 IM

不用改 `agent.ts`。写一个默认导出工厂函数的文件，再用 `ADAPTER_FILE` 指向它：

```ts
import type { IAdapter, UnifiedMessage } from './agent.ts'

export default function createAdapter(platform: string, env: NodeJS.ProcessEnv): IAdapter {
  return {
    platform,
    async start(onMsg) {
      // 平台收到消息时构造 UnifiedMessage 并调用 onMsg(msg)
    },
    async send(chatId, text, replyTo) {
      // 用 env 里的凭证调用平台接口，把 text 发到 chatId
    },
    async stop() {
      // 断开连接，释放资源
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

`IAdapter` 必须有 `platform`、`start(onMsg)`、`send(chatId, text, replyTo?)`、`stop()`，可选 `sendMedia(chatId, media, replyTo?)`。`onMsg` 收到 `UnifiedMessage`：`platform`、`chatId`、`isGroup`、`senderId`、`senderName?`、`text`、`raw`、`messageId`、`media?`。媒体项是 `{ kind, mimeType, data?, url? }`。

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
| `STT_MODEL` | 设置后启用语音转写；`STT_BASE_URL`、`STT_API_KEY` 可选 |
| `STT_TIMEOUT_MS` | 转写超时，默认 `120000` |
| `VISION_MODEL` | 有入站图片时使用的模型 |
| `MEMORY_BACKEND` | `local`（默认）、`memos` 或 `none` |
| `MEMORY_FILE` | 本地记忆 SQLite 文件，默认 `.mimbot-memory.sqlite` |
| `MEMORY_TOP_K` | 召回条数，默认 `5` |
| `MEMOS_BASE_URL` | MemOS 地址；不设置且带 key 时用云端默认地址 |
| `MEMOS_API_KEY` | MemOS Cloud key；不带 key 时走自托管接口 |
| `MEMOS_CUBE_ID` | 自托管 cube id |
| `MEMOS_TIMEOUT_MS` | MemOS 超时，默认 `30000` |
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

平台相关变量：

- QQ：`QQ_ACCESS_TOKEN`、`QQ_WS_HOST`、`QQ_WS_PORT`、`QQ_WS_PATH`
- 回调共用：`WEBHOOK_HOST`、`WEBHOOK_PORT`、`WEBHOOK_PATH`
- 企业微信：`WECOM_CALLBACK_TOKEN`、`WECOM_AES_KEY`、`WECOM_CORP_ID`、`WECOM_SECRET`、`WECOM_AGENT_ID`
- 公众号：`WECHAT_MP_CALLBACK_TOKEN`、`WECHAT_MP_AES_KEY`、`WECHAT_MP_APP_ID`、`WECHAT_MP_SECRET`
- 微信客服：`WECHAT_CS_CALLBACK_TOKEN`、`WECHAT_CS_AES_KEY`、`WECHAT_CS_CORP_ID`、`WECHAT_CS_SECRET`、`WECHAT_CS_OPEN_KF_ID`

## 检查

```sh
npm test
npm run typecheck
```

测试用本地 fixture，不需要真实凭证或网络。

## 授权

MIT。见 `package.json`。
