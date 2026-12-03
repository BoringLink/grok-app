/* Site copy for the two maintained marketing locales.
   English is the source; keep both catalogs in lockstep. */
(function () {
  const STRINGS = {
    en: {
      "meta.title": "Grok App — a desktop workbench for Grok Build",
      "meta.description":
        "An open-source desktop workbench for the local Grok Build CLI. Projects, parallel sessions, files, permissions, and remote IM bridges in one native window.",

      "a11y.skip": "Skip to content",
      "menu.open": "Open menu",
      "menu.close": "Close menu",
      "lang.switch": "中文 — switch to Chinese",

      "nav.workbench": "Workbench",
      "nav.files": "Files",
      "nav.bridge": "Remote IM",
      "nav.appearance": "Appearance",
      "nav.download": "Download",
      "nav.cta": "Download",
      "nav.github": "GitHub repository",

      "hero.eyebrow": "OPEN SOURCE · DESKTOP WORKBENCH FOR GROK BUILD",
      "hero.title": "Grok, with a<br>place to work.",
      "hero.lead":
        "A native desktop workbench for your local Grok Build CLI. Multi-project spaces, real-time agent streaming, and files that stay in reach.",
      "hero.cta": "Download free",
      "hero.cta.any": "Download free",
      "hero.cta.mac": "Download for macOS",
      "hero.cta.win": "Download for Windows",
      "hero.cta.linux": "Download for Linux",
      "hero.source": "View source",
      "hero.meta": "FREE · MIT LICENSED · macOS · WINDOWS · LINUX",

      "strip.platforms": "DESKTOP PLATFORMS",
      "strip.languages": "UI LANGUAGES",
      "strip.channels": "REMOTE IM CHANNELS",
      "strip.license": "OPEN SOURCE LICENSE",

      "workbench.eyebrow": "THE WORKBENCH",
      "workbench.title": "Not just a chat window.",
      "workbench.lead":
        "Grok App wraps the CLI in the surfaces a real project needs — without moving your data off your machine.",
      "workbench.c1.title": "Multi-project bench",
      "workbench.c1.body":
        "Separate spaces for separate goals. Context, files, and sessions stay isolated, so a side quest never pollutes the main line.",
      "workbench.c2.title": "Parallel sessions",
      "workbench.c2.body":
        "Run more than one agent at a time. Heavy work keeps moving while you start the next idea in another session.",
      "workbench.c3.title": "Fork any reply",
      "workbench.c3.body":
        "Branch a conversation from any assistant message. Explore a different direction without losing the thread you came from.",
      "workbench.c4.title": "Permissions under review",
      "workbench.c4.body":
        "Ask, allow once, allow for the session, or YOLO. Every tool call follows the tier you chose, and the tier stays visible.",
      "workbench.c5.title": "Files, diffs, and media",
      "workbench.c5.body":
        "Edit in place with disk sync, review changes as a visual Git diff, and preview images, video, audio, PDFs, and Office files.",
      "workbench.c6.title": "Remote IM bridge",
      "workbench.c6.body":
        "Reach the local agent from Feishu, Telegram, Discord, Slack, and more. One bridge, loopback by default, token-gated when exposed.",

      "files.eyebrow": "THE CREATION LOOP",
      "files.title": "Files stay in the conversation.",
      "files.lead":
        "Read, edit, diff, and preview without leaving the session. The workbench keeps the agent and the artifact side by side.",
      "files.p1": "CodeMirror 6 editor with instant disk sync",
      "files.p2": "Visual Git diff before anything is committed",
      "files.p3": "Images, video, audio, PDF, and Office previews",
      "files.p4": "Imagine image and video generation in the loop",

      "bridge.eyebrow": "THE BRIDGE",
      "bridge.title": "Your agent, in the chat app you already use.",
      "bridge.lead":
        "Connect the local Grok Build agent to the places your team already talks. Messages arrive in the session; replies go back to the thread.",
      "bridge.note":
        "Loopback by default. A token gates any exposed web mirror or REST endpoint.",

      "appearance.eyebrow": "APPEARANCE",
      "appearance.title": "Change the theme. Change the room.",
      "appearance.lead":
        "Themes, appearance packs, and a desktop companion that reads agent status at a glance. Shape the bench around the way you work.",
      "appearance.t1": "Noir",
      "appearance.t2": "Paper",
      "appearance.t3": "Dusk",
      "appearance.p1": "Built-in themes and community appearance packs",
      "appearance.p2": "Always-on-top desktop companion with agent status",
      "appearance.p3": "Keyboard-first navigation and shortcuts",
      "appearance.p4": "16 UI languages, locale-aware numbers and dates",

      "privacy.eyebrow": "PRIVACY",
      "privacy.title": "Local by default. Auditable by design.",
      "privacy.i1.title": "Your CLI, your machine",
      "privacy.i1.body":
        "Reasoning and tool execution run through the Grok Build CLI you installed. The app does not bundle a model backend or a proxy.",
      "privacy.i2.title": "Keys in the keychain",
      "privacy.i2.body":
        "Custom provider keys live in the OS keychain. Relay credentials stay where the operating system can protect them.",
      "privacy.i3.title": "Read the whole thing",
      "privacy.i3.body":
        "MIT licensed and developed in public. Read the diff, open an issue, or build your own binary from source.",

      "download.eyebrow": "DOWNLOAD",
      "download.title": "Put it to work.",
      "download.lead":
        "Free, open source, and native. Pick your platform — the setup wizard can install the Grok Build CLI if you do not have it yet.",
      "download.latest": "LATEST",
      "download.all": "All releases and checksums",
      "download.mac.sub": "Apple Silicon or Intel",
      "download.mac.note": "Apple Silicon and Intel are separate builds.",
      "download.win.sub": "Windows 10 and 11, 64-bit",
      "download.win.note": "The portable build runs without an installer.",
      "download.win.installer": "Installer",
      "download.win.portable": "Portable",
      "download.linux.sub": "AppImage, Debian, Fedora",
      "download.linux.note": "AppImage runs on most desktop distributions.",
      "download.linux.deb": "Debian / Ubuntu",
      "download.linux.rpm": "Fedora / RHEL",
      "download.note":
        "Unsigned local builds may show a platform warning. Every release ships SHA-256 checksums on GitHub.",

      "open.eyebrow": "OPEN SOURCE",
      "open.title": "Open, visible, still moving.",
      "open.lead":
        "The code is public and the roadmap is a conversation. Reports, patches, and appearance packs all make the next cut better.",
      "open.star": "Star on GitHub",
      "open.issues": "Open an issue",

      "footer.tagline": "A desktop workbench for the local Grok Build CLI.",
      "footer.product": "PRODUCT",
      "footer.project": "PROJECT",
      "footer.docs": "DOCS",
      "footer.releases": "Releases",
      "footer.issues": "Issues",
      "footer.contributing": "Contributing",
      "footer.readme": "README",
      "footer.changelog": "Changelog",
      "footer.license": "License",
      "footer.security": "Security",
      "footer.credit":
        'Built on the upstream <a href="https://github.com/RongleCat/grok-app" target="_blank" rel="noopener">RongleCat/grok-app</a> project with our own development and optimization. Thanks to its author and contributors.',
      "footer.disclaimer":
        "Grok App is an independent open-source project. It is not affiliated with, endorsed by, or sponsored by xAI. Grok and xAI are trademarks of their respective owners."
    },

    zh: {
      "meta.title": "Grok App — 为 Grok Build 打造的桌面工作台",
      "meta.description":
        "面向本地 Grok Build CLI 的开源桌面工作台。多项目空间、并行会话、文件与权限管理，以及远程 IM 桥接，都在一个原生窗口里。",

      "a11y.skip": "跳到主要内容",
      "menu.open": "打开菜单",
      "menu.close": "关闭菜单",
      "lang.switch": "EN — 切换到英文",

      "nav.workbench": "工作台",
      "nav.files": "文件",
      "nav.bridge": "远程 IM",
      "nav.appearance": "外观",
      "nav.download": "下载",
      "nav.cta": "下载",
      "nav.github": "GitHub 仓库",

      "hero.eyebrow": "开源 · 面向 GROK BUILD 的桌面工作台",
      "hero.title": "Grok，<br>终于有了工作台。",
      "hero.lead":
        "为本地 Grok Build CLI 打造的原生桌面工作台。多项目空间、实时 Agent 流式输出，文件始终在手边。",
      "hero.cta": "免费下载",
      "hero.cta.any": "免费下载",
      "hero.cta.mac": "下载 macOS 版",
      "hero.cta.win": "下载 Windows 版",
      "hero.cta.linux": "下载 Linux 版",
      "hero.source": "查看源码",
      "hero.meta": "免费 · MIT 许可 · macOS · WINDOWS · LINUX",

      "strip.platforms": "桌面平台",
      "strip.languages": "界面语言",
      "strip.channels": "远程 IM 渠道",
      "strip.license": "开源许可",

      "workbench.eyebrow": "工作台",
      "workbench.title": "不只是一个聊天窗口。",
      "workbench.lead":
        "Grok App 把 CLI 包进真实项目需要的界面里，数据始终留在你的机器上。",
      "workbench.c1.title": "多项目工作台",
      "workbench.c1.body":
        "不同目标，不同空间。上下文、文件与会话彼此隔离，支线任务不会污染主线。",
      "workbench.c2.title": "并行会话",
      "workbench.c2.body":
        "同时运行多个 Agent。重活继续跑，你可以先在另一个会话里开始下一个想法。",
      "workbench.c3.title": "从任意回复分叉",
      "workbench.c3.body":
        "从任意一条助手回复开启新分支。换个方向探索，原来的线索不会丢。",
      "workbench.c4.title": "权限始终可见",
      "workbench.c4.body":
        "询问、允许一次、本会话允许，或 YOLO。每次工具调用都遵循你选择的层级，层级也始终显示在界面上。",
      "workbench.c5.title": "文件、Diff 与媒体",
      "workbench.c5.body":
        "就地编辑并实时同步磁盘，用可视化 Git Diff 审阅改动，预览图片、视频、音频、PDF 与 Office 文件。",
      "workbench.c6.title": "远程 IM 桥接",
      "workbench.c6.body":
        "从飞书、Telegram、Discord、Slack 等渠道触达本地 Agent。一个桥接，默认仅回环，对外时用 Token 保护。",

      "files.eyebrow": "创作闭环",
      "files.title": "文件，留在会话里。",
      "files.lead":
        "读取、编辑、对比、预览，都不必离开会话。工作台让 Agent 与产物并排出现。",
      "files.p1": "CodeMirror 6 编辑器，改动即时同步磁盘",
      "files.p2": "提交前用可视化 Git Diff 审阅",
      "files.p3": "图片、视频、音频、PDF 与 Office 预览",
      "files.p4": "Imagine 图片与视频生成接入闭环",

      "bridge.eyebrow": "桥接",
      "bridge.title": "把 Agent 接进你常用的聊天软件。",
      "bridge.lead":
        "把本地 Grok Build Agent 接到团队日常沟通的地方。消息进入会话，回复回到原线程。",
      "bridge.note":
        "默认仅监听回环地址。对外暴露的网页镜像或 REST 端点由 Token 保护。",

      "appearance.eyebrow": "外观",
      "appearance.title": "换主题，也是换一种工作状态。",
      "appearance.lead":
        "主题、外观包，以及一眼读懂 Agent 状态的桌面伴侣。按你的工作方式塑造工作台。",
      "appearance.t1": "暗夜",
      "appearance.t2": "纸白",
      "appearance.t3": "暮色",
      "appearance.p1": "内置主题与社区外观包",
      "appearance.p2": "常驻置顶的桌面伴侣，实时显示 Agent 状态",
      "appearance.p3": "键盘优先的导航与快捷键",
      "appearance.p4": "16 种界面语言，数字与日期按地区格式化",

      "privacy.eyebrow": "隐私",
      "privacy.title": "默认留在本机，设计上可审计。",
      "privacy.i1.title": "你的 CLI，你的机器",
      "privacy.i1.body":
        "推理与工具执行都通过你安装的 Grok Build CLI 完成。应用不内置模型后端，也不做代理。",
      "privacy.i2.title": "密钥进钥匙串",
      "privacy.i2.body":
        "自定义供应商密钥保存在系统钥匙串。中转凭据留在操作系统能保护的地方。",
      "privacy.i3.title": "全部代码可读",
      "privacy.i3.body":
        "MIT 许可，公开开发。读 Diff、开 Issue，或者直接从源码构建自己的版本。",

      "download.eyebrow": "下载",
      "download.title": "现在，让它开始干活。",
      "download.lead":
        "免费、开源、原生。选择你的平台——如果还没装 Grok Build CLI，安装向导可以帮你装好。",
      "download.latest": "最新版本",
      "download.all": "全部版本与校验和",
      "download.mac.sub": "Apple Silicon 或 Intel",
      "download.mac.note": "Apple Silicon 与 Intel 使用独立构建。",
      "download.win.sub": "Windows 10 / 11，64 位",
      "download.win.note": "便携版无需安装，解压即用。",
      "download.win.installer": "安装版",
      "download.win.portable": "便携版",
      "download.linux.sub": "AppImage、Debian、Fedora",
      "download.linux.note": "AppImage 可在多数桌面发行版上直接运行。",
      "download.linux.deb": "Debian / Ubuntu",
      "download.linux.rpm": "Fedora / RHEL",
      "download.note":
        "本地未签名构建可能触发平台警告。每个版本都在 GitHub 提供 SHA-256 校验和。",

      "open.eyebrow": "开源",
      "open.title": "开放、可见、仍在生长。",
      "open.lead":
        "代码公开，路线图是一场对话。问题报告、补丁和外观包，都会让下一个版本更好。",
      "open.star": "在 GitHub 上加星",
      "open.issues": "提交 Issue",

      "footer.tagline": "为本地 Grok Build CLI 打造的桌面工作台。",
      "footer.product": "产品",
      "footer.project": "项目",
      "footer.docs": "文档",
      "footer.releases": "版本发布",
      "footer.issues": "问题反馈",
      "footer.contributing": "参与贡献",
      "footer.readme": "README",
      "footer.changelog": "更新日志",
      "footer.license": "许可证",
      "footer.security": "安全",
      "footer.credit":
        '本站基于上游 <a href="https://github.com/RongleCat/grok-app" target="_blank" rel="noopener">RongleCat/grok-app</a> 项目开发与优化，特此致谢上游作者与贡献者。',
      "footer.disclaimer":
        "Grok App 是独立的开源项目，与 xAI 无隶属、背书或赞助关系。Grok 与 xAI 是各自权利人的商标。"
    }
  };

  const STORAGE_KEY = "grok-site-lang";
  const SUPPORTED = ["en", "zh"];
  const state = { lang: "en" };

  function detectLang() {
    try {
      const stored = window.localStorage.getItem(STORAGE_KEY);
      if (SUPPORTED.includes(stored)) return stored;
    } catch (error) {
      console.warn("[site] Could not read the stored language.", error);
    }
    return /^zh\b/i.test(navigator.language || "") ? "zh" : "en";
  }

  function t(key) {
    const catalog = STRINGS[state.lang] || STRINGS.en;
    return catalog[key] != null ? catalog[key] : STRINGS.en[key] != null ? STRINGS.en[key] : key;
  }

  function applyLang(lang) {
    const next = SUPPORTED.includes(lang) ? lang : "en";
    state.lang = next;

    document.documentElement.lang = next === "zh" ? "zh-CN" : "en";
    document.title = t("meta.title");

    const description = document.querySelector('meta[name="description"]');
    if (description) description.setAttribute("content", t("meta.description"));

    document.querySelectorAll("[data-i18n]").forEach((el) => {
      el.textContent = t(el.dataset.i18n);
    });

    document.querySelectorAll("[data-i18n-html]").forEach((el) => {
      el.innerHTML = t(el.dataset.i18nHtml);
    });

    document.querySelectorAll("[data-i18n-aria]").forEach((el) => {
      el.setAttribute("aria-label", t(el.dataset.i18nAria));
    });

    const label = document.getElementById("lang-label");
    if (label) label.textContent = next === "en" ? "中文" : "EN";

    const toggle = document.getElementById("lang-toggle");
    if (toggle) toggle.setAttribute("aria-label", t("lang.switch"));

    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch (error) {
      console.warn("[site] Could not persist the language choice.", error);
    }

    document.dispatchEvent(new CustomEvent("site:langchange", { detail: { lang: next } }));
  }

  window.GrokSiteI18n = {
    t,
    apply: applyLang,
    get lang() {
      return state.lang;
    }
  };

  state.lang = detectLang();
  applyLang(state.lang);
})();
