/**
 * Markdown 文件顶部 YAML frontmatter（Pattern header）的渲染面板。
 * 只负责展示：解析在 `@/lib/markdownFrontmatter`。
 */

import { useMemo } from "react";
import { createT, type Locale } from "@/i18n";
import type { MarkdownFrontmatter } from "@/lib/markdownFrontmatter";

/** 超过该长度的值改为「键在上、值在下」的堆叠布局，长描述不必挤在窄列里。 */
const STACKED_VALUE_LENGTH = 72;
/** 形如标识符的短值用等宽字体呈现，与散文型值区分开。 */
const TOKEN_VALUE_RE = /^[\w./@:+-]+$/;

function isStacked(value: string): boolean {
  return value.length > STACKED_VALUE_LENGTH;
}

function isTokenValue(value: string): boolean {
  return value.length <= 40 && TOKEN_VALUE_RE.test(value);
}

export function MarkdownFrontmatterPanel({
  frontmatter,
  locale = "en",
}: {
  frontmatter: MarkdownFrontmatter;
  locale?: Locale;
}) {
  const tr = useMemo(() => createT(locale), [locale]);
  const seen = new Map<string, number>();

  return (
    <section
      className="md-frontmatter"
      role="group"
      aria-label={tr("resources.frontmatter")}
      data-testid="md-frontmatter"
    >
      <header className="md-frontmatter__head">
        <span className="md-frontmatter__mark" aria-hidden="true">
          ---
        </span>
        <span className="md-frontmatter__label">
          {tr("resources.frontmatter")}
        </span>
      </header>
      <dl className="md-frontmatter__list">
        {frontmatter.entries.map((entry) => {
          const count = seen.get(entry.key) ?? 0;
          seen.set(entry.key, count + 1);
          const stacked =
            entry.kind === "scalar" ? isStacked(entry.value) : false;
          return (
            <div
              className={`md-frontmatter__row${stacked ? " is-stacked" : ""}`}
              key={`${entry.key}:${count}`}
              data-frontmatter-key={entry.key}
            >
              <dt className="md-frontmatter__key">{entry.key}</dt>
              <dd className="md-frontmatter__value">
                {entry.kind === "scalar" ? (
                  <span
                    className={`md-frontmatter__scalar${
                      isTokenValue(entry.value) ? " is-token" : ""
                    }`}
                  >
                    {entry.value}
                  </span>
                ) : entry.kind === "list" ? (
                  <ul className="md-frontmatter__chips">
                    {entry.items.map((item, index) => (
                      <li className="md-frontmatter__chip" key={`${item}:${index}`}>
                        {item}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <pre className="md-frontmatter__block">
                    {entry.lines.join("\n")}
                  </pre>
                )}
              </dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}
