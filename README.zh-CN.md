# magpie-ua-switcher

切换 **[magpie](https://github.com/yetone/magpie) 发往上游的 User-Agent**（及伴随身份头）：想伪装成 Codex 选 Codex，想伪装成 Claude Code 选 Claude Code，想伪装成 pi 选 pi。一键切换，即时生效，无需重启 magpie。

English docs: [README.md](README.md)。

## 工作原理（双机制）

magpie 有两条上游请求路径，本插件各覆盖一条：

1. **原生 provider**（`providers.json` 里的 API-key 条目，如中转站，由 magpie 的 Go 侧直接发请求）：切换档案时，插件把解析出的头写进对应条目的 `headers` 字段。模型级请求头以及 `passHeaders` 明确选中的客户端请求头可能优先。头名称按大小写不敏感匹配。切回 `off` 时立即恢复覆盖前的值（前提是当前值仍与插件写入值一致，后续手工修改会保留）；插件退出/停用时的自动还原属于尽力而为（若进程超时被强杀或崩溃，exit 钩子不会执行，需切回 `off` 或手工清理）。
2. **插件宿主路径的 provider**（由其他插件声明，如 `kiro`、`cursor`、`opencode-go`、`opencode-zcode-auth`）：默认不跟随全局档案，仅在 `providerOverrides` 中显式指定该供应商时通过 `chat.headers` 钩子逐请求生效。

第三个字段：当生效档案是 `claude-code`（或 pi 的 anthropic 形态）时，插件把 Claude Code 的 `metadata.user_id` 写进 **Messages 线路 provider 的 `extraBody`**；当生效档案是 `codex` 时，插件把 Codex CLI 的 `client_metadata`（`x-codex-installation-id`、`session_id`、`thread_id`、`x-codex-window-id`）写进 **Responses 线路 provider 的 `extraBody`**，由 magpie 自己在请求发出前合进请求体。从 1.8.8 起，Claude Code 的 `user_id` 编码跟随实际生效的 User-Agent：`claude-cli/2.1.78` 及以上使用含 `device_id`、`account_uuid`、`session_id` 的 JSON 字符串；旧版本保留 `user_..._account_..._session_...` 字符串。版本钉死和按 provider 覆盖切换格式时保留同一组身份字段。设备和账号基底持久化在配置同目录，会话 UUID 在宿主重启或四小时窗口后轮换。客户端自带的 metadata 和手工配置的身份会保留。可在网页「Provider 设置」里关闭注入（配置项 `injectMetadata`）。

### Claude Code billing block（1.9.0）

如果中转站报 `official Anthropic accounts require a Claude Code billing block`，在网页的**全局身份伪装矩阵**中选择 **Claude Code**，并开启 **Claude billing 兼容（本地转发）**，同时保留 metadata 注入。新开关默认关闭（`claudeBilling: false`）。沿用原有全局档案、单供应商覆盖和排除规则，一起覆盖符合条件的原生 Anthropic 地址，包括混线供应商的 Messages 地址；其它档案的请求头切换逻辑保持原样。

开启后，最终 Anthropic 请求通过网页开关的同一本机监听端口转发，因此同时覆盖外部 `/v1/messages` 客户端（包括 Pi）、Chat 转 Anthropic 和 Magpie 原生模型测试按钮。插件根据最终发出的 Claude UA 版本添加独立 attribution block，保留调用方系统提示词、缓存标记和已有的正版 billing block。计数 token、列模型请求不注入 billing。不伪造辅助请求分类，也不要求运行正版 Claude Code 或设置其环境开关。

需要将该供应商的代理，或它继承的 Magpie 全局代理，明确设为**直连**。自定义代理、继承系统代理、单账号代理、自定义 TLS 和强制 HTTP/1 暂不支持；网页会显示原因并保留原上游地址。转发开启时插件监听器必须保持运行；停用或卸载插件前，先关闭 billing，让插件恢复其认领的原地址，后续手工改动会保留。此功能增加一次本机转发和请求体解析，单请求上限 64 MiB。1 MiB 的本机测量有波动：部分测试增加约 4–15 ms，也有低于基线的结果，不代表生产环境的固定延迟。

从 **1.9.1** 起，该兼容路径也处理 `This model does not support assistant message prefill`：仅当上游明确返回对应的 **400**，且最后一条是纯文本 assistant 消息时，保留原历史并追加一条 user `Continue.`，重试一次。成功请求不改历史，其它错误按原样返回；待执行的工具调用不重试。流式和非流式均支持，系统提示词、缓存标记、metadata 和 billing block 保持一致。被拒绝的请求会多一次上游往返。

从 **1.9.3** 起，该兼容路径还会在最终 Anthropic 线路上自动补齐缺失的 Claude Code 专属请求头（合并 `anthropic-beta`、补齐 `anthropic-version`、`anthropic-dangerous-direct-browser-access`、`X-Stainless-*`、`X-App`），解决混线供应商（或界面显示为 `openai` 协议）因头组隔离而漏发 Anthropic 请求头的问题，同时不向 OpenAI / Responses 线路泄露。

严格中转站仍可能验证其它系统提示词、会话或请求特征。[issue #3](https://github.com/x1051445024/magpie-ua-switcher/issues/3) 的报告者已确认 1.9.0 模型测试及 Pi 初始请求正常；新增 prefill 修复通过了隔离真实 Magpie 测试，实际中转站的长会话仍待复测。

### Codex 多账号隔离（1.9.7）

部分 Codex 中转站（`codex_access_restricted`）会按 `x-codex-installation-id` 及会话/线程 ID 绑定或风控账号；若多个账号共用同一套全局安装 ID 与会话指纹，第二个账号可能被上游拒为 `403 codex_access_restricted`。

- **多供应商方式（默认即生效，无需本地转发）**：从 1.9.7 起，当 `codex` 档案生效时，每个 Responses 线路供应商都会结合本地持久化种子（`sessionIds`）与自身的 `key`（无 `key` 时按 `provider:<id>`）确定性派生独立的一套 `x-codex-installation-id`、`session-id`、`thread-id`、`x-codex-window-id` 及 `extraBody.client_metadata`。新建第二个供应商（或更换供应商 `key`）会自动获得独立 Codex 身份。
- **单供应商多 Key 池（`codexIdentity: true`）**：如果同一个供应商下配置了多把 Key（Magpie `keys[]` 轮询），静态写入 `providers.json` 的 `headers` / `extraBody` 无法在每次请求时随 Key 变化。此时在网页中开启 **Codex 多账号身份隔离（本地转发）**（`codexIdentity: true`，默认关闭），并确保该供应商代理为**直连**（网络条件与 `claudeBilling` 一致）。本机转发层（`/_ua_codex/<token>/...`）会读取每次请求的 `Authorization: Bearer` / `x-api-key`，按实际发出的 Key 动态重写独立 `x-codex-installation-id`、`session-id`、`thread-id`、`x-codex-window-id`、每次轮换的 `x-client-request-id`，以及 `/responses` 请求体中插件托管的 `extraBody.client_metadata`（保留外部/手写 `client_metadata`，关闭 `injectMetadata` 时不注入）；自 1.9.10 起，当上游因未配置 `-max` 档位价格返回 `503 codex_model_price_not_configured` 或显式 `400`/`422` 拒绝 `max` 推理强度时，还会自动将 `reasoning.effort` / `reasoning_effort` 从 `"max"` 降级为 `"xhigh"` 并轮换新的 `x-client-request-id` 单次重试（不修改 `model`，正常请求或非匹配错误原样透传）。

1.8.0 之前这个字段来自 **gateway 钩子**（`hooks.mjs`，由 `package.json` 的 `magpie.hooks` 声明），钩子已删除。在小内存机器上装旧版本会撑爆内存：只要声明了这个钩子，magpie 就会把**每一个** agent 请求体——完整历史、系统提示词、工具定义——通过 RPC 复制进 Bun 插件宿主，在宿主里再深拷贝一份，并为防篡改校验重新序列化，哪怕钩子最后对这个请求什么都没改。换到 `extraBody` 后这条路径完全消失。详见 [CHANGELOG](CHANGELOG.md) 1.8.0。

换到这条便宜路径有三个边界，其中第一条相对 1.7.0 是**真实损失**：

- **由 auth 插件承载的 provider 不在覆盖范围内。** magpie 只在"该 provider 是从 `providers.json` 构造、且没有登录账号"（以及 ChatGPT 登录账号）时读取 `extraBody`；由 `opencode-*-auth` 之类插件承载的 provider 带着登录账号，magpie 会直接忽略这个字段——插件也写不进去，因为那条条目本身没有端点。旧钩子能覆盖它们，因为它判的是客户端协议和模型名前缀，而不是 provider 条目。所以如果您的 Claude Code 专用中转站是通过 auth 插件添加的，1.8.0 会给它换头、但不会带 `user_id`。
- **`baseAPI` 为 Gemini 的 provider 不写**，因为 `generateContent` 会拒绝它没有对应字段的顶层名。
- **混线 provider 会在所有线路上带上这个字段。** 它的 Claude 模型不经转换直接打到 anthropic 端点，而 magpie 的 `extraBody` 是扁平的，所以该 provider 的 Chat/Responses 请求也会带 `metadata`；插件在日志里提示一次。完全没有 Messages 通路的 provider 不会被写入。

**已实测**：对一个不带该字段就回 `403 claude_code_required` 的中转站，经 magpie 走真实服务路径、档案已应用时返回 `200`；把 `injectMetadata` 关掉（请求头保持不变）后，站点重新索要 `metadata.user_id`。自查方法：`curl http://127.0.0.1:3426/state` 看 `metadata.providers`（插件到底给哪几个 provider 写了），再到 magpie 的 Routing 里确认那次请求确实由这个 provider 服务——**模型名要带 `providerID/modelID` 前缀**，裸模型名会被路由到 magpie 挑的任意一家，测不出目标站的行为。

协议自适应：按 provider/模型的 SDK 包或 providers.json 的 wire 字段识别 anthropic / openai(responses) 协议，anthropic 专属头（anthropic-beta、X-Stainless-* 等）只发给 anthropic 协议请求，OpenAI-Beta 等只发给 responses 请求。

版本解析优先级：**内置默认 < 本机 Antigravity 安装（仅 antigravity 键）< npm 抓取 < 手动钉死**。`antigravity` 从本机安装的 `app.asar` 根 `package.json` 读取（与运行中 language server 的 `--override_ide_version` 同值），没有公开 npm 包。

版本自动更新：`codex`（`@openai/codex`）、`claude-code`（`@anthropic-ai/claude-code`）、`pi`（`@earendil-works/pi-ai`）、`piClaude`（从 `@earendil-works/pi-ai` tarball 中的 `dist/api/anthropic-messages.js` 提取，失败回退内置）与 `opencode`（`@opencode/cli`）在插件加载时后台查 npm（npmjs 优先、npmmirror 兜底，可配 `registry` 再加一个），有变化就写缓存并立即重写 providers.json 里的 UA；缓存 24 小时内不重复查（`updateEveryHours` 调）。`aiSdk`、`zcode` 不自动更新——`aiSdk` 是 ZCode 内部捆绑的依赖，npm 最新值反而会拼出真实客户端不存在的组合；`zcode` 没有公开 npm 包。手动钉版本永远优先：`"versions": {"codex": "0.170.0"}`。网页上有「检查更新」按钮，也可以 `curl -X POST http://127.0.0.1:3426/versions/refresh`，`curl http://127.0.0.1:3426/versions` 查看当前各版本来源（builtin / fetched / pinned）。

## 安装

```bash
magpie plugin add github:你的用户名/magpie-ua-switcher   # git 直装
magpie plugin add ./magpie-ua-switcher                  # 或本地路径
```

`plugin add` 会通知运行中的 magpie 重载插件宿主，无需重启应用。端口处理自愈：冲突时若已有健康的本插件实例在服务则让位给它，否则重试绑定 30 秒；此后请求钩子每分钟自检重绑，直到端口有人接管。

**开发调试**：本目录就是 git 仓库。改代码 → push → `magpie plugin update`，magpie 的托管安装即更新。注意它没有单插件形式：spec 参数会被忽略，所有插件一起更新（`internal/cli/plugins_cli.go` 的 `case "update", "upgrade":` 直接调 `plugin.Update(ctx)`）；该命令结尾会 `Restart()` 插件宿主（`internal/plugin/store.go`），所以不必重启 magpie。

## 切换方式（网页可编辑一切）

**Magpie 内置页（1.9.1）**：更新插件后，在 Magpie 侧栏打开 **身份伪装 / UA Switcher**。Docker 用户通过已有的 Magpie 网页即可加载和保存，使用 Magpie 的服务代理，无需额外映射 3426 端口或为控制页另开隧道。内置页与独立网页使用同一份配置，沿用全局档案、单供应商覆盖与排除规则。连接失败会显示断开并禁用尚未加载的编辑项；点击刷新可重新连接。

**独立网页** <http://127.0.0.1:3426> 继续可用。托管插件的监听端口跟随 Magpie 插件选项 `port`，未指定时为 3426；需要自定义端口时，在 `plugins.json` 对应插件的 `options` 中设置 `{"port":12345}`。旧 `ua-switcher.json` 的端口会与内置页的服务端口同步。点卡片切换档案之外，两种入口都能编辑以下内容（保存即热生效，写入同一个配置文件）：

- **版本钉死**：每个客户端版本一个输入框，留空跟随自动更新，填入版本号即钉死
- **排除列表**：chip 式增删不改写的 provider
- **按 provider 覆盖**：每个 provider 一个下拉（跟随全局 / 关闭 / 任一档案）
- **自定义档案**：新增 / 编辑 / 删除（UA + 通用、anthropic、openai 三组头，每行「键: 值」）；双形态（`forms`）档案为防编辑降级，网页只读、仍走配置文件
- **页面字号**：滑块或数值（12–24px）固定字号，重置则恢复随窗口自适应；偏好存在浏览器本地（localStorage），不动配置文件
- **改动何时生效**：档案卡片、排除列表、按 provider 覆盖都是**一改即存**；版本钉死与自定义档案仍要点各自的保存按钮，但你写的内容会先记成草稿——区块标题旁标「有未保存草稿」，页面每 3 秒的自动刷新不会抹掉它，带着草稿关标签页会先拦一次

也可以 curl 或直接改配置文件（热生效）：

```bash
curl -X POST -H "Content-Type: application/json" http://127.0.0.1:3426/set/codex        # 切到 Codex CLI
curl -X POST -H "Content-Type: application/json" http://127.0.0.1:3426/set/claude-code  # 切到 Claude Code
curl -X POST -H "Content-Type: application/json" http://127.0.0.1:3426/set/pi           # 切到 pi（按协议自动双形态）
curl -X POST -H "Content-Type: application/json" http://127.0.0.1:3426/set/zcode        # 切到 ZCode 客户端
curl -X POST -H "Content-Type: application/json" http://127.0.0.1:3426/set/opencode     # 切到 opencode（OpenCode v2 CLI UA + 会话头）
curl -X POST -H "Content-Type: application/json" http://127.0.0.1:3426/set/antigravity  # 切到 Antigravity Hub
curl -X POST -H "Content-Type: application/json" http://127.0.0.1:3426/set/off          # 关闭改写（停止改写头与元数据，请求仍经过插件与中间件）
curl http://127.0.0.1:3426/state                                                        # 查看当前状态
curl -X POST http://127.0.0.1:3426/config -H "content-type: application/json" \
  -d '{"excludeProviders":["zcode"],"versions":{"codex":"0.170.0"}}'                   # 编程式改配置
```

3. **直接改配置文件** `~/.config/magpie/ua-switcher.json`（magpie Docker 镜像里是 `/config/magpie/ua-switcher.json`，见[文件位置](#文件位置)；下一次请求经过网关时生效）。

## 内置档案

codex/pi 的 UA 系统段按当前机器动态生成（与真实客户端行为一致）；版本号见上方「版本自动更新」，下表数字为示例（当前内置值）。

| id | User-Agent | 伴随头 |
|---|---|---|
| `codex` | `codex_cli_rs/0.174.0 (Windows 10.0.19045; x86_64) WindowsTerminal` | `originator: codex_cli_rs`、`version`、`x-codex-installation-id`、`x-codex-window-id`（`<uuid>:0`）、`session-id`、`thread-id`、`x-client-request-id`（按供应商/Key 确定性派生）；responses 协议另带 `OpenAI-Beta: responses=experimental` 与 `extraBody.client_metadata` |
| `claude-code` | `claude-cli/2.1.310 (external, cli)` | `X-App: cli`；anthropic 协议另带 `anthropic-version`、`anthropic-beta: claude-code-20250219,…`、`X-Stainless-*` 全套 |
| `pi` | anthropic 端点 `claude-cli/2.1.322`；responses/默认端点 `pi/1.7.0 (win32; node/v22.14.0; x64)` | 与真实 `@earendil-works/pi-ai` 行为一致，按协议自动切换（`piClaude` 自动同步自 `anthropic-messages.js`） |
| `zcode` | `ZCode/3.16.3 ai-sdk/anthropic/3.0.81` | `HTTP-Referer`、`X-ZCode-*` 等 |
| `opencode` | `opencode/latest/2.4.2/cli` | `HTTP-Referer: https://opencode.ai/`、`X-Title/X-Source: opencode`、v2 会话头 `x-opencode-session-id`/`x-opencode-session`/`x-opencode-client`/`X-Session-Id`/`x-session-affinity`（`ses_<64hex>`，持久化以跨宿主重载保持稳定） |
| `antigravity` | `antigravity/hub/2.26.0 (aidev_client; os_type=windows; arch=amd64)` | 无（真实 Antigravity Hub 只发 UA）；已知构建号才带 `; cl=…` |
| `off` | 不改写 | 停止改写请求头与身份元数据并还原默认，但请求仍会经过本插件与 `schema.middleware.mjs`；若不想经过请到 Magpie 插件管理停用本插件 |

## 配置文件（`ua-switcher.json`）

```json
{
  "profile": "off",
  "excludeProviders": ["zcode"],
  "providerOverrides": {},
  "port": 3426,
  "log": "change",
  "selfcheck": false,
  "autoVersions": true,
  "updateEveryHours": 24,
  "registry": null,
  "versions": {},
  "profiles": {}
}
```

- `profile`：全局当前档案（网页/curl 改的就是它）。
- `excludeProviders`：不改写的 provider 列表。默认排除 `zcode`——Z.ai 上游要求 ZCode 客户端身份（免费 Start Plan 非此身份返回 405）。
- `providerOverrides`：按 provider 覆盖，如 `{"newapi": "codex"}`。
- `overwriteUserHeaders`：默认 `false`。全局切换时若供应商已手写冲突头（如自定义 `User-Agent`），保留用户原值并跳过改写；在单供应商覆盖中选择档案可显式替换并支持切回恢复。
- `port`：网页监听端口。托管插件从 Magpie 插件 `options.port` 同步，未指定时为 3426；改插件选项后需重载。独立运行时使用本字段。
- `log`：`change` | `always` | `off`。
- `selfcheck`：自检模式，见下。
- `autoVersions` / `updateEveryHours` / `registry`：npm 版本自动更新的开关、查询间隔（小时）、额外的首选 registry。
- `versions`：手动钉版本，如 `{"codex": "0.170.0"}`，优先级最高。
- `injectMetadata`：默认 true。为 Claude Code 档案的 Messages provider 写 `metadata.user_id`，以及为 Codex 档案的 Responses provider 写 `client_metadata`（providers.json 的 `extraBody`）；关掉即把插件写过的那份撤掉，不碰其它。
- `claudeBilling`：默认 false。为支持的原生 Claude Messages 供应商开启最终请求的本机转发；网页显示生效供应商和不支持的网络设置。
- `codexIdentity`：默认 false。为支持的原生 Codex Responses 供应商开启按 Key 隔离的本机转发（需直连代理），使同供应商多 Key 请求各自拥有独立的 `x-codex-installation-id`、会话/线程/窗口 ID、`x-client-request-id` 与 `client_metadata`，并在遇到 `503 codex_model_price_not_configured` 或显式拒绝 `max` 推理档位时自动降级为 `xhigh` 单次重试。
- `profiles`：自定义档案，合并覆盖同名内置。单形态 `{ "label", "ua", "headers": {"any","anthropic","openai"} }`；双形态 `forms: { anthropic, openai, default }`。
- `applied` / `appliedHeaders` / `appliedMeta` / `appliedBilling` / `appliedCodex`：插件内部记账，保存 providers.json 的原始/写入请求头、metadata 和转发地址；勿手工编辑，也勿在保留新版供应商配置时回写旧版记账数据。
- `sessionIds`：内部 Codex（`codex`、`codexInstallation`，同时作为按供应商/Key 派生的本地种子）和 opencode（`opencode`）会话/安装标识，持久化后宿主重载不会重新生成请求头或元数据并触发反复重载。

### 网络访问说明

当 `autoVersions` 为 `true`（默认）时，插件每隔 `updateEveryHours`（默认 `24` 小时）向 `https://registry.npmjs.org`（失败回退至 `https://registry.npmmirror.com`）发起 `GET` 请求，获取 `@openai/codex`、`@anthropic-ai/claude-code`、`@earendil-works/pi-ai` 与 `@opencode/cli` 的最新版本。可在 `ua-switcher.json` 中设置 `"autoVersions": false` 关闭外网请求，或通过 `"registry"` 指定自定义源。

### 文件位置

插件读取的 `providers.json`、自己的 `ua-switcher.json`（以及 `-versions` / `-userid` 两个附属文件）都放在 magpie 自己使用的目录：优先用 magpie 传给插件的目录（含便携版），否则在 `$XDG_CONFIG_HOME` 为绝对路径时用 `$XDG_CONFIG_HOME/magpie`，再否则用 `~/.config/magpie`。magpie 官方 Docker 镜像里是 `/config/magpie`（镜像设置了 `XDG_CONFIG_HOME=/config`、`HOME=/config/home`）。旧版本留在 `~/.config/magpie` 的文件会自动复制过来一次。网页和 `/state`（`providersPath`、`providersError`）会显示实际读取的 `providers.json` 及读不到的原因。

如需指定别的位置，在 magpie 的运行环境里设置（容器用 `docker run -e …`）：

- `UA_SWITCHER_PROVIDERS`：要读取并改写的 `providers.json`。
- `UA_SWITCHER_CONFIG`：插件自己的 `ua-switcher.json`。

## 自检（验证改写真的到达上游）

```bash
# 1. 配置 "selfcheck": true 后重载：
magpie plugin add /path/to/magpie-ua-switcher
# 2. 起回显服务器（用 magpie 自带 Bun）：
magpie-bun.exe /path/to/magpie-ua-switcher/echoserver.mjs
# 3. 切到任一档案，向网关发测试请求：
curl -X POST http://127.0.0.1:3425/v1/messages -H "Authorization: Bearer magpie" \
  -H "Content-Type: application/json" \
  -d '{"model":"ua-echo/test","max_tokens":16,"messages":[{"role":"user","content":"hi"}]}'
#    （预期 502 "unexpected reply"——响应格式故意不匹配；关键是请求已到达回显服务器）
# 4. 查看回显到的请求头：cat /path/to/magpie-ua-switcher/ua-echo-last.json
# 5. 验证完把 "selfcheck" 改回 false 并重载
```

单元测试：`magpie-bun.exe selftest.mjs`（330 项断言：各档案 × 各协议、排除列表、按 provider 覆盖、版本钉、asar 版本读取、`/config` 校验、原生缓存通知与并发切换、背压下的 RPC 帧完整性、请求头恢复与旧版仅键名记账迁移、宿主重载后的稳定会话标识、providers.json 写入、新旧 Claude 身份编码与归属识别、extraBody 注入，以及「不得声明任何 gateway 钩子」的守卫）。

## 已知局限

- `chat.headers` 只能新增/覆盖头，不能删除（原生 provider 路径无此限制）。
- zcode 的 Start Plan（`-Trial`/gift 模型）路径会整体重建请求头，本插件对其 UA 不生效（也不应生效）。
- opencode：真实客户端只在 OpenRouter 等少数官方 provider 上发 `X-Title`/`HTTP-Referer`/`X-Source`，连自定义 baseURL 时只带会话头；本插件为便于中转站识别而全量发送，属有意偏差。
- antigravity：`cl=` 只在已知构建号（2.23.0/2.23.1/2.24.0）出现，未知版本省略而非冒充；中转站若校验构建号，可手动钉版本并扩展 CL 表。
- 只影响 magpie → 上游的请求头；不改变下游 agent → magpie 的请求。
- 网页开关只绑 `127.0.0.1`。
- 在 magpie 界面里编辑 provider 后，以界面保存的内容为准（插件下次切换时重写自己的键）。
- 1.8.0 起，显式声明 `baseAPI: "anthropic"` 的 provider 即使同时存了 `responses` URL，也仍按 anthropic 头组发送——**只改了这一种情形**，其余 provider 的头分组与之前完全一致。`metadata.user_id` 的判据比头的判据宽：有 anthropic 端点的 provider 会写，即使它的头仍走另一组。
- 您自己写的、或改过的 `extraBody.metadata` 不会被覆盖也不会被删除：插件只认领仍带本机 base id（`ua-switcher-userid.json` 里那个）的字段，从别的机器抄来的真实 `user_id` 即使账本里记着这个 provider 也不会被动。
- `metadata.user_id` 需要 **magpie v0.1.1191 及以上**：那是第一个读取 provider `extraBody` 的版本（commit `863af7a`，#1604）。低于它，字段写得进去但被静默忽略。magpie 桌面版会在配置目录留一个 `last-version`，插件读到且确认过旧时会在日志里警告；无头的 `magpie web` 没有这个文件，此时插件不作任何猜测，本行文档就是唯一提示。

## License

MIT — 见 [LICENSE](LICENSE)。

## 工具 schema 诊断（可选）

1.8.0 起诊断挪进了中间件——原先是网关钩子把这些项写进 `ua-switcher-tools.json`，而那个钩子本身就是内存放大的来源，已删除。开启方式是设置插件 options（不是 `ua-switcher.json`，因为 moejs 沙箱读不了文件）：

```bash
magpie plugin options ua-switcher '{"diagnose":true}'
```

或在 magpie 的 Plugins › Installed 里点这个插件的 Options 按钮。开启后，带工具的请求会检查一次工具定义，把 Anthropic 会拒绝的项（顶层 `oneOf`/`allOf`/`anyOf`，或缺少顶层 `type`）按工具名与形状写进 magpie 的日志，同一形状只记一次。只读，不改请求。关掉：`magpie plugin options ua-switcher off`。

Anthropic 的 Messages API 不接受工具 `input_schema` 顶层的 `oneOf`/`allOf`/`anyOf`；有些 MCP 工具用 zod 的 `.refine()` 表达互斥参数，转成 JSON Schema 后正好落在顶层，于是只有真 Anthropic 端会报 `input_schema does not support oneOf, allOf, or anyOf at the top level`，而 GLM 等兼容层不校验。用这个诊断能直接定位是哪个工具。

## 工具 schema 兼容层（gateway middleware）

`schema.middleware.mjs` 经 `package.json` 的 `magpie.middleware` 由 magpie 主进程加载（moejs，非插件宿主），对 **anthropic 协议**的请求清洗每个工具 `input_schema` 的**顶层**：

- 删除顶层 `oneOf` / `allOf` / `anyOf`（真 Anthropic 端点会拒绝；GLM 等兼容层不校验，所以此前只在 Claude 线路暴露）
- 顶层缺 `type` 补 `"object"`，缺 `properties` 补 `{}`
- `required` 里引用了不存在属性的名字会被剔除

嵌套的 `oneOf` 是合法的，保持原样；不需要清洗的请求原样转发（字节不变）。若某个工具 schema 本身就只有一个 union，会把各分支的 `properties` 合并成对象。

**关闭**：moejs 沙箱读不到配置文件，因此没有网页开关，用选项关闭：

```bash
magpie plugin options github:x1051445024/magpie-ua-switcher '{"disable":true}'
```

关闭后需 `plugin off` / `plugin on`（或重启 magpie）才进已加载的 middleware。

## 致谢与贡献者 / Acknowledgements

感谢以下社区贡献者的杰出工作与代码贡献：
- [@bearchild233](https://github.com/bearchild233) (Yu Xiaoxiang)：提交 [PR #1](https://github.com/x1051445024/magpie-ua-switcher/pull/1)，系统定位并修复了 Docker、XDG 与便携版环境下的配置路径决议机制、文件权限与软链接保持，以及端口看门狗自愈支持。
- 再次感谢 [@bearchild233](https://github.com/bearchild233)：报告了 `magpie-bun` 在内存受限的 Docker 容器里被 OOM 强杀，并附上了内核日志与根因分析。1.8.0 移除网关钩子、把 `metadata.user_id` 改寄 magpie 原生 `extraBody`，正是基于这份报告。

