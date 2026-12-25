# 远程控制 · IM 通信功能设计文档（GUI 配置 · 飞书 / Lark / QQ Bot / Telegram · Grok Build）

> **文档类型：** 功能设计 / 产品规格（实现前单一事实来源）  
> **状态：** Rust 进程内 Bridge（飞书 / Lark 长连接 · QQ Bot 官方 Gateway WebSocket · Telegram getUpdates 长轮询）· `/p`/`/r` 控制平面（App sessions_index）· 飞书卡片 / Telegram inline keyboard / QQ 内嵌键盘选项目会话 · **不** spawn Node/agent-connect  
> **渠道范围：** `feishu`、`lark`（共用 connector `channels::feishu`、字段 `FEISHU_FIELDS` 与扫码流程 `feishu_reg`）、`telegram`（`channels::telegram` · `TELEGRAM_FIELDS`，Bot API 长轮询，无扫码）、`qqbot`（`channels::qqbot` · `QQBOT_FIELDS`，QQ 开放平台官方机器人 Gateway，无扫码）。侧栏入口与设置页标题均使用 `settings.nav.remoteIm`（zh「远程控制」）。其余历史渠道仍未启用：加载 `~/.grok-app/remote/channels.json` 时裁剪其他渠道的实例并删除对应密钥；Host 拒绝启动未支持渠道；旧 journal / bindings 里的渠道标签仍按 `remoteImUserContent.ts` 显示。  

> **对齐：** [cc-connect](https://github.com/chenhg5/cc-connect) 已适配 IM 能力与 `config.example.toml` 字段  
> **产品：** Grok App 设置 → **远程控制** 内可视化配置；本机 Bridge × **仅 Grok Build（ACP）**  
> **IA：** 设置一级导航展示名为「远程控制」（section id 仍为 `remote_im`）；页内 tab：`im`（IM 通信，本文）· `mirror`（手机镜像，见 PR #95 / `MirrorConnectPanel`）  
> **原则：** **零 CLI 主路径** — 绑定、扫码、启停、ACL、Doctor 全部 GUI；禁止要求用户手写 TOML

### 手机镜像公网隧道

- 启动手机镜像时优先使用宿主机 `PATH` 中的 `cloudflared`。
- 若宿主机未安装 `cloudflared`，自动检测 Docker daemon，并通过官方 `cloudflare/cloudflared:latest` 镜像创建 Quick Tunnel；无需挂载 Cloudflare 凭证。
- macOS / Windows 容器通过 `host.docker.internal:<动态端口>` 访问仅监听本机的镜像主机；Linux 使用 host network，继续保持回环地址。
- App 负责容器命名、日志就绪检测和停止清理；“停止主机”或正常退出时会强制移除本次容器，异常终止产生的同前缀残留会在下次启动隧道前清理。
- 可用 `GROK_MIRROR_CLOUDFLARED_IMAGE` 覆盖镜像；`GROK_MIRROR_NO_TUNNEL=1` 仍用于仅本机测试。
- HTTP **默认只绑 `127.0.0.1`**。把链接里的回环地址换成局域网 IP **不会**让手机连上。设置 → 远程控制 → 手机镜像里显式打开「允许同一 Wi-Fi」后才绑 `0.0.0.0`，复制/二维码改用探测到的局域网 IPv4。默认关闭（token 门控仍在，但 HTTP 未加密）。也可用 `GROK_MIRROR_ALLOW_LAN=1`。

---

## 目录

1. [产品目标与边界](#1-产品目标与边界)  
2. [信息架构与页面布局](#2-信息架构与页面布局)  
3. [通用能力与全局配置 GUI](#3-通用能力与全局配置-gui)  
4. [控制平面（IM 内命令 · 与渠道无关）](#4-控制平面im-内命令--与渠道无关)  
5. [绑定与扫码 — 统一交互模式](#5-绑定与扫码--统一交互模式)  
6. [分渠道配置项 GUI 规格](#6-分渠道配置项-gui-规格)  
7. [Grok Build 对接](#7-grok-build-对接)  
8. [数据模型与落盘](#8-数据模型与落盘)  
9. [Bridge 与 App 集成](#9-bridge-与-app-集成)  
10. [安全、i18n、对话框](#10-安全i18n对话框)  
11. [附录：cc-connect 对照表](#11-附录cc-connect-对照表)

---

## 1. 产品目标与边界

### 1.1 目标

| # | 目标 |
|---|------|
| G1 | 设置 → **远程控制** → **IM 通信**：侧栏选渠道，右侧可视化绑定/配置（对齐现有 Settings 风格） |
| G2 | **飞书 / Lark、QQ Bot（官方机器人）、Telegram Bot**（见 §6），字段与行为可映射 cc-connect 对应 options |
| G3 | 扫码创建 / 粘贴凭证 / 测试连接 / 启停 Bridge **全 GUI** |
| G4 | 远程消息进入 **Grok Build ACP**；项目仅限 App 已信任项目 |
| G5 | 交互：`/p` 选项目 → 新会话；`/r` 恢复历史会话（卡片或编号菜单） |
| G6 | 中英文 i18n；无 `window.confirm`；密钥脱敏 |

### 1.2 非目标（首版）

- 多 Agent（Claude/Codex…）  
- 在 App 内做完整 IM 聊天室  
- 用户手写 / 直接编辑 `config.toml` 作为主路径  
- 公网多租户中继 SaaS  

### 1.3 与 cc-connect 的关系

| cc-connect | 本产品 |
|------------|--------|
| 手写 TOML + CLI setup | **GUI 表单 + 扫码 Modal** |
| 多 Agent type | **仅 Grok Build** |
| `/dir` 任意路径 | **禁止**；项目多选自 App `projects.json` |
| 独立 session 库为主 | **App sessions_index 为真相源** + remote binding |
| 能力矩阵 / 平台细节 | **对齐并实现** |

---

## 2. 信息架构与页面布局

### 2.1 复用现有设置页骨架

```
┌ settings-page ──────────────────────────────────────────────────┐
│ settings-page__nav（一级）     │ settings-page__content            │
│  · 返回 App                    │  settings-page__main              │
│  · 搜索                        │                                   │
│  · 个人：通用/外观/账号/归档   │  【远程 IM 时：二级布局见下】      │
│  · 系统：扩展 / 远程 IM / 运行时 / 关于                             │
└────────────────────────────────────────────────────────────────────┘
```

- 新增 `SettingsSectionId = "remote_im"`  
- 路由：`#/settings/remote_im` · `#/settings/remote_im/:channelId` · `#/settings/remote_im/:channelId/:instanceId`  
- 样式：继承 `.settings-page__*`；二级用 `.rim-layout` / `.rim-sidebar` / `.rim-panel`

### 2.2 远程 IM 二级布局（主路径）

```
┌─ rim-layout ─────────────────────────────────────────────────────┐
│ rim-sidebar (~210px)          │ rim-panel（可滚动）               │
│                               │                                   │
│ ● Bridge 总览                 │  ← 选中后右侧内容切换             │
│   飞书               ●绿      │                                   │
│   Lark               ○灰      │                                   │
│   Telegram           ○灰      │                                   │
│   QQ Bot             ○灰      │                                   │
└───────────────────────────────┴───────────────────────────────────┘
```

| 侧栏项 | 右侧展示 |
|--------|----------|
| Bridge 总览 | 运行状态、启停、总开关、全局安全、已连接摘要 |
| 某渠道 | 该渠道 **绑定表单 + ACL + 项目范围 + 交互 + Doctor + 危险区** |

渠道平铺列出（不分组），顺序来自 `CHANNEL_SCHEMAS`。

侧栏行：图标 + 名称 + **状态点**（绿连接 / 黄已配置未连 / 灰未配置 / 红错误）+ 可选实例数角标。  
交互：对齐 `.settings-page__nav-item` 的 hover / `is-active`。

### 2.3 渠道右侧面板通用结构

自上而下固定区块顺序（所有渠道一致，专有字段只在「绑定」段变化）：

1. **页头**：渠道名 · 连接方式徽章 · 状态文案 · 实例下拉 · 「添加实例」  
2. **绑定凭证**（扫码 / 粘贴分段）  
3. **连接选项**（渠道专有 advanced）  
4. **访问控制 ACL**  
5. **项目范围**  
6. **交互与展示**  
7. **诊断 Doctor**  
8. **危险区**（断开 / 删除凭证 → 应用内 Modal）

主操作按钮（页头或绑定区底部）：

- **测试连接**  
- **保存并连接**（validate → 写 secret → Bridge reload → 状态灯更新）

---

## 3. 通用能力与全局配置 GUI

### 3.1 Bridge 总览页（侧栏第一项）

| GUI 控件 | 类型 | 说明 | 默认 |
|----------|------|------|------|
| 启用远程控制 | Toggle | 关：停 Bridge、不随 App 启动 | 关（用户首次打开引导开启） |
| 运行状态 | Status badge | 运行中 / 已停止 / 错误 | — |
| 启动 / 停止 / 重启 | Button group | Attached 生命周期 | — |
| 打开日志 | Button | 应用内日志面板或 reveal 文件 | — |
| 生命周期 | Radio | 随 App 启停 / 后台常驻 | 随 App |
| 允许远程 YOLO | Toggle | 关时远程强制 ask 阶梯 | **关** |
| 默认仅响应私聊提示 | Lead text | 引导各渠道勾选 | — |
| 已连接渠道 | List | 点击跳转侧栏对应渠道 | — |
| 最近错误 | Callout | 一条可复制摘要 | — |

### 3.2 所有渠道共用的 ACL 区块

| GUI 标签 | 字段 | 控件 | 默认 | 说明 |
|----------|------|------|------|------|
| 允许的用户 | `allow_from` | Text（支持 `*` 或逗号分隔 ID） | `*` + 警告文案 | 对齐 cc-connect；说明发 `/whoami` |
| 允许的群/会话 | `allow_chat` | Text 可选 | 空=不限（或 `*`） | 群 chat_id 列表 |
| 群聊需要 @ | `require_mention` / 反义 `group_reply_all` | Checkbox | 需要 @ = true | UI：☑ 群聊需要 @机器人 |
| 仅群聊 | `group_only` | Checkbox | false | 忽略私聊 |
| 管理员 | `admin_from` | Text | 空=无特权 | 远程危险命令（默认产品关闭 `/shell`） |
| 群内共享会话 | `share_session_in_channel` | Checkbox | false | 群内所有人同一 agent 会话 |

### 3.3 项目范围（替代 cc-connect 任意 work_dir）

| GUI | 控件 | 说明 |
|-----|------|------|
| 全部已信任项目 | Radio | 默认；`/p` 列出 App 全部 trusted projects |
| 白名单 | Radio + 多选 chip | 仅勾选的 `projectId` 可被远程绑定 |

**不提供** 任意路径输入框。

### 3.4 交互与展示（共用）

| GUI | 字段 | 选项 | 默认 |
|-----|------|------|------|
| 项目/会话选择方式 | `presenter` | 自动（优先卡片）/ 强制文本菜单 | 自动 |
| 进度展示 | `progress_style` | legacy / compact / card（渠道支持才显示） | compact 或渠道默认 |
| 入站表情 | `reaction_emoji` | Text 或「无」 | 渠道默认 |
| 完成表情 | `done_emoji` | Text 或「无」 | 无 |

### 3.5 全局远程命令能力（与 App 策略）

| 能力 | 首版 | GUI 位置 |
|------|------|----------|
| `/p` `/r` `/new` `/status` `/context` `/compact` `/help` `/stop` `/whoami` `/account` `/quota` `/switch` | ✅ | 总览说明 + 帮助文案；上下文用量与压缩；账号列表含剩余额度 |
| `/model` `/mode` 远程改模型 | 二期 | 总览高级 |
| `/shell` `/cron` | 默认关 | 总览高级 + admin_from |

---

## 4. 控制平面（IM 内命令 · 与渠道无关）

| 命令 | 行为 |
|------|------|
| `/start` `/help` | 欢迎与命令帮助 |
| `/p` `/project` | 项目列表：飞书卡片 / 编号菜单（`presenter=text_only`） |
| `/p <名\|序号>` | 直接绑定项目 → **mode=new** |
| `/r` `/resume` | 当前项目历史会话列表（App sessions_index） |
| `/r <序号>` | 绑定会话 → **mode=resume** |
| `/new` | 清 session 绑定，保持项目，mode=new |
| `/status` | 项目、cwd、mode、session、chatKey |
| `/context` | 当前会话上下文用量；优先 agent 上报值，否则明确标记为 `~` 估算值 |
| `/compact [备注]` | 在当前 agent session 执行上下文压缩；结果与压缩标记同步回 App 会话 |
| `/account` `/accounts` `/quota` | 列出已保存 Grok 账号 + SuperGrok 剩余额度（`★` 为当前） |
| `/account <序号\|标签>` `/switch <n>` | 切换活动账号（写 `~/.grok/auth.json` + agent-home，软断桌面 ACP） |
| `/stop` | 中断 turn |
| `/whoami` | 平台 user id |
| `0` / 取消 | 退出编号选择模式 |

规则：

1. 选项目后直接说话 = **新 Grok 会话**（写 App index，`source=remote:<channel>`）  
2. `/r` 选定后说话 = **load agentSessionId**  
3. 未绑项目拒绝 agent turn  
4. 选择模式中数字不进 Grok  

---

## 5. 绑定与扫码 — 统一交互模式

### 5.1 绑定分段控件

```
[ 扫码创建 ]  [ 粘贴凭证 ]     ← segmented control
```

| 模式 | UI 元素 | 结果 |
|------|---------|------|
| **扫码创建** | 二维码区域 · 步骤条 · 倒计时刷新 · 「我已完成」轮询状态 | 回填 app_id/secret 到 secrets，表单只读展示脱敏 |
| **粘贴凭证** | 必填输入框（password 型）· 显示/隐藏 · 可选「从剪贴板解析 id:secret」 | 校验格式 → 保存 |

**主路径禁止** 提示用户去跑 `cc-connect feishu setup` 等命令。  
Doctor 折叠区可提供「复制调试命令」给高级用户。

### 5.2 扫码能力矩阵（GUI 是否提供扫码 Tab）

| 渠道 | 扫码创建 | 粘贴凭证 | 说明 |
|------|:------:|:--------:|------|
| 飞书 / Lark | ✅ | ✅ | 对齐 `feishu setup` / `bind`；扫码结果按 `platform` 回填域名 |
| QQ Bot (`qqbot`) | ❌ | ✅ | 粘贴 `app_id` + `app_secret`（凭证存入 `channel-secrets.json` 0600，非密选项存 `channels.json`） |
| Telegram (`telegram`) | ❌ | ✅ | 粘贴 `token`（BotFather）；可选代理用户名/密码也走密码字段 |

### 5.3 绑定流程状态机（GUI）

```
未配置 → 填写/扫码 → 测试连接(可选) → 保存并连接
       → Bridge 加载实例 → 状态灯绿
       → 失败：inline error + Doctor 建议
```

删除凭证：`GlassModal` 确认 → 清 secrets + 停该实例连接。

### 5.4 多实例

- 页头 **实例** Select：`默认` / 用户备注名  
- **添加实例**：新建空表单，备注名必填  
- 每实例独立 credentialsRef、ACL、enable  

---

## 6. 分渠道配置项 GUI 规格

下列字段与 **cc-connect `[projects.platforms.options]`** 对齐；GUI 标签用中英 i18n。

**控件图例：** `T` Text · `P` Password · `Tg` Toggle · `Cb` Checkbox · `Sel` Select · `Num` Number · `Scan` 扫码区 · `Help` 帮助链

---

### 6.1 飞书 `feishu` / Lark `lark`

| 属性 | 值 |
|------|-----|
| 连接 | WebSocket 长连接 · **无需公网** |
| 扫码 | ✅ |

#### 绑定区

| GUI 标签 | 字段 | 控件 | 必填 | 默认 |
|----------|------|------|:----:|------|
| App ID | `app_id` | T | ✅ | — |
| App Secret | `app_secret` | P | ✅ | — |
| 域名 | `domain` | Sel：飞书 `open.feishu.cn` / Lark `open.larksuite.com` / 自定义 T | | 飞书 |
| （Lark Webhook 高级）端口 | `port` | T | | 仅 webhook |
| 回调路径 | `callback_path` | T | | 仅 webhook |
| Encrypt Key | `encrypt_key` | P | | 仅 webhook |

绑定模式：扫码创建 | 粘贴（支持 `cli_xxx:secret` 一键拆分）

#### 连接与会话选项

| GUI 标签 | 字段 | 控件 | 默认 |
|----------|------|------|------|
| 启用交互卡片 | `enable_feishu_card` | Tg | true |
| 群聊需要 @ | 反义 `group_reply_all` | Cb | 需要 @ |
| 仅群聊 | `group_only` | Cb | false |
| 群内共享会话 | `share_session_in_channel` | Cb | false |
| 回复时引用用户消息 | `reply_to_trigger` | Cb | true |
| 进度样式 | `progress_style` | Sel: legacy/compact/card | legacy 或 compact |
| 入站表情 | `reaction_emoji` | T 或「无」 | OnIt |
| 完成表情 | `done_emoji` | T 或「无」 | 无 |
| 多图合批窗口 ms | `image_batch_window_ms` | Num | 500 |

`resolve_mentions` / `mention_map` are **not** shown. Host does not consume them yet; leftover option keys in saved configs are ignored (no false-promise GUI).

#### ACL / 项目 / 交互

见 §3.2–3.4。`allow_from` = open_id；`allow_chat` = 群 chat_id。

#### 设置页引导文案（步骤条，只读）

1. 开放平台创建企业自建应用  
2. 启用机器人 + 长连接 + 订阅 `im.message.receive_v1` **与** `card.action.trigger`（缺后者则 `/p` 卡片按钮无效，只能回序号）  
3. 发布版本 · 可用性  
4. 在此扫码或粘贴凭证  

---

### 6.2 QQ Bot（QQ 官方机器人）`qqbot`

| 属性 | 值 |
|------|-----|
| 连接 | QQ 开放平台官方 Gateway WebSocket（`wss://…`）+ v2 REST 发消息；**无需公网 URL** |
| 扫码 | ❌（仅粘贴凭证） |

#### 绑定与高级字段

| GUI 标签 | 字段 | 控件 | 必填 | 默认 |
|----------|------|------|:----:|------|
| App ID | `app_id` | T | ✅ | — |
| App Secret | `app_secret` | P（secret） | ✅ | — |
| Intents | `intents` | T（高级） | | 空 = 默认 `1<<25`（`GROUP_AND_C2C_EVENT`）+ `1<<26`（`INTERACTION`）+ `1<<30`（`PUBLIC_GUILD_MESSAGES`）；不订阅 `DIRECT_MESSAGE`，避免私信误投公开子频道 |
| 沙箱环境 | `sandbox` | Cb（高级） | | false |

#### 连接与运行时行为（`channels/qqbot.rs`）

- 令牌：POST `https://bots.qq.com/app/getAppAccessToken`（`appId` + `clientSecret`），进程内缓存并按 `expires_in` 提前刷新；401 自动强刷重试一次。
- 网关：GET `https://api.sgroup.qq.com/gateway`（或勾选沙箱时 `sandbox.api.sgroup.qq.com`）取 `wss://` 地址（拒绝非 `wss://`），`op 10` Hello 后 `op 2` Identify（`token: "QQBot {token}"`），按 `heartbeat_interval` 发送带最新 `s` 序号的 `op 1` 心跳；`READY` 记录 `session_id` + `s` 序号，重连时先发 `op 6` Resume 断点续传（`op 9` 失效会话时回退重新 Identify），`op 7` 触发重连，指数退避（上限 60s）。
- 入站事件：
  - `C2C_MESSAGE_CREATE`：私聊（`p2p`）；`chat_id = user:<user_openid>`，`sender_id = author.user_openid`（回退 `author.id`）。
  - `GROUP_AT_MESSAGE_CREATE` / `GROUP_MESSAGE_CREATE`：群聊（`group`）；`chat_id = group:<group_openid>`，`sender_id` 优先 `author.member_openid`，回退 `author.user_openid` / `author.id`。
  - `AT_MESSAGE_CREATE`：频道 @ 消息（路由到 `/channels/{id}/messages`）。
  - `INTERACTION_CREATE`（`type` 11/12）：内嵌键盘回调按钮，`button_data` 转成 `__card_action__:<data>` 进入卡片动作分支；`PUT /interactions/{id}` 先按 ACL 判定回执（允许 `code:0`，拒绝 `code:4`）。回复 interaction 产生的消息使用最外层事件 `id` 作为 `event_id` 字段（不使用 `msg_id`，避免 40034024），且不触发 `sender_id` 私聊回退（群回复始终回到原 `group:<group_openid>`）。
- ACL：与所有渠道一致走 `allow_from` 白名单（fail-closed）、`allow_chat`、`group_only`、`require_mention`（群事件 `GROUP_AT_MESSAGE_CREATE` 默认 `mentioned_bot=true`，全量群消息事件 `GROUP_MESSAGE_CREATE` 按群 @ 规则判定）；在连接器层就拦截未过白名单的交互按钮回调，避免引擎卡片分支绕过 ACL。
- 选择卡片：`/p`、`/r`、`/account` 默认发送 QQ 内嵌键盘（`msg_type: 2` Markdown + `keyboard.content.rows`，每行最多 5 按钮、label ≤ 10 字，`action.permission.type: 2` 允许所有人点击，`unsupport_tips` 兜底）；若无 Markdown 模板权限（HTTP 400/403）自动回退 `msg_type: 0` 纯文本编号菜单。
- 出站：`POST /v2/users/{user_openid}/messages` 与 `POST /v2/groups/{group_openid}/messages`，`msg_type: 0` 纯文本，单条按 1800 字切块，`msg_id` + 递增 `msg_seq` 做被动回复去重（互动回调回复则用 `event_id`）。媒体上传首版不支持原生 QQ 富媒体 / Telegram 附件上传：引擎仅对飞书 / Lark 提取并上传本地附件，其他渠道直接保留文本回复（不向 agent 注入附件路径约定），避免无效的上传入库链路。
- 测试连接：校验 `app_id` 形态与必填 `app_secret`，在线 mint `access_token`（`qqbot_access_token_ok`），不宣称 Gateway 已连接。
- 生命周期与 ACL 保存门控：`remote_im_save_instance` 拒绝保存 `enabled=true` 但 `allowFrom` 为空白的实例；`remote_im_test_connection` 同样拒绝空白 `allowFrom`（返回 `allow_from_required`）。

### 6.3 Telegram Bot `telegram`

| 属性 | 值 |
|------|-----|
| 连接 | Telegram Bot API `getUpdates` 长轮询（`timeout=25`）· **无需公网 / Webhook** |
| 扫码 | ❌（粘贴 @BotFather token） |

#### 绑定与高级字段

| GUI 标签 | 字段 | 控件 | 必填 | 默认 |
|----------|------|------|:----:|------|
| Bot token | `token` | P（secret） | ✅ | — |
| HTTP/SOCKS 代理 | `proxy` | T（高级） | | 空（走 App 代理） |
| 代理用户名 | `proxy_username` | T（高级） | | — |
| 代理密码 | `proxy_password` | P（secret，高级） | | — |
| 话题隔离会话 | `thread_isolation` | Cb | | false |

#### 连接与运行时行为（`channels/telegram.rs`）

- 启动时调用 `deleteWebhook`（`drop_pending_updates=false`），并用 `getMe` 获取 bot username 用于群 @ 判定；注册 `setMyCommands`（默认英文 + `zh` 中文菜单，含 `/start` `/help` `/p` `/r` `/new` `/status` `/context` `/compact` `/whoami` `/stop` `/account` `/switch` `/quota`）。
- 轮询 `getUpdates`：入站 `message` / `edited_message` 提取文本与 caption，`message_thread_id` 写入 `IncomingMessage.thread_id`；`normalize_bot_command_text` 把 `/cmd@BotName` 规范化为 `/cmd`。
- Markdown 降级仅在 Telegram 返回 HTTP 400 且描述含 `parse`（实体解析错误）时重发一次纯文本，401 / 429 / 网络错误不会盲目重发。
- 代理：实例 `options.proxy`（`http`/`https`/`socks5`/`socks5h`）覆盖 App 代理，并附加 `proxy_username`/`proxy_password`；所有 reqwest 错误一律 `without_url()`，出站日志/测试连接不回传含 token 的 URL，`channelHealth.sanitizeChannelError` 也会脱敏裸 token。
- ACL / 群 @：私聊恒视为 @ 机器人；群聊仅在消息包含**本机器人**的 `@bot_username` 或指向本机器人（或未指定 bot 后缀）的 `bot_command` 时 `mentioned_bot=true`（`bot_username` 尚未拿到时，带 `@其他Bot` 的命令仍会被严格判定，不会误放行）。`allow_from`、callback_query 按钮点击同样在连接器与引擎双重校验。`group_only`（选项或 ACL `groupOnly` / `group_only`）与 `allow_chat` 由 `outbound::chat_allowed` 统一执行，UI 只在 ACL 区渲染一个「仅群聊」开关。
- 原生交互：`callback_query` 先 `answerCallbackQuery` 消除转圈（未授权用户弹 `Not allowed.` 提示且不触发引擎），非分页动作后清理键盘防重复点击；`/p`、`/r`、`/account` 发送 inline keyboard（分页 20 项，`callback_data` ≤64 字节），翻页使用 `editMessageText` 原地刷新（失败回退新消息）。
- 线程隔离：`thread_isolation=true` 时 `SessionStore::scope_key_for` 以 `<chat_id>#t<thread_id>` 作为会话键，同一群不同话题上下文互不污染；出站 `sendMessage` / `editMessageText` 均带 `message_thread_id`。
- 测试连接：校验 token 形态（`数字:密钥`）与代理 URL，在线 `getMe` 并注册原生命令菜单（提示 `getUpdates_needs_bridge`，不冒充长轮询已在线）。

---

## 7. Grok Build 对接

| 项 | 规格 |
|----|------|
| Agent | 仅 Grok Build CLI / ACP（`--resume` + `GROK_HOME=agent-home`） |
| work_dir | 仅 App 信任项目 path。`{ allow: [] }` / 未知 scope **不**回退 `$HOME`，自由文本不 spawn，回复「没有可用项目，请 /p」 |
| 新会话 | IM 首轮后写入 `sessions_index` + `sessions/<id>/messages.json`；标题取自首条用户消息 |
| 继续 | 绑定 `agentSessionId`；每轮 append user/assistant 到 App journal |
| 恢复 | `/r` 读 `sessions_index`；`--resume` 用 `agentSessionId` |
| 侧栏同步 | 写盘后 emit `session://index_changed`，App 刷新会话列表 |
| 权限 | 受「允许远程 YOLO」总闸 |
| 渠道渲染 | 飞书 / Lark：含 Markdown 时用 interactive 卡片 `schema 2.0` markdown 元素；Telegram：`sendMessage`（Markdown 解析失败自动回退纯文本）；QQ Bot：`msg_type: 0` 纯文本 + 内嵌键盘 |
| 媒体 | 入站附件进入 AttachmentStore（`~/.grok-app/attachments/store`）：blob 按 sha256 去重，每次上传一个 UUIDv7 引用；journal 只存 `{id,name,kind,size}`，`@/绝对路径` 仅在发送时物化。预览走 `/v1/attachment/<id>` |
| 媒体额度 | 单文件 100 MB；单会话唯一 blob 总量 512 MB；每聊天每 60 秒最多下载 200 MB |
| 出站附件 | agent 回复中以独立行给出的本地绝对路径被提取、入库，再由渠道上传为原生图片/文件；成功后才写入 assistant 行引用 |
| 并发 | 复用 App maxConcurrentAgents |

远程附件细节：

- 事件里的 `image_key` / `file_key` 只是资源标识，agent 无法解析；Feishu 通过 `GET /open-apis/im/v1/messages/{message_id}/resources/{file_key}?type=image|file` 取回字节。
- 渠道适配器流式写入 `attachments/store/staging/` 并计算 sha256；engine 解析 App 会话、检查 512 MB 额度后 `commit_staged`。相同内容只保存一份 blob，重复上传生成不同的 UUID 引用。
- 支持 `image`、`file`、`audio`、`media`（视频）、`sticker` 消息，以及 `post` 富文本（含 `zh_cn` / `en_us` locale 包裹）中的 `img` / `media` 节点；同一条消息内同一 key 只下载一次，最多 16 个附件。
- 下载在每实例一个 worker 中执行，不阻塞飞书 WebSocket 心跳；`allow_from` 或群 @ 门槛不通过时不落盘。
- 新 journal 的 user/assistant 行只保存展示文本 + 附件引用；旧 `@path` 行继续可读，不再作为新数据通道。
- 出站：远程 prompt 追加一条约定，agent 把要回传的文件绝对路径单独写一行；Host 校验允许根与渠道大小后入库，再从 store 上传，成功后删除展示文本中的路径行并写入 assistant 引用。Feishu 图片 ≤10 MB、文件 ≤30 MB。
- 引用驱动 GC：只 Mark `remoteIm` 会话（含归档），24h 宽限期后删除无引用的 attachment 行，再删除没有别名的 blob；任一远程 journal 读取/解析失败时中止整次 GC，并清扫崩溃遗留的 blob 目录与 staging 文件。删除会话/rewind 后防抖合并执行，启动时最多每 24h 一次，也可调用 Host 命令 `attachments_gc`。
- 同一 turn 的入站与出站附件共用一份会话预算；失败/截断说明只进入 agent prompt，不写入 journal 的 user content。
- 用户可见的桥接文案走 `remote_im/i18n.rs`；技术错误（HTTP 状态、大小上限）保持英文细节。
- 归档不等于删除：归档会话的引用继续参与 Mark；取消归档或 Fork 不会丢失引用。
- 附件内容按原样保存，不做脱敏、转码或内容改写；store 文件 0600、目录 0700。
- 预览：`GET /v1/attachment/<id>?variant=thumb|original`，Host 内部解析 UUID，不向 WebView 暴露 store 绝对路径；缺失对象返回 404，历史加载时按缺失附件处理。
- 应用需在开放平台具备「获取单聊、群组消息」或「获取与发送单聊、群组消息」权限；未发布版本时下载会失败。

---

## 8. 数据模型与落盘

```
~/.grok-app/
  remote/
    channels.json       # 实例元数据（无明文 secret）
    bindings.json       # chatKey → project/session
    bridge.pid
    logs/bridge.log
  projects.json
  sessions_index.json
  sessions/<id>/
  secrets.json | Keychain  # credentialsRef
```

```ts
// channels.json 单实例
{
  id: string;
  channel: RemoteChannelId;
  name: string;
  enabled: boolean;
  credentialsRef: string;
  options: Record<string, unknown>; // §6 字段
  acl: { allowFrom: string; allowChat?: string; requireMention?: boolean; groupOnly?: boolean; adminFrom?: string };
  projectScope: "all_trusted" | { allow: string[] };
  presenter: "auto" | "text_only";
}
```

---

## 9. Bridge 与 App 集成

| 模式 | 默认 |
|------|------|
| Attached：App 启停 Bridge | ✅ |
| Detached：后台常驻 | 高级选项 |

IPC（localhost + token）：status / start / stop / reload channel / test connection / logs / events。

---

## 10. 安全、i18n、对话框

- Secret：遮罩、不进 git、日志 redact  
- 删除/断开/开 YOLO/后台常驻：`GlassModal` / `setAppDialog`  
- 文案：`createT` · keys 前缀 `settings.remoteIm.*` · `remoteIm.channel.<id>.*`  
- 图标：遵守 icons.md  

---

## 11. 附录：cc-connect 对照表

| cc-connect | GUI |
|------------|-----|
| `[[projects.platforms]] type=` | 侧栏渠道 + 实例 |
| `[projects.platforms.options]` | 右侧表单字段 §6 |
| `feishu setup` / `bind` | 扫码 Tab / 粘贴 Tab |
| `allow_from` / `allow_chat` | ACL 区块 |
| `share_session_in_channel` | Checkbox |
| `progress_style` | Select |
| `reaction_emoji` / `done_emoji` | Text 或无 |
| 手写 work_dir | **项目多选**（无任意路径） |
| `cc-connect start/status/doctor` | Bridge 总览按钮 |

---

## 12. 待决 / Phase 5 开放问题

| 项 | 现状 | 待决 |
|----|------|------|
| Detached 默认 | GUI 可选；默认 Attached | 是否默认后台常驻 |
| 速率限制 / 崩溃恢复 | **RIM-RESILIENCE**：看门狗指数退避重连（上限 60s）；入站回合软限速（每会话 8 / 全局 40 / 60s）诚实回复；总览 recovery 卡 + status 字段 | 可调默认值 / 出站 API 429 细粒度 |
| agent-connect 配置迁移 | CLI：`grok-remote-bridge migrate from-agent-connect` | GUI 一键导入可选 |
| 真机 Bridge | **Rust in-process**（`channels/feishu.rs` 飞书/Lark、`channels/qqbot.rs` QQ Bot、`channels/telegram.rs` Telegram） | `remote-bridge/` Node 仅作历史参考 |

---

## 修订记录

| 日期 | 说明 |
|------|------|
| 2026-07-25 | 功能设计定稿：全渠道 GUI 字段、绑定/扫码、二级侧栏布局、与 cc-connect 对齐 |
| 2026-07-25 | App 落地：Settings 二级布局 + schema 全渠道表单 + mock Bridge + `/p` `/r` 控制平面；§14 待决 |
| 2026-07-25 | **agent-connect 迁入**：`remote-bridge/` 内置；Host **永不** PATH 查找外部 agent-connect；数据目录 `~/.grok-app/remote/bridge-data` |
| 2026-07-25 | **全渠道 Rust 重写**：Host 进程内 Tokio 运行时；飞书长连接 / Telegram 长轮询 / Discord Gateway / Slack Socket Mode；无 Node 子进程 |
| 2026-07-31 | **RIM-RESILIENCE**：Bridge 崩溃恢复退避、入站软限速诚实文案、总览 recovery 状态（`resilience.ts` + Host `resilience.rs`） |
| 2026-12-18 | **收敛为飞书 / Lark**：移除其余渠道（connector、表单、扫码、卡片分支、i18n）；侧栏平铺；加载时裁剪旧渠道实例及其密钥，Host 拒绝启动；旧 journal 渠道标签保留可读 |
| 2026-12-26 | **新增 QQ Bot 官方机器人与 Telegram Bot**（§6.2 / §6.3）：Rust 连接器、内嵌键盘/inline keyboard 交互卡片、代理与话题隔离、白名单 ACL、测试连接与 16 语言 i18n；左侧主导航入口改为 `settings.nav.remoteIm`（zh「远程控制」） |

---

*实现以本文为准；字段增补时同步改 §6 与 `channelSchemas.ts`。*
