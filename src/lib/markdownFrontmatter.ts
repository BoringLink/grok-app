/**
 * Markdown 文件顶部 YAML frontmatter（Pattern header）的识别与解析。
 *
 * 识别规则刻意保守：只有文档第一行就是 `---`、存在闭合分隔线、且块内每一行
 * 都是 YAML 形态（键值、列表、注释、缩进续行）时才认定为 frontmatter，
 * 避免把文档开头的分割线 + 正文误判成元数据块。
 */

/** 块内最多扫描的行数；超过即视为普通正文。 */
const MAX_FRONTMATTER_LINES = 400;

const OPEN_DELIMITER_RE = /^---[ \t]*$/;
const CLOSE_DELIMITER_RE = /^(?:---|\.\.\.)[ \t]*$/;
const KEY_LINE_RE =
  /^([A-Za-z0-9_.-]+|"[^"\n]+"|'[^'\n]+')[ \t]*:(?:[ \t]+(.*))?$/;
const LIST_ITEM_RE = /^-[ \t]+(.*)$/;
const INLINE_LIST_RE = /^\[(.*)\]$/;
const BLOCK_SCALAR_RE = /^[|>][-+]?[ \t]*$/;

export type MarkdownFrontmatterEntry =
  | { key: string; kind: "scalar"; value: string }
  | { key: string; kind: "list"; items: string[] }
  | { key: string; kind: "block"; lines: string[] };

export type MarkdownFrontmatter = {
  /** 两条分隔线之间的 YAML 原文。 */
  raw: string;
  entries: MarkdownFrontmatterEntry[];
};

export type MarkdownFrontmatterSplit = {
  frontmatter: MarkdownFrontmatter | null;
  /** 去掉 frontmatter 之后的正文，行内容保持原样。 */
  body: string;
  /** frontmatter 占用的源码行数（含两条分隔线）。 */
  consumedLines: number;
};

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/** 块内一行是否是可接受的 YAML 形态。 */
function isYamlishLine(line: string): boolean {
  if (line.trim() === "") return true;
  if (/^\s*#/.test(line)) return true;
  if (/^[ \t]+\S/.test(line)) return true;
  if (/^\s*-[ \t]/.test(line) || line.trim() === "-") return true;
  return KEY_LINE_RE.test(line);
}

function parseEntries(raw: string): MarkdownFrontmatterEntry[] {
  const lines = raw.split("\n");
  const entries: MarkdownFrontmatterEntry[] = [];

  lines.forEach((line, index) => {
    const keyMatch = KEY_LINE_RE.exec(line);
    if (!keyMatch) return;
    const key = unquote(keyMatch[1] ?? "");
    if (!key) return;
    const inline = (keyMatch[2] ?? "").trim();

    if (BLOCK_SCALAR_RE.test(inline)) {
      const block: string[] = [];
      for (let i = index + 1; i < lines.length; i++) {
        const next = lines[i] ?? "";
        if (next.trim() !== "" && !/^[ \t]+\S/.test(next)) break;
        block.push(next.replace(/^[ \t]{1,4}/, ""));
      }
      entries.push({ key, kind: "block", lines: block });
      return;
    }

    const inlineList = INLINE_LIST_RE.exec(inline);
    if (inlineList) {
      const items = (inlineList[1] ?? "")
        .split(",")
        .map((item) => unquote(item))
        .filter((item) => item !== "");
      entries.push({ key, kind: "list", items });
      return;
    }

    if (inline !== "") {
      entries.push({ key, kind: "scalar", value: unquote(inline) });
      return;
    }

    // 值为空：收集后续缩进行或列表项。
    const nested: string[] = [];
    for (let i = index + 1; i < lines.length; i++) {
      const next = lines[i] ?? "";
      if (next.trim() === "") break;
      if (KEY_LINE_RE.test(next)) break;
      if (!/^[ \t]+\S/.test(next) && !LIST_ITEM_RE.test(next.trim())) break;
      nested.push(next);
    }
    const items = nested
      .map((item) => LIST_ITEM_RE.exec(item.trim()))
      .filter((match): match is RegExpExecArray => match !== null)
      .map((match) => unquote(match[1] ?? ""));
    if (items.length > 0 && items.length === nested.length) {
      entries.push({ key, kind: "list", items });
      return;
    }
    entries.push({
      key,
      kind: "block",
      lines: nested.map((item) => item.replace(/^[ \t]{1,2}/, "")),
    });
  });

  return entries;
}

/**
 * 拆分文档顶部的 YAML frontmatter。未命中时 `frontmatter` 为 null 且
 * `body` 与入参完全一致。
 */
export function splitMarkdownFrontmatter(
  text: string | null | undefined,
): MarkdownFrontmatterSplit {
  const source = text ?? "";
  const withoutBom = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const lines = withoutBom.split("\n");
  const first = lines[0] ?? "";
  if (!OPEN_DELIMITER_RE.test(first)) {
    return { frontmatter: null, body: source, consumedLines: 0 };
  }

  let closeIndex = -1;
  for (let i = 1; i < lines.length && i <= MAX_FRONTMATTER_LINES; i++) {
    if (CLOSE_DELIMITER_RE.test(lines[i] ?? "")) {
      closeIndex = i;
      break;
    }
  }
  if (closeIndex < 0) {
    return { frontmatter: null, body: source, consumedLines: 0 };
  }

  const rawLines = lines.slice(1, closeIndex);
  const hasKey = rawLines.some((line) => KEY_LINE_RE.test(line));
  if (!hasKey || !rawLines.every(isYamlishLine)) {
    return { frontmatter: null, body: source, consumedLines: 0 };
  }

  const raw = rawLines.join("\n");
  const body = lines.slice(closeIndex + 1).join("\n");
  return {
    frontmatter: { raw, entries: parseEntries(raw) },
    body,
    consumedLines: closeIndex + 1,
  };
}
