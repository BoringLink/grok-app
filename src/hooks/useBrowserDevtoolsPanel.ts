import { useCallback, useEffect, useState } from "react";
import {
  isTauri,
  sideBrowserCall,
  sideBrowserCloseDevtools,
  sideBrowserDevtoolsOpen,
  sideBrowserOpenDevtools,
} from "@/lib/api";
import { detectAppPlatform } from "@/lib/appPlatform";
import { decodeSideBrowserResult, runtimeError } from "@/lib/sideBrowser/picker";

/** 面板开关以页面为准，工具栏只做镜像；轮询间隔与 picker 同量级但更省。 */
const SYNC_INTERVAL_MS = 1000;
const USE_NATIVE_DEVTOOLS = detectAppPlatform() === "mac";

function readPanelOpen(raw: unknown): boolean | null {
  const value = decodeSideBrowserResult(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const open = (value as Record<string, unknown>).open;
  return typeof open === "boolean" ? open : null;
}

/**
 * 页面内 DevTools 面板的开关状态。
 *
 * 面板自己带关闭按钮，Agent 也能开关它，文档导航还会把它整个销毁 —— 所以
 * 真实状态只存在于页面里。这里做两件事：工具栏点击前先问页面再发动作
 * （任何时候点一次就生效），以及在标签可见时持续把页面状态镜像回按钮。
 */
export function useBrowserDevtoolsPanel(
  label: string,
  hasPage: boolean,
  active: boolean,
  pageLoading: boolean,
) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!hasPage || !active || pageLoading || !label || !isTauri()) return;
    let cancelled = false;
    let timer = 0;
    const sync = async () => {
      try {
        if (USE_NATIVE_DEVTOOLS) {
          // macOS 使用 Chromium 原生 DevTools：状态以宿主为准。
          const nativeOpen = await sideBrowserDevtoolsOpen(label);
          if (!cancelled) setOpen(nativeOpen);
          return;
        }
        const raw = await sideBrowserCall(label, "devtools", { action: "status" });
        if (cancelled) return;
        if (runtimeError(raw)) return;
        const next = readPanelOpen(raw);
        if (next !== null) setOpen(next);
      } catch {
        // 文档导航中 eval 会失败或超时；加载结束后下一轮再同步。
      } finally {
        if (!cancelled) timer = window.setTimeout(sync, SYNC_INTERVAL_MS);
      }
    };
    void sync();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [active, hasPage, label, pageLoading]);

  /** 切换面板；返回错误信息，成功返回 null。 */
  const toggle = useCallback(async (): Promise<string | null> => {
    if (!hasPage || !label || !isTauri()) return null;
    try {
      if (USE_NATIVE_DEVTOOLS) {
        // 原生 DevTools：按宿主状态切换，用户自己关掉窗口后按钮也不会一直亮着。
        const nativeOpen = await sideBrowserDevtoolsOpen(label);
        if (nativeOpen) {
          await sideBrowserCloseDevtools(label);
          setOpen(false);
        } else {
          await sideBrowserOpenDevtools(label);
          setOpen(true);
        }
        return null;
      }
      // 先问页面真实状态：面板可能已被页面内 × 关掉，或被 Agent 打开。
      const current = readPanelOpen(
        await sideBrowserCall(label, "devtools", { action: "status" }),
      );
      const next = current !== true;
      const raw = await sideBrowserCall(label, "devtools", { action: next ? "open" : "close" });
      const error = runtimeError(raw);
      if (error) return error;
      const applied = readPanelOpen(raw);
      setOpen(applied === null ? next : applied);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }, [hasPage, label]);

  return { open, toggle };
}
