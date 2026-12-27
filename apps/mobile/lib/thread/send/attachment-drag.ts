import type { RefObject } from "react";
import { useLayoutEffect, useRef, useState } from "react";
import type { LayoutRectangle, ViewInstance } from "react-native";

type Place = LayoutRectangle & { id: string };
type Drag = {
  id: string;
  /** The file whose place the dragged one takes. */
  targetId: string;
  /** Where the files were when the drag began; the ones that make room must not move the target. */
  places: Place[];
  /** The files it began with. Adding or removing one ends the drag. */
  ids: string;
};

/** Puts one attachment in another's place; nothing moves once either is gone. */
export function moveAttachment<T extends { id: string }>(
  attachments: readonly T[],
  id: string,
  targetId: string,
): T[] {
  const from = attachments.findIndex((item) => item.id === id);
  const to = attachments.findIndex((item) => item.id === targetId);
  const next = [...attachments];
  if (from >= 0 && to >= 0) next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

/**
 * What to draw while a file is dragged. No file changes places among the drawn ones, because iOS can
 * end a touch on a view that is taken out and put back. The dragged file leaves the row's flow, and a
 * room of its size, new at every place, holds the place it would take. The list itself changes once,
 * at the drop.
 */
export function useAttachmentDrag<T extends { id: string }>(
  attachments: readonly T[],
  onMove: (id: string, targetId: string) => void,
  row: RefObject<Pick<ViewInstance, "measureInWindow"> | null>,
) {
  const frames = useRef(new Map<string, LayoutRectangle>());
  const ids = attachments.map(({ id }) => id).join();
  // The gesture can report again before the last change has rendered, so it reads the ref.
  const latest = useRef<Drag | null>(null);
  const [shown, setShown] = useState<Drag | null>(null);
  const drag = shown?.ids === ids ? shown : null;
  // The row grows upward over the closed box, which would carry the dragged file off the finger.
  const firstTop = useRef(0);
  const [top, setTop] = useState(0);
  useLayoutEffect(() => {
    if (drag) row.current?.measureInWindow((_, y) => setTop(y));
  });
  function show(next: Drag | null) {
    latest.current = next;
    setShown(next);
  }
  /** Picks up the file at this point; false when there is none. */
  function start(x: number, y: number): boolean {
    const places = attachments.flatMap(({ id }) => {
      const frame = frames.current.get(id);
      return frame ? [{ ...frame, id }] : [];
    });
    const held = places.find(
      (place) =>
        x >= place.x && x <= place.x + place.width && y >= place.y && y <= place.y + place.height,
    );
    if (!held) return false;
    row.current?.measureInWindow((_, y) => {
      firstTop.current = y;
      setTop(y);
    });
    show({ id: held.id, targetId: held.id, places, ids });
    return true;
  }
  /** Aims at the place whose centre is nearest to the dragged file's. */
  function move(x: number, y: number) {
    const current = latest.current;
    const from = current?.places.find(({ id }) => id === current.id);
    if (!current || !from) return;
    const distance = (place: Place) =>
      Math.hypot(
        place.x + place.width / 2 - (from.x + from.width / 2 + x),
        place.y + place.height / 2 - (from.y + from.height / 2 + y),
      );
    const [nearest] = current.places.toSorted((a, b) => distance(a) - distance(b));
    if (nearest && nearest.id !== current.targetId) show({ ...current, targetId: nearest.id });
  }
  function end(dropped: boolean, x: number, y: number) {
    move(x, y);
    const last = latest.current;
    show(null);
    if (dropped && last?.ids === ids && last.targetId !== last.id) onMove(last.id, last.targetId);
  }
  const from = drag?.places.find(({ id }) => id === drag.id);
  const drawn: { key: string; file?: T }[] = attachments.map((file) => ({ key: file.id, file }));
  if (drag) {
    const order = moveAttachment(attachments, drag.id, drag.targetId);
    const next = order[order.findIndex(({ id }) => id === drag.id) + 1]?.id;
    const at = next ? drawn.findIndex(({ key }) => key === next) : drawn.length;
    drawn.splice(at, 0, { key: `room before ${next}` });
  }
  return {
    drawn,
    /** Where the dragged file was picked up, which stays put on screen when the row moves. */
    held: from && { ...from, y: from.y + firstTop.current - top },
    measured: (id: string, frame: LayoutRectangle) => frames.current.set(id, frame),
    start,
    move,
    end,
  };
}
