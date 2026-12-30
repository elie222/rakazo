import { importChunk, lazyComponent } from "../../../lib/platform/preload-recovery";

const load = () => import("./point-ask-chunk");

export type PointAskUi = Awaited<ReturnType<typeof load>>["pointAskUi"];

export const PointSourceCard = lazyComponent(() => load().then((module) => module.PointSourceCard));

export function loadPointAskUi() {
  return importChunk(load).then((module) => module.pointAskUi);
}
