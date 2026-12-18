/**
 * `@` 落刀（ADR 0003）。纯函数 + 注入的假依赖，覆盖：插引用 chip、
 * 不可 token 化时回退附件。
 */
import { describe, expect, it, vi } from "vitest";
import { applyAtFileToComposer } from "@/lib/composerAtApply";
import type { Attachment } from "@/lib/attachments";

function ctx(over: Partial<Parameters<typeof applyAtFileToComposer>[0]> = {}) {
  const base = {
    entry: { path: "src/app/main.ts", name: "main.ts", isDir: false },
    live: { present: true, start: 3, end: 5 },
    editorEl: () => null,
    clearAtState: vi.fn(),
    setAttachments: vi.fn((next: (prev: Attachment[]) => Attachment[]) =>
      next([]),
    ),
    insertRefAtom: vi.fn(() => true),
    removeQueryRange: vi.fn(() => true),
    focus: vi.fn(),
  };
  return { ctx: { ...base, ...over } };
}

describe("applyAtFileToComposer", () => {
  it("把区间换成引用 chip（文档位置）", () => {
    const { ctx: c } = ctx();
    applyAtFileToComposer(c);

    expect(c.clearAtState).toHaveBeenCalled();
    expect(c.insertRefAtom).toHaveBeenCalledWith(null, {
      from: 3,
      to: 5,
      kind: "file",
      value: "src/app/main.ts",
    });
    expect(c.setAttachments).not.toHaveBeenCalled();
  });

  it("目录引用落成 dir 类型", () => {
    const { ctx: c } = ctx({
      entry: { path: "src/hooks", name: "hooks", isDir: true },
    });
    applyAtFileToComposer(c);

    expect(c.insertRefAtom).toHaveBeenCalledWith(
      null,
      expect.objectContaining({ kind: "dir" }),
    );
  });

  it("路径不可 token 化时删区间并回退附件", () => {
    const { ctx: c } = ctx({
      entry: { path: "bad\npath.ts", name: "bad.ts", isDir: false },
    });
    applyAtFileToComposer(c);

    expect(c.removeQueryRange).toHaveBeenCalledWith(null, { from: 3, to: 5 });
    expect(c.setAttachments).toHaveBeenCalled();
    expect(c.insertRefAtom).not.toHaveBeenCalled();
  });

  it("区间失效（live 为空）时不删区间，仍插入引用", () => {
    const { ctx: c } = ctx({ live: { present: false, start: 0, end: 0 } });
    applyAtFileToComposer(c);

    expect(c.removeQueryRange).not.toHaveBeenCalled();
    expect(c.insertRefAtom).toHaveBeenCalledWith(
      null,
      expect.objectContaining({ from: null, to: null }),
    );
  });
});
