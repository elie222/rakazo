import { createHash } from "node:crypto";
import type { ExperimentCatalog } from "@autobots/contracts";
import { EXPERIMENTS } from "@autobots/contracts";

/** `runningKeys` is the deployment's `EXPERIMENTS` setting: comma-separated keys. Unknown keys are ignored. */
export function createExperiments<C extends ExperimentCatalog = typeof EXPERIMENTS>(
  runningKeys: string | undefined,
  catalog: C = EXPERIMENTS as ExperimentCatalog as C,
) {
  type Key = keyof C & string;
  const live = new Set(
    (runningKeys ?? "")
      .split(",")
      .map((key) => key.trim())
      .filter((key): key is Key => Object.hasOwn(catalog, key)),
  );
  /** The subject's variant; always the control unless the experiment is running. */
  function variant<K extends Key>(key: K, subjectId: string): C[K][number] {
    const variants: C[K] = catalog[key]!;
    if (!live.has(key)) return variants[0];
    // A stable split by subject: the same subject always gets the same variant.
    const bucket = createHash("sha256").update(`${key}:${subjectId}`).digest()[0]!;
    return variants[bucket % variants.length]!;
  }
  /** What to pass when capturing an event the test is judged on; nothing unless it is running. */
  function tags(key: Key, subjectId: string): Record<string, string> | undefined {
    return live.has(key) ? { [key]: variant(key, subjectId) } : undefined;
  }
  return { running: (key: Key) => live.has(key), variant, tags };
}

export type Experiments = ReturnType<typeof createExperiments<typeof EXPERIMENTS>>;

