# magpie-ua-switcher

切换 **[magpie](https://github.com/yetone/magpie) 发往上游的 User-Agent**（及伴随身份头）：支持 Codex CLI、pi、ZCode、opencode、Antigravity Hub 与自定义档案。一键切换，无需重启 magpie。

English docs: [README.md](README.md)。

## 工作原理（双机制）

magpie 有两条上游请求路径，本插件各覆盖一条：

1. **原生 provider**（`providers.json` 里的 API-key 条目，如中转站，由 magpie 的 Go 侧直接发请求）：切换档案时，插件把解析出的头写进对应条目的 `headers` 字段。模型级请求头以及 `passHeaders` 明确选中的客户端请求头可能优先。头名称按大小写不敏感匹配。切回 `off` 时立即恢复覆盖前的值（前提是当前值仍与插件写入值一致，后续手工修改会保留）；插件退出/停用时的自动还原属于尽力而为（若进程超时被强杀或崩溃，exit 钩子不会执行，需切回 `off` 或手工清理）。
2. **插件宿主路径的 provider**（由其他插件声明，如 `kiro`、`cursor`、`opencode-go`、`opencode-zcode-auth`）：默认不跟随全局档案，仅在 `providerOverrides` 中显式指定该供应商时通过 `chat.headers` 钩子逐请求生效。

协议自适应：按 provider/模型的 SDK 包或 `providers.json` 的 wire 字段识别 `anthropic` / `openai(responses)` 协议，仅在对应协议上附加专属伴随头（如 `OpenAI-Beta: responses=experimental`）。

## 安装

```bash
magpie plugin add github:你的用户名/magpie-ua-switcher   # git 直装
magpie plugin add ./magpie-ua-switcher                  # 或本地路径
```

`plugin add` 会通知运行中的 magpie 重载插件宿主，无需重启应用。

## 切换方式（网页可编辑一切）

**Magpie 内置页**：在 Magpie 侧栏打开 **身份伪装 / UA Switcher**。Docker 用户通过已有的 Magpie 网页即可加载和保存，使用 Magpie 的服务代理，无需额外映射 3426 端口。

**独立网页** <http://127.0.0.1:3426> 继续可用。托管插件的监听端口跟随 Magpie 插件选项 `port`，未指定时为 3426；需要自定义端口时，在 `plugins.json` 对应插件的 `options` 中设置 `{"port":12345}`。

也可以 curl 或直接改配置文件：

```bash
curl -X POST -H "Content-Type: application/json" http://127.0.0.1:3426/set/codex        # 切到 Codex CLI
curl -X POST -H "Content-Type: application/json" http://127.0.0.1:3426/set/pi           # 切到 pi
curl -X POST -H "Content-Type: application/json" http://127.0.0.1:3426/set/zcode        # 切到 ZCode 客户端
curl -X POST -H "Content-Type: application/json" http://127.0.0.1:3426/set/opencode     # 切到 opencode
curl -X POST -H "Content-Type: application/json" http://127.0.0.1:3426/set/antigravity  # 切到 Antigravity Hub
curl -X POST -H "Content-Type: application/json" http://127.0.0.1:3426/set/off          # 关闭改写
curl http://127.0.0.1:3426/state                                                        # 查看当前状态
curl -X POST http://127.0.0.1:3426/config -H "content-type: application/json" \
  -d '{"excludeProviders":["zcode"],"versions":{"codex":"0.170.0"}}'                   # 编程式改配置
```

## 内置档案

| id | User-Agent | 伴随头 |
|---|---|---|
| `codex` | `codex_cli_rs/0.164.0 (Windows 10.0.19045; x86_64) WindowsTerminal` | `originator: codex_cli_rs`、会话指纹 `x-codex-window-id`/`session-id`；responses 协议另带 `OpenAI-Beta: responses=experimental` |
| `pi` | `pi/1.7.0 (win32; node/v22.14.0; x64)` | `originator: pi`；responses 协议另带 `OpenAI-Beta: responses=experimental` |
| `zcode` | `ZCode/3.16.3 ai-sdk/anthropic/3.0.81` | `HTTP-Referer`、`X-ZCode-*` 等 |
| `opencode` | `opencode/latest/2.4.2/cli` | `HTTP-Referer: https://opencode.ai/`、`X-Title/X-Source: opencode`、v2 会话头 |
| `antigravity` | `antigravity/hub/2.26.0 (aidev_client; os_type=windows; arch=amd64)` | 无（真实 Antigravity Hub 只发 UA）；已知构建号才带 `; cl=…` |
| `off` | 不改写 | 停止改写请求头并还原默认 |

## 配置文件 `~/.config/magpie/ua-switcher.json`

```json
{
  "profile": "off",
  "excludeProviders": ["zcode"],
  "providerOverrides": {},
  "port": 3426,
  "log": "change",
  "autoVersions": true,
  "updateEveryHours": 24,
  "registry": null,
  "versions": {},
  "profiles": {}
}
```

- `autoVersions` / `updateEveryHours` / `registry`：`codex`（`@openai/codex`）的 npm 自动更新开关、间隔小时数与自定义首选 registry。
- `overwriteUserHeaders`：默认 `false`。全局切换时若供应商已手写冲突头（如自定义 `User-Agent`），保留用户原值并跳过改写；在单供应商覆盖中选择档案可显式替换并支持切回恢复。

### 网络访问说明

当 `autoVersions` 为 `true`（默认）时，插件每隔 `updateEveryHours`（默认 `24` 小时）向 `https://registry.npmjs.org`（失败回退至 `https://registry.npmmirror.com`）发起一次 `GET` 请求以获取最新 `@openai/codex` 版本。可在 `ua-switcher.json` 中设置 `"autoVersions": false` 关闭外网请求，或通过 `"registry"` 指定自定义源。

### 文件位置

插件读取的 `providers.json` 与 `ua-switcher.json`（及 `-versions.json`）保存在 magpie 配置目录（优先 `input.directory`，否则 `$XDG_CONFIG_HOME/magpie`，再否则 `~/.config/magpie`）。可通过 `UA_SWITCHER_PROVIDERS` / `UA_SWITCHER_CONFIG` 环境变量覆盖。

## 已知局限

- `chat.headers` 只能新增/覆盖头，不能删除（原生 provider 路径无此限制）。
- `zcode` 的 Start Plan 模型会整体重建请求头，本插件不对其生效。
- 只影响 magpie → 上游的请求头，不改变下游 agent → magpie 的请求。
- 网页开关只绑 `127.0.0.1`。

## License

MIT — 见 [LICENSE](LICENSE)。
