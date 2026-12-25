/**
 * Pure model for the Env panel computer selector: Local computer vs SSH hosts
 * from `ssh_list_hosts`. No DOM / Tauri side effects.
 */

import type { SshHost, SshListResult } from "@/lib/api/ssh";
import type { MessageKey } from "@/i18n";

export type EnvComputerTarget =
  | { kind: "local" }
  | { kind: "ssh"; alias: string; path: string };

export type EnvComputerHostRow = {
  host: SshHost;
  meta: string;
  active: boolean;
};

export function normalizeSshAlias(alias: string | null | undefined): string {
  return (alias || "").trim();
}

export function formatSshHostMeta(
  host: Pick<SshHost, "user" | "hostname" | "port">,
): string {
  const parts: string[] = [];
  const user = (host.user || "").trim();
  if (user) parts.push(user);
  const hostname = (host.hostname || "").trim();
  if (hostname && hostname !== user) parts.push(hostname);
  if (typeof host.port === "number" && host.port > 0 && host.port !== 22) {
    parts.push(`:${host.port}`);
  }
  return parts.join(" · ");
}

export function sshHostRows(
  hosts: readonly SshHost[],
  activeAlias: string | null | undefined,
  activePath: string | null | undefined,
): EnvComputerHostRow[] {
  const currentAlias = normalizeSshAlias(activeAlias);
  const currentPath = (activePath || "").trim();
  const seen = new Set<string>();
  const out: EnvComputerHostRow[] = [];
  for (const host of hosts) {
    const alias = (host?.alias || "").trim();
    if (!alias || seen.has(alias)) continue;
    seen.add(alias);
    out.push({
      host: { ...host, alias },
      meta: formatSshHostMeta(host),
      active: !!currentAlias && currentAlias === alias && !!currentPath,
    });
  }
  return out;
}

export type EnvComputerNotice =
  | { kind: "sshMissing" }
  | { kind: "configMissing"; path: string }
  | { kind: "empty" };

export function envComputerNotice(
  result: SshListResult | null,
  hostCount: number,
): EnvComputerNotice | null {
  if (!result || hostCount > 0) return null;
  if (!result.sshFound) return { kind: "sshMissing" };
  if (!result.configExists) {
    return { kind: "configMissing", path: result.configPath || "~/.ssh/config" };
  }
  return { kind: "empty" };
}

export function envComputerSwitchErrorKey(
  err: unknown,
): { key: MessageKey; vars?: Record<string, string> } {
  const raw =
    err instanceof Error ? err.message : typeof err === "string" ? err : String(err ?? "");
  const lower = raw.toLowerCase();
  if (lower.includes("session_move_busy")) return { key: "side.env.computerBusy" };
  if (lower.includes("session_move_untrusted")) return { key: "side.env.computerUntrusted" };
  if (lower.includes("session_move_path_missing")) {
    return { key: "side.env.computerPathMissing" };
  }
  if (lower.includes("desktop-only")) return { key: "side.env.computerHostOnly" };
  return { key: "side.env.computerSwitchError", vars: { reason: raw || "?" } };
}
