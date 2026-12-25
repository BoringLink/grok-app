/**
 * Mounts the global Cmd/Ctrl session-number hotkey + badge listener, and
 * exports the compact numeric order badge used on sidebar and MRU rows.
 */

import { memo } from "react";
import { createT, type Locale } from "@/i18n";
import { useSessionHotkeyNav } from "@/hooks/useSessionHotkeyNav";

export const SessionHotkeyBadges = memo(function SessionHotkeyBadges() {
  useSessionHotkeyNav();
  return null;
});

export const SessionOrderBadge = memo(function SessionOrderBadge({
  slot,
  modifier,
  locale,
  className = "tree-l3__num-badge",
}: {
  slot: number;
  modifier: "meta" | "ctrl" | null;
  locale: Locale;
  className?: string;
}) {
  const tr = createT(locale);
  const label = tr("shortcuts.sessionNumberBadge", { n: String(slot) });
  const prefix = modifier === "meta" ? "⌘" : modifier === "ctrl" ? "⌃" : "";
  return (
    <span
      className={className}
      title={label}
      aria-label={label}
      data-testid="session-order-badge"
      data-slot={slot}
    >
      {prefix ? (
        <span className="tree-l3__num-badge-mod" aria-hidden="true">
          {prefix}
        </span>
      ) : null}
      <span aria-hidden="true">{slot}</span>
    </span>
  );
});
