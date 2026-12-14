import type { ComputerMode } from "@autobots/contracts";
import { t } from "@lingui/core/macro";

/** The computer a bot works on: its own, or the Space's Team Computer. */
export function computerLabel(mode: ComputerMode | undefined, name: string) {
  return mode === "dedicated" ? t`${name}’s computer` : t`Team Computer`;
}
