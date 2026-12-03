# 官网（GitHub Pages）

本站是 **Grok App 的官网**，源码在本仓库 `site/`，由 `.github/workflows/pages.yml` 构建并发布到 GitHub Pages。下载按钮的契约仍以 [website-downloads.md](./website-downloads.md) 为准。

## 1. 现状

| 项 | 值 |
|----|----|
| 源码 | `site/`（纯 HTML / CSS / JS，无前端框架、无打包器） |
| 构建 | `node scripts/build-site.mjs` → `dist-site/` |
| 发布 | GitHub Actions → Pages（artifact 直传，不经过 Jekyll） |
| 仓库 | 默认 `BoringLink/grok-app`；可用 `GROK_SITE_REPO=owner/name` 覆盖 |
| 仓库说明 | [website-downloads.md](./website-downloads.md) 里的 `RongleCat/grok-app` 是上游仓库；本站按本仓库的 Release 发布。切回上游时设置 `GROK_SITE_REPO=RongleCat/grok-app`，并同步 `site/index.html` 的静态兜底链接 |
| 语言 | 英文（默认）+ 简体中文，运行时切换，互不刷新页面 |
| 域名 | 目标 `https://grok-app.com/`；**当前尚未完成域名切换** |

> 旧站 `grok-app.com` 由上游作者维护。只有当本项目的域名/DNS 控制权确认后，才按第 7 节切换。仓库代码里**不提交** `CNAME`，避免在 DNS 尚未指向 GitHub Pages 时把默认的 `*.github.io/grok-app/` 也重定向到旧站。

## 2. 设计来源

风格指导来自 **VoltAgent/awesome-design-md** 收录的 xAI 条目：

- 仓库：<https://github.com/VoltAgent/awesome-design-md>
- 文件：`design-md/x.ai/DESIGN.md`
- 直链：<https://github.com/VoltAgent/awesome-design-md/blob/main/design-md/x.ai/DESIGN.md>

`site/DESIGN.md` 是本站采用的精简契约（含来源与本地差异）。核心规则：

1. **唯一画布**：`#0a0a0a`，不提供浅色主题。
2. **文字**：Inter 400；display 用大字号 + 负字距；正文 `#dadbdf`，弱化 `#7d8187`。
3. **眉题**：Geist Mono 大写，`11px` / 字距 `0.16em`，像代码注释而不是营销标签。
4. **按钮**：全部 `9999px` 胶囊；默认透明 + 1px 半透明白描边；主 CTA 才用白底黑字。
5. **卡片**：`#191919` + 1px `#212327` 发丝线 + `8px` 圆角；**不用投影**。
6. **强调色**：`sunset #ff7a17` / `dusk #7c3aed` / `twilight #c4b5fd` / `breeze #a0c3ec` 只出现在小圆点、图标和插画，不铺大面积渐变。
7. **字体替代**：Universal Sans 专有，正文用 Inter；等宽用 Geist Mono（Google Fonts）。

## 3. 文件结构

```text
site/
  index.html          单页官网
  styles.css          token + 组件 + 响应式
  i18n.js             EN / ZH 文案与切换
  main.js             导航、滚动 reveal、平台识别、清单升级
  DESIGN.md           设计契约（含 xAI 来源）
  og.jpg              1200×630 社交预览
  favicon.svg
  404.html            自定义 404（内联样式）
  robots.txt
  sitemap.xml
  images/logo.png
scripts/build-site.mjs 构建 + 拉取 downloads.json
.github/workflows/pages.yml
```

前端不使用产品里的 `src/i18n/`。官网文案只维护 EN / ZH 两份，新增文案必须同时补 `i18n.js` 的两个 catalog，并给元素加 `data-i18n`（允许 `<br>` 的标题用 `data-i18n-html`）。

## 4. 下载按钮

1. 构建时用 `curl` 等价逻辑拉取
   `https://github.com/<repo>/releases/latest/download/downloads.json`。
2. 校验 `schemaVersion === 1`，且 `installers["mac-x64"]`、`installers["windows-x64"]` 存在。
3. 写入 `dist-site/downloads.json`；页面同源 `fetch` 后：
   - 把 `[data-download="<id>"]` 的 `href` 换成清单里的 `url`（只接受 `https://github.com/<repo>/releases/...`）；
   - 把 `[data-version]` 更新为 `v<version>`。
4. 拉取失败不阻塞发布：页面保留 `index.html` 里写死的稳定别名 URL，版本标记显示 `GitHub`。
5. 不链 `grok-desktop-latest`、`*.app.tar.gz`、`*.sig`、`latest.json`；不在浏览器里直连 Release 资产（无 CORS）。

主 CTA 按 UA 识别平台：macOS → Apple Silicon dmg（Intel 作为次入口），Windows → setup.exe，Linux → AppImage。识别不了时回退到 `#download` 区域。

## 5. 本地开发

```bash
node scripts/build-site.mjs
python3 -m http.server 4173 --directory dist-site
# http://127.0.0.1:4173/
```

改 `site/` 后重新跑 `node scripts/build-site.mjs`。直接打开 `site/index.html` 也可看布局，但 `downloads.json` 不会存在，页面走静态回退。

## 6. 部署

1. 仓库 **Settings → Pages → Build and deployment → Source** 选 **GitHub Actions**。
2. push 到 `main` 且改动命中 `site/**`、`scripts/build-site.mjs` 或 workflow 时自动部署；也可手动 `workflow_dispatch`。
3. 每天 `04:17 UTC` 定时重建一次，刷新版本徽标。
4. 首次部署地址：`https://<owner>.github.io/grok-app/`。
5. 产物里没有 `CNAME`，所以默认 Pages 地址始终可用。
6. **域名切换前**：`site/index.html` 的 `canonical`、`og:url`、`og:image` 与 `sitemap.xml` 已按最终域名 `https://grok-app.com/` 写好。此时用 `*.github.io/grok-app/` 预览，分享卡片和 SEO 归属会指向旧站；需要临时预览效果时，把这几处换成 Pages 地址，切换后再改回。

CI 的 `site` job 会做语法检查、构建和产物存在性检查。

## 7. 替换 grok-app.com（域名切换清单）

**前置条件：确认该域名与 DNS 已在本项目控制下。** 在此之前不要改 DNS，也不要在 Pages 设置里填自定义域名。

1. 在 Pages 设置里填 `grok-app.com`（或先填 `www.grok-app.com` 验证）。
2. DNS：
   - 根域 `A` → `185.199.108.153`、`185.199.109.153`、`185.199.110.153`、`185.199.111.153`
   - `www` `CNAME` → `<owner>.github.io`
   - 删除/停用指向旧站的旧记录
3. 等证书签发后开启 **Enforce HTTPS**。
4. 逐项验收：
   - `https://grok-app.com/` 返回本站；
   - 7 个安装包按钮 302 到 GitHub，不是本站吐文件；
   - `robots.txt`、`sitemap.xml`、`og.jpg` 可访问；
   - `https://www.grok-app.com/` 跳转一致；
   - 旧站的 `/skins/`、`/features/`、`/opensource/`、`/install/` 若仍被外链引用，先在 Pages 侧决定重定向或保留 404；
   - `README`、`package.json` 的 `homepage` 与 GitHub About 指向新站。
5. 回滚：删除自定义域名与 DNS 记录，Pages 默认地址仍在。

## 8. 内容与合规

- 不使用带个人账号、额度、私人对话的截图。Hero 里的界面是**示意性 HTML mockup**，不是真实截图。
- 页脚必须保留“独立开源项目、与 xAI 无隶属关系”的声明。
- 任何新增宣传点必须能在仓库或 README 找到对应能力，不写未实现的功能。
- 不把 `.dmg` / `.exe` / `.zip` / AppImage / `.deb` / `.rpm` 放进 `site/` 或 Pages 产物。
