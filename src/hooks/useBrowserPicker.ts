import { useEffect, useState } from "react";
import { isTauri, sideBrowserCall } from "@/lib/api";
import type { BrowserElementDescriptor } from "@/lib/sideBrowser/types";
import {
  browserPickerIsEnabled,
  parseBrowserElementDescriptor,
  runtimeError,
} from "@/lib/sideBrowser/picker";

export function useBrowserPicker(
  label: string,
  enabled: boolean,
  active: boolean,
  pageLoading: boolean,
) {
  const [descriptor, setDescriptor] = useState<BrowserElementDescriptor | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [installed, setInstalled] = useState(false);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4200);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (!enabled || !isTauri() || !label) {
      setInstalled(false);
      setDescriptor(null);
      return;
    }

    let cancelled = false;
    void sideBrowserCall(label, "picker", { action: "start" })
      .then((raw) => {
        if (cancelled) return;
        const error = runtimeError(raw);
        if (error) {
          setNotice(error);
          return;
        }
        setInstalled(true);
      })
      .catch((error: unknown) => {
        if (!cancelled) setNotice(String(error));
      });

    return () => {
      cancelled = true;
      setInstalled(false);
      void sideBrowserCall(label, "picker", { action: "stop" }).catch(
        () => undefined,
      );
    };
  }, [enabled, label]);

  useEffect(() => {
    if (!enabled || !active || pageLoading || !installed) return;

    let cancelled = false;
    let timer = 0;
    const poll = async () => {
      try {
        const raw = await sideBrowserCall(label, "picker", { action: "read" });
        if (!cancelled) {
          const error = runtimeError(raw);
          if (error) {
            setNotice(error);
          } else {
            setDescriptor(parseBrowserElementDescriptor(raw));
            if (browserPickerIsEnabled(raw) === false) {
              // 每次文档导航都会重建运行时；重新安装可恢复用户仍开启的 picker。
              const installResult = await sideBrowserCall(label, "picker", {
                action: "start",
              });
              const installError = runtimeError(installResult);
              if (installError && !cancelled) setNotice(installError);
            }
          }
        }
      } catch (error) {
        if (!cancelled) setNotice(String(error));
      } finally {
        if (!cancelled) timer = window.setTimeout(poll, 180);
      }
    };

    void poll();
    return () => {
      // 加载期间暂停 eval，避免导航中的宿主调用挂起或访问旧文档。
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [active, enabled, installed, label, pageLoading]);

  return {
    descriptor,
    notice,
    clearNotice: () => setNotice(null),
  };
}
