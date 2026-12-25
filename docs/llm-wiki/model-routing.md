# 官方工具注入与图片原生直发（仅自定义主模型）

## 原则

| 当前会话路由 | 行为 |
|--------------|------|
| **官方 Grok 订阅**（无 provider 偏好或显式 official） | **严禁** 注入 MCP `official-aux`、侧信道 session rules、Host 预跑。使用 Grok Build **默认原生** vision / `x_*` / `web_search`，避免双轨污染。用户上传的图片同样直接作为原生 ACP `image` 块送达主模型。 |
| **自定义 / 第三方**（DeepSeek、中转等） | 开关开启且官方凭证可用时，注入 **可调用** MCP `official-aux`（含按需工具 `vision_describe`）。**用户上传的图片一律直接以原生 ACP `image` 内容块发给主模型**，Host 不再预跑识图、不剥图片 `@path`、不拦 `read_file` 读图，也不按模型名称猜「纯文本」拦截像素。 |

路由来自该会话保存的 provider，不看全局 `[models].default`；同一 App 里官方与自定义会话可以并存。

X / web **不做 Host 关键词预跑**；由 agent 通过 tools 调用 `official-aux__x_*` / `web_search`。

## 图片原生直发（所有路由、所有 `api_backend`）

### 采集与组包（Host）

1. **图片来源（仅当前回合）**：
   - `attachments`（`MessageAttachmentStored`）中的图片项：优先用 `id` 通过 AttachmentStore `materialize` 解析本地路径，回退到本地绝对 `path`；远程 `http(s)` URL 不当作本地图片读取。
   - 用户 prompt 文本中的内联 / 独占行 `@/abs/path.png`（或 `@C:\...`）图片引用。
2. **去重与顺序**：按规范化路径去重、再按 base64 内容去重，保持用户顺序；同一张图同时出现在卡片和 `@path` 里只发一份像素。
3. **支持的原生格式**：`png` / `jpg`(`jpeg`) / `gif` / `webp` / `bmp`。其他扩展名（`.txt`、目录、视频等）保持 `@path` 文本不变。非图片附件继续作为 `@path` 文本发送。
4. **ACP `session/prompt` 参数**：
   ```json
   {
     "sessionId": "...",
     "prompt": [
       { "type": "text", "text": "<清理后的文本>" },
       { "type": "image", "data": "<base64>", "mimeType": "image/png" }
     ]
   }
   ```
   - 只从文本中剔除**已成功转为 image 块**的图片 `@path` token；未成功读取的文件打 `warn` 日志并保留其 `@path` 文本兜底，整轮不因此失败。
   - 纯图片回合省略空文本块（只发 image 块，CLI 已验证接受）；有文本时 text 块始终在最前。
   - `/goal` 等斜杠命令通过 `prefix_goal_command` 放在 text 块 byte 0（CLI 已验证多块 prompt 中 text 块 byte 0 的 `/goal` 会被识别为斜杠命令）。
5. **发送路径**：
   - `AcpClient::prompt_for_blocks(session_id, blocks)` → `wire_session_prompt_blocks_params`。
   - 普通发送、队列补发、后台会话发送、错误重试等所有走 `send_message_inner` 的路径都会重新执行同一 builder，因此排队与重试不丢图。
   - Mid-turn steer（`interject_message`）通过 `interject_for_with_blocks` 发送 `_x.ai/interject`：必填 `text` 携带文本，`content` 携带 text + image 块；旧 CLI 拒绝 `content` 时自动回退纯文本。远端 IM headless `grok -p` 不经 ACP（CLI `-p` 对 `@path` 不展开图片），不在本条 ACP 直发链路上。
6. **CLI 侧序列化（已用 Grok Build 1.0.116 实测验证）**：CLI 把 ACP `image` 块存为会话资产并在上游 HTTP 请求中按 `api_backend` 原生序列化（即使 `config.toml` 未写 `vision = true` 也会发送）：

| `api_backend` | 上游端点 | 图片块形态 |
|---|---|---|
| `chat_completions` | `POST /v1/chat/completions` | `{ "type": "image_url", "image_url": { "url": "data:image/png;base64,..." } }` |
| `responses` | `POST /v1/responses` | `{ "type": "input_image", "detail": "auto", "image_url": "data:image/png;base64,..." }` |
| `messages` | `POST /v1/messages` | `{ "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "..." } }` |

CLI 自身对太小（低于最小像素阈值）或不支持解码的图片会丢弃并附 `<image_dropped_notice>`，App 不自行拦截正常尺寸图片。

### 历史与连续性（Continuity）

- **不再做 Host 预识图**：移除原 `host_vision` 工具 chip（「识别图片内容」）、`prepare_agent_prompt_for_main_detailed`、`vision_describe` Host 预跑、`describe_image_http` 侧信道，以及把图片 `@path` 改写成 `<image_description>` 的注入。历史 `host-vision` journal 行仍按原样渲染。
- **历史 bootstrap**：保留历史文本中的原始 `@image` 引用，不再把历史图片替换成 journal 缓存的 `<image_description>` 描述块。当前回合的新图片以原生像素块发送。
- **journal 对账与覆盖核验**：CLI `chat_history.jsonl` 中图片回合的 user row 形如 `[{type:"text", text:"<image_files>…</image_files>\n\n<user_query>\n…\n</user_query>"}, {type:"image", url:"data:image/…;base64,…"}]`。覆盖检查（`continuity_coverage`）从该行提取干净的 `<user_query>` 文本和 `image` 块（或 `<image_dropped_notice>`）：在原生图片分支下按文本正文匹配，并要求本轮 journal 期望的图片在 Agent 历史中有原生块 / 显式 drop notice 证据；非图片附件仍按 `@path` 路径严格匹配。
  - **重编码兼容**：Grok Build 会把超过像素阈值（约 2.2 MP，如 2400×1800 PNG）的附件重编码为 JPEG 再写入 `chat_history.jsonl`，导致字节 SHA-256 与 Host 原文件不同。Host 发送时仍记录精确 `native-img:v1:` 摘要作为快速匹配；精确摘要不符且 Agent 历史行内带有 CLI 明确写入的 `<image_compression_notice>` 时，回退到「图片数量 + 文本正文 + `@path` 兜底」校验；未重编码而字节哈希不同的行仍判 `Mismatch`，避免把错图当作同一轮。

### 自定义 `config.toml` 的 `vision` 键与 `read_file`

- Grok Build 原生识别 `[model.<id>].vision = true`（App 旧的 `app_supports_vision` 只是 App 字段，CLI 会忽略）。
- App upsert 规则：解析出的 `supports_vision` 为 true（显式 `input.supports_vision` 或活动目录行 `supportsVision`）时写 `vision = true` 与 `app_supports_vision = "true"`；其余情况（含 `supports_vision = false`）**不写 `vision = false`**；显式修改 vision 时移除旧 `vision` 键，未显式修改时保留用户手写的 `vision = true` 并清理残留的 `vision = false`，让 `vision` 保持未设置、由 CLI `/models` 能力与 ACP 原生图片块决定。generic 子段落同样只在对应模型行 / 通道允许时带 `vision = true`，`CHILD_CHANNEL_KEYS` 同步该键且不写 `false`。
- **PreToolUse hook**：自定义 + inject 开启时，`grok-app-block-native-imagine` 只拦截裸 `image_gen` / `image_edit` / `image_to_video` / `reference_to_video`（引导改调 `official-aux__*`），**不再拦截 `read_file` 读图片**，hook JSON matcher 中也移除了 `read_file` / `Read` / `NotebookRead`。
- `official_aux_session_rules_text()` 与 `scripts/official-aux-mcp.mjs` 中的 `vision_describe` 描述已改为：**按需、可选**的二次识图工具；用户上传的图片已经以原生像素送达，不需要再调 `vision_describe` 预识别。`vision_describe` MCP 工具本身保留可用。

## 产品入口

**设置 → 账户 → 拓展**：

| 控件 | 行为 |
|------|------|
| **注入官方工具能力** | `AppSettings.official_aux_inject`（默认 **开**）。只对 **自定义 provider 的会话** 生效，官方会话仍用原生工具 |
| **同时加载扩展 MCP** | `official_aux_with_user_mcp`（默认 **关**）；关时该会话只注入 `official-aux` |
| 官方 Grok 会话 | 不注入（原生 Imagine / X / vision），即使开关打开 |
| 无官方凭证 | **置灰**不可用 |

深链：`#/settings/account/extras` · anchor `settings-anchor-official-aux-inject`。

## 官方侧信道（custom only）

主会话与官方能力**进程 + GROK_HOME 隔离**：

| 路径 | `GROK_HOME` | 用途 |
|------|-------------|------|
| ACP `agent stdio` + custom main | `agent-home`（无 auth.json） | 写码 / 主 tool loop（用户图片直接原生送达此进程） |
| **Official aux** MCP | **`agent-home-official`** | 主模型按需经 MCP 调 `x_*` / `web_search` / `vision_describe`；`vision_describe` 在隔离侧信道以 headless 方式按需执行，Host **从不预跑** |

**MCP `official-aux` 工具：**

| 工具名 | 侧信道 |
|--------|--------|
| `web_search` | 官方隔离凭证 |
| `x_keyword_search` | 同上（X/推特/x上 **首选**） |
| `x_semantic_search` | 同上 |
| `x_user_search` | 同上 |
| `x_thread_fetch` | 同上 |
| `vision_describe` | 同上（可选按需调用；用户附图已原生直发，无需重复识别） |
| `image_gen` | Imagine 文生图（画图 / 出图） |
| `image_edit` | Imagine 改图 / 修图（需本地参考路径） |
| `image_to_video` | 单图 → 短视频（图生视频） |
| `reference_to_video` | 多图参考 + 文案 → 视频 |

脚本：`scripts/official-aux-mcp.mjs`（`include_str!` 写入 `agent-home-official/official-aux-mcp.mjs`，打包 App 不依赖仓库路径）。Host：`src-tauri/src/official_aux.rs`。

门闸实现：`should_inject_mcp_for_main_for_route(custom_route)` = inject 开 ∧ 凭证可用 ∧ **该会话的 provider 是自定义**。spawn 传入会话路由，不再读取全局 `[models].default`。

**Solo inject 与 Claude MCP：**  
默认 `official_aux_with_user_mcp=false` 时，spawn 设置 `GROK_CLAUDE_MCPS_ENABLED=false` / `GROK_CURSOR_MCPS_ENABLED=false`，避免把 `~/.claude.json` 里的 Playwright 等并进会话、拖慢 30s 才结束 connecting（官方-aux 本身约 10ms 即可就绪）。

**Solo inject 与 GROK_HOME `config.toml` MCP：**  
ACP `mcpServers` 省略用户 MCP **不够**。Grok CLI 仍会从 agent `config.toml` 的 `[mcp_servers.*]` 自动拉起 ChatCut 等 HTTP 服务器（AuthRequired 也进 `search_tool`）。独立模式在 spawn / 开关变更时把这些 server 写成 `enabled = false`（`official-aux` 除外）。共享模式不改写 `~/.grok`。

**规则：** custom + inject 时 `--rules` 要求 **直接** `use_tool official-aux__x_keyword_search` / `official-aux__image_gen`，禁止先 `search_tool`（会命中 ChatCut）。预热进程也带同一套 `--rules`，避免 warm-reuse 丢掉指引。

**绝不**在 custom 主路由把官方 `auth.json` 写回主 `agent-home`。

**Imagine 凭证桥接（custom + inject）：**

1. **硬拦截原生 Imagine**（两道）：  
   - CLI `--disallowed-tools image_gen,image_edit,image_to_video,reference_to_video`（**仅 headless `grok -p` 生效**；ACP `agent stdio` 常忽略）。  
   - **PreToolUse hook**（可靠）：`{agent-home}/hooks/grok-app-block-native-imagine.json`，matcher 只匹配上述 Imagine 工具并 `decision: deny`，reason 指引改走 `official-aux__*`。每次 spawn 按该会话路由写 canonical agent-home，再 seal 到进程私有 `GROK_HOME`，所以同机官方会话不会被自定义会话的 hook 影响。
2. 模型必须 `use_tool` → MCP `official-aux__image_*` / `image_to_video` / `reference_to_video`，侧信道 `GROK_HOME=agent-home-official`：  
   - 有 Settings 官方 API Key → 写入 `[model.grok-4.7] api_key`  
   - 仅 SuperGrok OIDC → 同步 `~/.grok/auth.json`，并 **去掉** 过期/错误 api_key，强制用订阅凭证  
3. **禁止** 在 API key 失败后改用 PIL/代码画图。  
4. Host 从 MCP `rawOutput.output.OkayOutput` / markdown 反引号路径提取媒体路径 → `session://generated_image` / journal attachments。模型可用原生 `read_file` 查看图片；UI 从路径挂附件。
5. 官方订阅会话：不 inject、不装 hook、不 disallowed 原生 Imagine（保持默认）；与自定义会话并存时互不影响。

## 开关与生效

- 改 `official_aux_inject` / `official_aux_with_user_mcp` → `settings_set`；下一次 spawn / 重连按新值准备，已连进程保持旧配置。
- 切到官方模型：该会话自动不注入，无需手关（门闸看该会话路由）。图片原生直发不受该开关影响，所有路由均直发。

## 相关

- 自定义提供商：`docs/llm-wiki/providers.md`
