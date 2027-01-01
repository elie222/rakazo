import type { SpaceChangeKind } from "@rakazo/contracts";

/**
 * Procedures that change what a Space change kind covers in the actor's Space, signalled once they
 * return. Work outside a request (runs starting and ending, a bot's own routine edits) signals
 * where it commits.
 */
const SPACE_CHANGE_PROCEDURES: Record<string, readonly SpaceChangeKind[]> = {
  "artifacts.create": ["artifacts"],
  "artifacts.markUp": ["artifacts"],
  "artifacts.remove": ["artifacts"],
  "artifacts.removeMany": ["artifacts"],
  "routines.create": ["routines"],
  "routines.update": ["routines"],
  "routines.remove": ["routines"],
  "routines.testRun": ["runs"],
  "routines.runFromPage": ["runs"],
  // These can queue a run.
  "threads.sendWithRoutines": ["runs"],
  "threads.react": ["runs"],
  "threads.setPin": ["messagePins"],
  "threads.addCartItem": ["cart"],
  "threads.clearCart": ["cart"],
  "threads.clear": ["messagePins", "cart"],
  "threads.followUp": ["runs"],
  "skills.testRun": ["runs"],
  // The Dashboard lists the unanswered card these close.
  "onboarding.choose": ["runs"],
  "onboarding.dismissFocus": ["runs"],
  // Activity leaves out archived bots.
  "bots.distribute": ["runs", "routines", "artifacts", "memory"],
  "bots.setAccess": ["runs", "routines", "artifacts", "memory"],
  "bots.restore": ["runs", "routines"],
  "bots.remove": ["runs", "routines"],
};

export function spaceChangesFor(path: readonly string[]): readonly SpaceChangeKind[] {
  return SPACE_CHANGE_PROCEDURES[path.join(".")] ?? [];
}
