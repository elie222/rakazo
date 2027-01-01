import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Value } from "tla-ts";
import { check } from "tla-ts";

type ModelState = Record<string, Value>;
export type Step = { target: bigint; action: string; state: ModelState };

export function field(value: Value | undefined, key: string | number) {
  assert(
    typeof value === "object" && value.kind === "Function" && value.domain.includes(key),
    `Missing TLA+ field ${key}`,
  );
  return value.range[value.domain.indexOf(key)]!;
}

export function modelFiles(name: string) {
  const read = (ext: string) =>
    readFileSync(
      new URL(`../../../../scripts/formal-models/${name}.${ext}`, import.meta.url),
      "utf8",
    );
  return { source: read("tla"), config: read("cfg") };
}

// Replay safety properties only. The formal-models workflow checks full bounds and fairness.
export async function modelGraph(name: string, bounds: Record<string, string> = {}) {
  const files = modelFiles(name);
  let config = files.config;
  for (const [key, value] of Object.entries(bounds)) {
    const pattern = new RegExp(`^  ${key} = .+$`, "m");
    assert.match(config, pattern);
    config = config.replace(pattern, `  ${key} = ${value}`);
  }
  const starts: Step[] = [];
  const edges = new Map<bigint, Step[]>();
  const result = await check({
    source: files.source,
    config,
    livenessCheck: "off",
    stateGraph: {
      addInitialState(initial) {
        starts.push({
          target: initial.fingerprint,
          action: "Init",
          state: initial.getAlias() ?? initial.getRecord(),
        });
      },
      addStep(from, to, action) {
        assert(action);
        const outgoing = edges.get(from.fingerprint) ?? [];
        // Multiple true disjuncts can produce the same labeled edge.
        if (
          outgoing.some(
            (edge) => edge.action === action.signature && edge.target === to.fingerprint,
          )
        )
          return;
        outgoing.push({
          target: to.fingerprint,
          action: action.signature,
          state: to.getAlias() ?? to.getRecord(),
        });
        edges.set(from.fingerprint, outgoing);
      },
    },
  });
  assert.equal(
    result.status,
    "success",
    `${name}: ${result.violation?.name ?? result.failure?.message ?? result.status}`,
  );
  function initial(matches: (state: ModelState) => boolean = () => true) {
    const selected = starts.filter((step) => matches(step.state));
    assert.equal(selected.length, 1, `${name}: expected one initial state`);
    return selected[0]!;
  }
  function next(step: Step) {
    return edges.get(step.target) ?? [];
  }
  function follow(step: Step, ...actions: string[]) {
    for (const action of actions) {
      const choices = next(step).filter((edge) => edge.action === action);
      assert.equal(choices.length, 1, `${name}: expected one ${action} after ${step.action}`);
      step = choices[0]!;
    }
    return step;
  }
  return { initial, next, follow };
}
