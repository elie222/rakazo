import { MAX_POINT_SOURCES } from "@rakazo/contracts";
import { withAbort } from "@rakazo/core";
import type { Point } from "./point-geometry.js";
import { contains, sameFrame } from "./point-geometry.js";
import type { HitOutcome, PickTarget } from "./point-target.js";

export function createPointSession(deps: {
  hitTest: (point: Point, signal: AbortSignal) => Promise<HitOutcome>;
  timeoutMs: number;
  events: {
    hover: (outcome: HitOutcome | null) => void;
    picks: (picks: readonly PickTarget[]) => void;
    compose: () => void;
    capture: (target: PickTarget, add: boolean, point: Point) => void;
  };
}) {
  let phase: "picking" | "composing" | "ended" = "picking";
  let latest: Point | null = null;
  let running: AbortController | null = null;
  let click: boolean | undefined;
  let picks: PickTarget[] = [];

  function clear() {
    running?.abort();
    running = null;
    latest = null;
    click = undefined;
    deps.events.hover(null);
  }
  function compose() {
    if (phase !== "picking") return;
    clear();
    phase = "composing";
    picks = [];
    deps.events.compose();
  }
  function keep(target: PickTarget, add: boolean) {
    if (phase !== "picking") return false;
    const others = picks.filter((pick) => !sameTarget(pick, target));
    if (others.length >= MAX_POINT_SOURCES) {
      if (!add) compose();
      return false;
    }
    picks = [...others, target];
    deps.events.picks(picks);
    if (!add) compose();
    return true;
  }
  async function run() {
    if (running || !latest || phase !== "picking") return;
    const point = latest;
    latest = null;
    const controller = new AbortController();
    running = controller;
    const timer = setTimeout(() => controller.abort(), deps.timeoutMs);
    let outcome: HitOutcome;
    try {
      outcome = await withAbort(deps.hitTest(point, controller.signal), controller.signal);
    } catch {
      outcome = { kind: "refused", reason: "uncertain" };
    } finally {
      clearTimeout(timer);
    }
    if (running !== controller) return;
    running = null;
    if (latest) {
      if (outcome.kind === "target" && contains(outcome.target.rect, latest))
        deps.events.hover(outcome);
      return run();
    }
    const add = click;
    click = undefined;
    deps.events.hover(outcome);
    if (add === undefined || outcome.kind !== "target") return;
    if (outcome.target.source.role === "region" && !outcome.target.crop)
      deps.events.capture(outcome.target, add, point);
    else keep(outcome.target, add);
  }
  return {
    get phase() {
      return phase;
    },
    get picks(): readonly PickTarget[] {
      return picks;
    },
    get clicked() {
      return click !== undefined;
    },
    pointer(point: Point, add?: boolean) {
      if (phase !== "picking" || click !== undefined) return;
      click = add;
      latest = point;
      return run();
    },
    clear,
    pickRegion: keep,
    compose,
    end() {
      phase = "ended";
      clear();
      picks = [];
    },
  };
}

function sameTarget(a: PickTarget, b: PickTarget) {
  return a.windowKey === b.windowKey && sameFrame(a.rect, b.rect, 0);
}
