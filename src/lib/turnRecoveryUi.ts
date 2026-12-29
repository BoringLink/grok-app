/** Host holds the failed turn and is retrying it. */
export function isHostTurnRecovering(
  session: { recovering?: boolean } | null | undefined,
): boolean {
  return session?.recovering === true;
}
