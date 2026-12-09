import { redactSecrets, sliceWellFormed } from "@rakazo/core";

/** The longest recalled memory a run is shown, whichever provider recalled it. */
export const MAX_RECALLED_MEMORY_CHARS = 10_000;
const MAX_RECALLED_PROVENANCE_CHARS = 500;

/**
 * A recalled memory as a run may see it. Protected values are hidden in the whole text before
 * it is cut to length, so a cut can never leave part of one the hiding would not recognise.
 */
export function shownRecalledMemory<T extends { memory: string; provenance?: string }>(
  recalled: T,
  secrets: readonly string[],
): T {
  return {
    ...recalled,
    memory: sliceWellFormed(redactSecrets(recalled.memory, secrets), MAX_RECALLED_MEMORY_CHARS),
    ...(recalled.provenance && {
      provenance: sliceWellFormed(
        redactSecrets(recalled.provenance, secrets),
        MAX_RECALLED_PROVENANCE_CHARS,
      ),
    }),
  };
}
