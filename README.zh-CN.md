# pi-btw

[English](README.md) | **简体中文**

给 [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) 加一个 `/btw`：就着当前这段对话问一句，拿一个回答，主任务照跑。

```text
/btw WBC 在这份 diff 里是什么
```

主 Agent 不停、不被 steer，也看不见这个问题。回答出现在输入框的位置上，不进主 transcript，也不写进会话文件。

## 为什么不直接问

Pi 里已经有三条路能问，每条都有代价：

| | 会发生什么 |
| --- | --- |
| 流式中直接回车 | steer 主任务，问题变成工作的一部分 |
| Alt+Enter | 排成 follow-up，等主任务跑完才答 |
| 另开一个会话 | 不知道「这份 diff」指的是哪份 |

`/btw` 是第四条：同一份上下文，另一个只答一次的 agent，什么都不写回去。

## 能做什么

- **用这段对话自己的上下文回答**——系统提示、工具 schema、主循环上次发出去的那批消息，所以「这份 diff」「那个函数」指的就是你以为的那个
- **沿用主请求的前缀**，逐字节一致，让旁问从 prompt cache 里读，而不是为同一份上下文再付一次写入
- **不会动手。** 工具一个都不执行。schema 留在请求里是为了缓存，也没有任何东西把工具结果喂回去。模型如果把工具调用写成正文，下面会多一句说明：那些都没有执行
- **每个会话最多记 20 条**，只在内存里。旧旁问之间互相看得见，主任务仍然看不见它们
- **空的 `/btw` 重开最近一次**，还在进行中的那次会直接接上

## 按键

| 键 | |
| --- | --- |
| `Esc` | 中止这次请求并关闭 |
| `Enter` / `Space` / `Ctrl+]` | 关掉。请求继续跑——空 `/btw` 能接回来 |
| `↑` / `↓` | 滚动回答 |
| `[` / `]`，或 `Shift+←` / `Shift+→` | 在最近几条旁问之间切换 |
| `c` | 复制回答的原始 markdown |
| `x` | 清掉面板上方那列历史，当前这条还在 |

只有 Esc 会中止。Claude Code 里「收起」和「关掉」是两条路径，只有一条会 abort；这里面板占着键盘，用户要看主界面只能先关掉它，所以关掉必须是免费的。

## 安装

```bash
pi install npm:@blueocean223/pi-btw
```

然后重启 pi，或在会话内执行 `/reload`。加 `-l` 可以装到项目里（写 `.pi/settings.json`）而不是全局；卸载用 `pi remove npm:@blueocean223/pi-btw`。

只想临时试一次、不写进配置：

```bash
pi -e npm:@blueocean223/pi-btw
```

**从源码安装（开发用）**

```bash
git clone https://github.com/BlueOcean223/pi-btw.git
cd pi-btw
pi install "$(pwd)"
```

本地路径只会写进设置、不会被复制，所以改完代码 `/reload` 一下就生效。

## 几点说明

- **只在交互界面可用。** `print`、`json`、`rpc` 模式下 `/btw` 会说明这件事，并且不发请求。
- **旁问看见的是主循环上次发出去的那份请求**，不是它的回复。这之后才落进会话的工具结果，要等主循环再发一次，下一句 `/btw` 才看得见。
- **面板开着的时候它占着键盘**，主任务的中断键按不到。先关面板。
- **问答列表活得和进程一样久。** 切到别的会话再切回来还在；退出或 `/reload` 之后就没了，空 `/btw` 又只剩用法提示。
- **Pi 自带的十种对话接口都能复用请求快照**：Anthropic Messages、OpenAI Chat Completions、Responses（含 Azure 和 Codex）、Mistral、Google Gemini 和 Vertex、Bedrock Converse、pi-messages。按模型的接口决定往哪里追加，不看字段名猜。扩展自己注册的接口走重建。旁问传递主会话的 `sessionId`，并带上主循环为那次请求加的请求头（OpenCode 的会话路由、`before_provider_headers` 扩展加的头），凭据仍按当下解析的为准。实际命中仍取决于服务端缓存是否有效，以及网关如何路由请求。
- **官方 Codex 的旁问走 SSE。** 主循环的 WebSocket 连接留给主循环，旁问不会清掉它的增量续写。前缀和 `prompt_cache_key` 不变，缓存照常按前缀命中。
- **不是每次主请求都能当前缀复用。** 在接受中途 system 消息的那几个 Claude 模型上，body 若以一条提示词分段更新结尾，
  就不复用它，这次旁问改走重建，缓存要等主循环下次发请求才重新命中。

## 排查

设了 `PI_BTW_DEBUG` 之后，每次旁问会留下两样东西：一条 `notify`，以及追加到 pi agent 目录下 `btw/debug.jsonl` 的一行 JSON（默认是 `~/.pi/agent/btw/debug.jsonl`，设了 `PI_CODING_AGENT_DIR` 就在它下面）。这个文件在 pi 退出后还在；它不在会话目录里，pi 不会把它当成会话列出来。问答本身仍然只在内存里，也没有任何代码读回这个日志。日志行里有问题原文：开着调试时，旁问会落到这个文件里，但仍然不进会话文件。

| `PI_BTW_DEBUG` | 写什么 |
| --- | --- |
| 未设、空、`0`、`false`、`off` | 什么都不写 |
| `body` | 日志行，外加完整请求体，每次一个文件，放在 `btw/bodies/` |
| 其他任何值，比如 `1` | 只写日志行 |

`notify` 长这样：`/btw snapshot cacheRead=101233 cacheWrite=0 input=38`；没用上快照时是 `/btw rebuild(model-changed) …`。进程里第一次写日志时还会提示日志在哪。

| 字段 | |
| --- | --- |
| `ts`、`pid`、`session` | 旁问开始的时间、哪个 pi 进程、哪个会话 |
| `provider`、`model`、`api` | 发给了哪个模型 |
| `path` | `snapshot`：主请求的 body 后面追加问题。`rebuild`：从会话 transcript 重建 |
| `reason` | 为什么重建：`no-snapshot`、`capture-failed`、`other-session`、`model-changed`、`api-unsupported`、`body-shape`、`ends-with-system` |
| `snapshotAgeMs` | 旁问发出时，主请求快照的年龄 |
| `captureError` | 主循环最近一次的 body 没能复制下来；如果用了快照，它比那次请求旧 |
| `prefixBytes`、`bodyBytes` | 抓到的主请求 body 的 JSON 大小（只在快照路径有），以及实际发出的 body 大小 |
| `historyTurns` | 问题前面重放了几条旧问答 |
| `transport` | 设了传输方式时才有：Codex 是 `sse`，否则是配置里的值 |
| `durationMs`、`outcome`、`detail`、`stopReason`、`fallbackNotice` | 怎么结束的。`outcome` 是 `answered`、`aborted` 或 `synthetic`；`synthetic` 时 `detail` 是扩展自己给出的文字，比如 API 错误 |
| `usage` | `input`（未命中缓存的部分）、`output`、`cacheRead`、`cacheWrite` |
| `bodyFile`、`bodyError` | 只在 `body` 档有 |
| `question` | 问题原文。回答不记 |

快照路径上，前缀就是主请求自己的字节，所以 `cacheRead` 接近 0 说明缓存已经过期，或者网关把请求路由到了别处，而不是前缀变了。拿 `snapshotAgeMs` 和服务端的缓存有效期比一下（Anthropic 默认 5 分钟）。重建路径的前缀是重新推出来的，可能和主请求不一样。OpenAI 的 `cacheWrite` 通常是 0，要看 `input` 和 `cacheRead` 的比例。

`body` 档每次旁问都会把整段主上下文写到磁盘，包括 agent 读过的文件和工具输出，而且没有东西会删掉它们。日志和请求体文件创建时只有属主可读。请求头一律不写。

## 这一版明确不做

- **把一条问答提升成真正的分支。** Claude Code 的 `f` 把这一问一答塞进一条平行 fork，主会话继续跑。Pi 的 `ctx.fork` 会拆掉当前 runtime 并切过去，主任务就停了——那正是 `/btw` 要避免的事。
- **给旁问工具。** 那是另一个功能；这里的权限模型是 schema 为缓存而留，调用永不执行。
- **句子中间的 `/btw`。** Pi 只从整段输入的开头识别命令。
- **图片提问。** 问题只有文本。父前缀里已经有的图片跟着走。

## 开发

```bash
bun install
bun run test        # 单测及本地 HTTP 请求捕获，不调用模型服务
bun run typecheck
```

测试和类型检查会 import pi 在运行时提供的包（`@earendil-works/*`、`typebox`）。`bun install` 不安装它们（见 `bunfig.toml`），所以它们来自你正在运行的 pi：把它们从 pi 的安装目录链接到本目录或上级目录的 `node_modules/` 下。

`npm publish` 前会先跑测试、类型检查和 `scripts/verify-pack.mjs`：它按 import 关系检查 npm 实际要打包的文件（不缺文件，也不带测试和本地笔记）。

## 许可

MIT
