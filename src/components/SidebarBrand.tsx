/**
 * Sidebar brand mark for the new-session row: always the Grok mark + "Grok".
 */

import { memo } from "react";
import { GrokLogo } from "@/components/GrokLogo";

export const SidebarBrand = memo(function SidebarBrand() {
  // 16px matches sidebar nav item icons (IconScheduled / IconList / …).
  return (
    <>
      <GrokLogo size={16} />
      <span className="sidebar-brand-row__label">Grok</span>
    </>
  );
});
