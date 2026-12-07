/**
 * 回归护栏：输入框的 Markdown 渲染必须与聊天消息（`.chat-md`）对齐。
 *
 * 修掉的两个既有缺陷：
 * 1. Tailwind preflight（`node_modules/tailwindcss/preflight.css` 的
 *    `ol, ul, menu { list-style: none }`）清掉了全站列表标记，之后无人恢复，
 *    聊天消息与输入框都没有项目符号，`.chat-md li::marker` 也成了死规则。
 * 2. 旧 contenteditable 时代的 `.composer__input b/strong/i/em/a { inherit
 *    !important }` 压制规则让粗体、斜体、删除线、链接在 Markdown 档里渲染成
 *    普通文本。ADR 0004 双实现并存后这条防御**只保留给内置档**（那块自研
 *    contenteditable 仍需防任意 HTML），选择器必须带 `:not(.ProseMirror)`。
 *
 * 这些是样式层不变量，组件测试断言不到；沿用仓库既有的 CSS guard 范式
 * （见 composerColumn.guard.test.ts）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const styles = join(__dirname, "../styles");
const read = (name: string) => readFileSync(join(styles, name), "utf8");

const chatPart3 = read("chat.part3.css");
const chatPart2 = read("chat.part2.css");
const modalsPart1 = read("modals.part1.css");
const composerPart6 = read("composer.part6.css");
const settingsPart6 = read("settings.part6.css");
const lobeChat = readFileSync(
  join(__dirname, "../components/lobe-chat/lobe-chat.part1b.css"),
  "utf8",
);

/** 取出第一条匹配 `rules[0]` 的规则体，便于逐条断言声明。 */
function ruleBody(css: string, pattern: RegExp): string | undefined {
  return css.match(pattern)?.[1];
}

describe("composer markdown alignment", () => {
  it("只对内置档剥掉落进来的 rich HTML，Markdown 档不受影响", () => {
    // Arrange / Act —— 内置档仍是自研 contenteditable，落进来的任意 HTML 必须剥掉
    // 视觉样式（上游行为）；Markdown 档由 ProseMirror schema 约束，不需要这条防御，
    // 且它在那档有害：会把粗斜体/删除线/链接压成纯文本、把 chip 底色按掉。
    const rules =
      chatPart3.match(
        /\.composer__input[^{]*\{[^}]*font-weight:\s*inherit\s*!important[^}]*\}/g,
      ) ?? [];

    // Assert
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) {
      expect(rule).toMatch(/:not\(\.ProseMirror\)/);
    }
    // font-style / text-decoration 也一并剥离，否则斜体与链接下划线仍会漏进来
    expect(chatPart3).toMatch(/font-style:\s*inherit\s*!important/);
    expect(chatPart3).toMatch(/text-decoration:\s*none\s*!important/);
  });

  it("restores list markers for chat, preview and composer from one rule set", () => {
    // Arrange / Act / Assert — 同一个 preflight 根因，三个作用域一次补齐
    expect(settingsPart6).toMatch(
      /\.chat-md ul,\s*\n\.md-body ul,\s*\n\.composer__input ul\s*\{\s*list-style:\s*disc/s,
    );
    expect(settingsPart6).toMatch(
      /\.chat-md ol,\s*\n\.md-body ol,\s*\n\.composer__input ol\s*\{\s*list-style:\s*decimal/s,
    );
    // 嵌套层级不能回落到浏览器默认（那会让子项和父项长得一样）
    expect(settingsPart6).toMatch(/ul ul[\s\S]{0,160}?list-style:\s*circle/);
    expect(settingsPart6).toMatch(/ol ol[\s\S]{0,160}?list-style:\s*lower-alpha/);
    expect(settingsPart6).toMatch(/ol ol ol[\s\S]{0,160}?list-style:\s*lower-roman/);
  });

  it("renders composer text emphasis the way chat does", () => {
    // Arrange / Act
    const strong = ruleBody(composerPart6, /\.composer__input strong\s*\{([\s\S]*?)\}/);
    const headings = ruleBody(
      composerPart6,
      /\.composer__input h1,\s*\n\.composer__input h2,\s*\n\.composer__input h3\s*\{([\s\S]*?)\}/,
    );

    // Assert — 聊天侧 strong/标题都是 600，不是浏览器默认的 bolder(700)
    expect(strong).toMatch(/font-weight:\s*600/);
    expect(headings).toMatch(/font-weight:\s*600/);
    // h2 与聊天侧一致（1.12em）
    expect(composerPart6).toMatch(
      /\.composer__input h2\s*\{\s*font-size:\s*1\.12em/s,
    );
  });

  it("renders composer links like .chat-md__link but keeps a text cursor", () => {
    // Arrange / Act
    const link = ruleBody(composerPart6, /\.composer__input a\s*\{([\s\S]*?)\}/);

    // Assert — 点击应定位光标，不该把鼠标变成手型或直接开浏览器
    expect(link).toMatch(/color:\s*var\(--accent\)/);
    expect(link).toMatch(/text-decoration:\s*none/);
    expect(link).toMatch(/cursor:\s*text/);
  });

  it("代码块有语言栏，且只显示语言（不带复制按钮）", () => {
    // Arrange / Act
    const lang = ruleBody(
      composerPart6,
      /\.composer__input pre\[data-language\]::before\s*\{([\s\S]*?)\}/,
    );

    // Assert —— 文案来自节点属性装饰器，不能写死；样式对齐聊天侧 .chat-code__lang
    expect(lang).toMatch(/content:\s*attr\(data-language\)/);
    expect(lang).toMatch(/text-transform:\s*lowercase/);
    expect(lang).toMatch(/color:\s*var\(--text-tertiary\)/);
    // 输入框不搬聊天侧的复制按钮
    expect(composerPart6).not.toMatch(/\.composer__input[^{]*__btn/);
  });

  it("renders composer code in the chat palette", () => {
    // Arrange / Act
    const pre = ruleBody(composerPart6, /\.composer__input pre\s*\{([\s\S]*?)\}/);
    const inline = ruleBody(composerPart6, /\.composer__input code\s*\{([\s\S]*?)\}/);
    const preCode = ruleBody(
      composerPart6,
      /\.composer__input pre code\s*\{([\s\S]*?)\}/,
    );

    // Assert — 代码块与聊天侧同一套底色/描边/圆角/字号；行内代码底色必须是共享 token
    // （聊天侧曾用半透明浮层、输入框用近黑实心，两边观感不同）
    expect(pre).toMatch(/background:\s*var\(--md-code-bg/);
    expect(pre).toMatch(/border:\s*1px solid var\(--md-code-border/);
    expect(pre).toMatch(/color:\s*var\(--md-code-fg/);
    expect(pre).toMatch(/border-radius:\s*10px/);
    expect(pre).toMatch(/font-size:\s*var\(--code-fs/);
    expect(pre).toMatch(/line-height:\s*1\.55/);
    expect(inline).toMatch(/background:\s*var\(--md-inline-code-bg/);
    expect(inline).toMatch(/border-radius:\s*6px/);
    // 代码块内的 code 不能叠上行内代码的底色/描边/圆角
    expect(preCode).toMatch(/background:\s*transparent/);
    expect(preCode).toMatch(/border:\s*0/);
    expect(preCode).toMatch(/border-radius:\s*0/);
    // 未定义的 token 不能再回到输入框的 Markdown 规则里
    expect(composerPart6).not.toMatch(/--bg-tertiary/);
  });

  it("keeps one shared fenced-code surface for chat and composer", () => {
    // Arrange / Act —— 聊天与输入框的代码块必须引用同一组 token，否则发送前后
    // 同一段围栏代码会换一套底色 / 字幕条。
    const lobeChat1 = readFileSync(
      join(__dirname, "../components/lobe-chat/lobe-chat.part1.css"),
      "utf8",
    );
    const lang = ruleBody(
      composerPart6,
      /\.composer__input pre\[data-language\]::before\s*\{([\s\S]*?)\}/,
    );

    // Assert
    expect(lobeChat1).toMatch(/--chat-code-bg:\s*var\(--md-code-bg/);
    expect(lobeChat1).toMatch(/--chat-code-bar:\s*var\(\s*\n?\s*--md-code-bar/);
    expect(lobeChat1).toMatch(/--chat-code-border:\s*var\(--md-code-border/);
    expect(lang).toMatch(/background:\s*color-mix/);
    expect(lang).toMatch(/var\(--md-code-bar/);
    expect(lang).toMatch(/border-bottom:\s*1px solid var\(--md-code-border/);
    expect(lang).toMatch(/min-height:\s*24px/);
  });

  it("keeps one shared inline-code background token for both surfaces", () => {
    // Arrange / Act — 聊天侧与输入框必须引用同一个定义，否则会各写一份字面量而漂移
    const lobeChat1 = readFileSync(
      join(__dirname, "../components/lobe-chat/lobe-chat.part1.css"),
      "utf8",
    );

    // Assert
    expect(lobeChat1).toMatch(/--chat-inline-code-bg:\s*var\(--md-inline-code-bg/);
    expect(composerPart6).toMatch(/var\(--md-inline-code-bg/);
  });

  it("内置档的 placeholder 仍是浮层，不会被正文顶掉", () => {
    // Arrange / Act —— 曾经的事故：给 TipTap 加 wrapper 规则时整块替换掉了上游的
    // `.composer-editor__placeholder`，placeholder 失去绝对定位，变成占一行的正文。
    const ph = ruleBody(modalsPart1, /\.composer-editor__placeholder\s*\{([\s\S]*?)\}/);

    // Assert
    expect(ph).toMatch(/position:\s*absolute/);
    expect(ph).toMatch(/pointer-events:\s*none/);
    expect(modalsPart1).toMatch(
      /\.composer-editor-wrap\s*>\s*\.composer__input\s*\{[\s\S]*?position:\s*relative/,
    );
  });

  it("引用 chip 两处共用一份外观：蓝底蓝字 + 圆角矩形", () => {
    // Arrange / Act —— 聊天消息与输入框共用 `.file-path-card`；输入框只允许补交互
    // 差异，不能再写一套自己的底色/字色（否则两处会各自漂移）。
    const chip = ruleBody(chatPart3, /\.file-path-card\s*\{([\s\S]*?)\}/);
    const editorBase = ruleBody(
      composerPart6,
      /\.composer__input \.file-path-card--editor\s*\{([\s\S]*?)\}/,
    );

    // Assert —— 底色/描边与字色是同一支蓝（字色即加底色前的那支蓝）
    expect(chip).toMatch(/border-radius:\s*6px/);
    expect(chip).toMatch(/background:\s*color-mix\(in srgb, var\(--chat-link/);
    expect(chip).toMatch(
      /border:\s*1px solid color-mix\(in srgb, var\(--chat-link/,
    );
    expect(chip).toMatch(/color:\s*var\(--chat-link, var\(--accent\)\)/);
    // 高度对齐行内代码 chip：继承 1.65 行高会让圆角矩形高出约 5px
    expect(chip).toMatch(/line-height:\s*1\.3/);
    expect(editorBase).not.toMatch(/background:|color:|border-radius:/);
    // 点它=定位光标，悬停不该退回链接语义（下划线）；底色加深用同一蓝
    expect(composerPart6).toMatch(
      /\.file-path-card--editor:hover\s*\{[^}]*background:\s*color-mix\(in srgb, var\(--chat-link/,
    );
    expect(composerPart6).toMatch(
      /\.file-path-card--editor \.file-path-card__main:hover[\s\S]{0,160}?text-decoration:\s*none/,
    );
  });

  it("路径 chip 与行内代码共用 flex 盒模型（同高度锚点 / 字体 / 字号）", () => {
    // Arrange / Act —— 两个胶囊都是原子行内盒，内部基线分别来自文字和按钮，
    // 用 `baseline` 对齐会差 3px；统一成 inline-flex + 同一 `min-height` 后，
    // 高度由 min-height 决定（与字体度量无关），再按盒中心（middle）统一对齐。
    const chip = ruleBody(chatPart3, /\.file-path-card\s*\{([\s\S]*?)\}/) ?? "";
    const chipMain =
      ruleBody(chatPart3, /\.file-path-card__main\s*\{([\s\S]*?)\}/) ?? "";
    const icon =
      ruleBody(chatPart3, /\.file-path-card__icon\s*\{([\s\S]*?)\}/) ?? "";

    // Assert —— 同一套 flex 盒模型：高度、锚点、字体、字号、留白都由同一组数值决定
    expect(chip).toMatch(/display:\s*inline-flex/);
    expect(chip).toMatch(/align-items:\s*center/);
    expect(chip).toMatch(/box-sizing:\s*border-box/);
    expect(chip).toMatch(/min-height:\s*1\.6em/);
    expect(chip).toMatch(/padding:\s*0 0\.5em/);
    expect(chip).toMatch(/font-family:\s*var\(--chat-mono/);
    expect(chip).toMatch(/font-size:\s*0\.9em/);
    expect(chip).toMatch(/white-space:\s*nowrap/);
    expect(chip).toMatch(/vertical-align:\s*middle/);
    expect(chip).toMatch(/top:\s*-0\.1em/);
    // 内部一行 flex：图标与标签的间距走 gap，不再靠图标 margin / vertical-align
    expect(chipMain).toMatch(/display:\s*inline-flex/);
    expect(chipMain).toMatch(/align-items:\s*center/);
    expect(chipMain).toMatch(/gap:\s*0\.28em/);
    expect(chipMain).toMatch(/min-width:\s*0/);
    expect(icon).toMatch(/flex:\s*none/);
    expect(icon).not.toMatch(/vertical-align:/);
    // 胶囊内部不换行：内容超长时由 `__name` 截断，胶囊始终单行
    expect(chip).toMatch(/overflow:\s*hidden/);
    const name =
      ruleBody(chatPart3, /^\.file-path-card__name\s*\{([\s\S]*?)\}/m) ?? "";
    expect(name).toMatch(/display:\s*block/);
    expect(name).toMatch(/text-overflow:\s*ellipsis/);
    expect(name).toMatch(/white-space:\s*nowrap/);
  });

  it("技能 chip 的标签落在正文基线上（不是被图标基线拖偏）", () => {
    // Arrange / Act —— 与路径 chip 同一个根因：内联 flex 盒的基线来自第一个
    // flex 项（图标），标签文字读起来和同行正文不在一条中线。
    const chip = ruleBody(modalsPart1, /\.skill-chip\s*\{([\s\S]*?)\}/) ?? "";
    // 匹配行首的基础规则；`.skill-chip--sm .skill-chip__name` 是缩进的选择器，
    // 不能把它的 vertical-align 覆盖当成基础规则。
    const name =
      [...modalsPart1.matchAll(/^\.skill-chip__name\s*\{([\s\S]*?)\}/gm)]
        .map((m) => m[1])
        .find((body) => body.includes("vertical-align")) ?? "";
    const icon =
      ruleBody(modalsPart1, /\.skill-chip__icon,\s*\n\.skill-chip__glyph\s*\{([\s\S]*?)\}/) ??
      "";
    const chatMain =
      ruleBody(chatPart2, /\.skill-chip__chat-main\s*\{([\s\S]*?)\}/) ?? "";

    // Assert —— 胶囊按行内块排版，标签与图标回到行内流；图标靠 vertical-align
    // 落到文字中线，不再决定胶囊基线。
    expect(chip).toMatch(/display:\s*inline-block/);
    expect(chip).not.toMatch(/display:\s*inline-flex/);
    expect(chip).toMatch(/vertical-align:\s*baseline/);
    expect(name).toMatch(/display:\s*inline-block/);
    expect(name).toMatch(/vertical-align:\s*-0\.42em/);
    expect(name).toMatch(/text-overflow:\s*ellipsis/);
    expect(modalsPart1).toMatch(
      /\.skill-chip--sm \.skill-chip__name\s*\{\s*vertical-align:\s*-0\.33em/,
    );
    expect(icon).toMatch(/display:\s*inline-block/);
    expect(icon).toMatch(/vertical-align:\s*-0\.15em/);
    expect(chatMain).toMatch(/display:\s*inline(;|\s)/);
    expect(chatMain).not.toMatch(/display:\s*inline-flex/);
  });

  it("输入框里的长路径仍在 chip 内截断（不撑爆一行）", () => {
    // Arrange / Act —— 胶囊本身是 inline-flex，负责与正文对齐；`__name` 是内层
    // flex 里的块级项，只需要 `min-width: 0` + overflow/ellipsis 做截断，
    // 不再需要 inline-block 的基线补偿。
    const editorCard =
      ruleBody(
        composerPart6,
        /\.composer__input \.file-path-card--editor\s*\{([\s\S]*?)\}/,
      ) ?? "";
    const editorName =
      ruleBody(
        composerPart6,
        /\.composer__input \.file-path-card--editor \.file-path-card__name\s*\{([\s\S]*?)\}/,
      ) ?? "";

    // Assert —— 胶囊宽度封顶，标签在压缩后显示省略号
    expect(editorCard).toMatch(/max-width:\s*100%/);
    expect(editorCard).toMatch(/overflow:\s*hidden/);
    expect(editorName).toMatch(/display:\s*block/);
    expect(editorName).not.toMatch(/vertical-align:/);
    expect(editorName).toMatch(/max-width:\s*24ch/);
    expect(editorName).toMatch(/overflow:\s*hidden/);
    expect(editorName).toMatch(/text-overflow:\s*ellipsis/);
    expect(editorName).toMatch(/white-space:\s*nowrap/);
  });

  it("行内代码 chip 两处与路径 chip 共用同一组高度 / 留白", () => {
    // Arrange / Act —— 聊天、输入框、路径 chip 三处都是 inline-flex，高度由同一个
    // `min-height` 决定，所以任意正文字号下两个胶囊都严格同高（见 chat.part3.css
    // 的 `.file-path-card`）。
    const chatCode =
      ruleBody(lobeChat, /\.chat-md__inline-code,\s*\n\.chat-md :not\(pre\) > code\s*\{([\s\S]*?)\}/) ??
      "";
    const composerCode =
      ruleBody(composerPart6, /\.composer__input code\s*\{([\s\S]*?)\}/) ?? "";
    const chatChip = ruleBody(chatPart3, /\.file-path-card\s*\{([\s\S]*?)\}/) ?? "";

    // Assert —— 三处同一套盒模型数值，且都不在内部换行
    for (const rule of [chatCode, composerCode, chatChip]) {
      expect(rule).toMatch(/display:\s*inline-flex/);
      expect(rule).toMatch(/box-sizing:\s*border-box/);
      expect(rule).toMatch(/min-height:\s*1\.6em/);
      expect(rule).toMatch(/padding:\s*0 0\.5em/);
      expect(rule).toMatch(/line-height:\s*1\.3/);
      expect(rule).toMatch(/vertical-align:\s*middle/);
      expect(rule).toMatch(/top:\s*-0\.1em/);
      expect(rule).toMatch(/font-size:\s*0\.9em/);
      expect(rule).toMatch(/white-space:\s*nowrap/);
    }
    // 聊天侧超长代码由内部 body 省略号截断；输入框由胶囊自身裁剪
    const chatBody =
      ruleBody(lobeChat, /\.chat-md__inline-code-body\s*\{([\s\S]*?)\}/) ?? "";
    expect(chatBody).toMatch(/text-overflow:\s*ellipsis/);
    expect(chatBody).toMatch(/white-space:\s*nowrap/);
    expect(composerCode).toMatch(/overflow:\s*hidden/);
  });

  it("keeps the composer divider visible on purpose", () => {
    // Arrange / Act
    const hr = ruleBody(composerPart6, /\.composer__input hr\s*\{([\s\S]*?)\}/);

    // Assert — 聊天侧故意 display:none，输入框必须让用户看见自己敲的 `---`；
    // 这是本 Issue 唯一一处有意的不对齐，别当 bug 改掉。
    expect(hr).toMatch(/border-top:\s*1px solid var\(--border-strong\)/);
    expect(hr).not.toMatch(/display:\s*none/);
  });
});
