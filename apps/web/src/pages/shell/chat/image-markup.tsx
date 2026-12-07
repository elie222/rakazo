import { useLingui } from "@lingui/react/macro";
import type { ImageMark, ImageMarkPoint } from "@rakazo/contracts";
import {
  extendImageMark,
  finishedImageMark,
  IMAGE_MARK_COLOR,
  IMAGE_MARK_EDGE_COLOR,
  IMAGE_MARK_LAYERS,
  IMAGE_MARK_NOTE_MAX_LENGTH,
  IMAGE_MARKS_MAX,
  imageMarkAnchor,
  imageMarkupMessage,
} from "@rakazo/contracts";
import { newClientId } from "@rakazo/core";
import { Button, Input, ToggleGroup, ToggleGroupItem } from "@rakazo/ui-web";
import { Undo2 } from "lucide-react";
import type { PointerEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { useSave } from "../../../lib/query/query";
import type { GalleryImage } from "./image-gallery";

type Tool = ImageMark["kind"];

const badgeColors = {
  backgroundColor: IMAGE_MARK_COLOR,
  borderColor: IMAGE_MARK_EDGE_COLOR,
  color: IMAGE_MARK_EDGE_COLOR,
};

const clamp = (value: number) => Math.min(1, Math.max(0, value));

function pointAt(event: PointerEvent<SVGSVGElement>): ImageMarkPoint {
  const box = event.currentTarget.getBoundingClientRect();
  return [
    clamp((event.clientX - box.left) / (box.width || 1)),
    clamp((event.clientY - box.top) / (box.height || 1)),
  ];
}

function MarkShape({ mark }: { mark: ImageMark }) {
  if (mark.kind === "stroke")
    return (
      <polyline
        points={mark.points.map(([x, y]) => `${x},${y}`).join(" ")}
        vectorEffect="non-scaling-stroke"
      />
    );
  if (mark.kind === "box") {
    const [x, y] = imageMarkAnchor(mark);
    return (
      <rect
        vectorEffect="non-scaling-stroke"
        x={x}
        y={y}
        width={Math.abs(mark.to[0] - mark.from[0])}
        height={Math.abs(mark.to[1] - mark.from[1])}
      />
    );
  }
  return null;
}

/**
 * Marks drawn over a chat picture, each with a note, sent back to the chat as the picture and a
 * marked copy with the notes numbered to match, so a bot can make the change.
 */
export function ImageMarkup({
  image,
  src,
  onCancel,
  onSent,
}: {
  image: GalleryImage;
  src: string;
  onCancel: () => void;
  onSent: () => void;
}) {
  const { t } = useLingui();
  const [tool, setTool] = useState<Tool>("stroke");
  const [marks, setMarks] = useState<ImageMark[]>([]);
  const [notes, setNotes] = useState<string[]>([]);
  const [drawing, setDrawing] = useState<ImageMark | null>(null);
  // The mark being drawn and the pointer drawing it, read between renders.
  const current = useRef<{ pointerId: number; mark: ImageMark } | null>(null);
  const fields = useRef<(HTMLInputElement | null)[]>([]);
  // Kept until the marks change, so sending again after a failure reuses the copy already made.
  const markedNonce = useRef<string | null>(null);
  // Kept until the marks or a note change, so a send whose answer was lost is not posted twice.
  const sendNonce = useRef<string | null>(null);
  // Leaving the editor while the copy is made drops the request, which is not posted unseen.
  const open = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  const send = useSave({
    save: async (clientNonce: string, rpc) => {
      markedNonce.current ??= newClientId();
      const marked = await rpc.artifacts.markUp({
        ...image.target,
        artifactId: image.artifactId,
        marks,
        clientNonce: `${markedNonce.current}:marked`,
      });
      if (!open.current) return;
      await rpc.threads.send({
        ...image.target,
        artifactIds: [image.artifactId, marked.id],
        text: imageMarkupMessage(notes),
        imageHandling: "confirm",
        clientNonce,
      });
    },
    onSaved: onSent,
    failed: t`Could not send`,
    closesScreen: true,
  });
  const sendNonceFor = () => {
    sendNonce.current ??= newClientId();
    return sendNonce.current;
  };
  const full = marks.length >= IMAGE_MARKS_MAX;

  const add = (mark: ImageMark) => {
    const position = marks.length;
    markedNonce.current = null;
    sendNonce.current = null;
    setMarks((now) => [...now, mark]);
    setNotes((now) => [...now, ""]);
    // The note field mounts with the mark; focus it once it has.
    requestAnimationFrame(() => fields.current[position]?.focus());
  };
  const start = (event: PointerEvent<SVGSVGElement>) => {
    if (full || send.pending || event.button !== 0 || current.current) return;
    const at = pointAt(event);
    if (tool === "pin") {
      add({ kind: "pin", at });
      return;
    }
    event.currentTarget.setPointerCapture?.(event.pointerId);
    current.current = {
      pointerId: event.pointerId,
      mark: tool === "box" ? { kind: "box", from: at, to: at } : { kind: "stroke", points: [at] },
    };
    setDrawing(current.current.mark);
  };
  // Only the pointer that started a mark moves or ends it; another finger is left out.
  const drawnBy = (event: PointerEvent<SVGSVGElement>) =>
    current.current?.pointerId === event.pointerId ? current.current : null;
  const move = (event: PointerEvent<SVGSVGElement>) => {
    const now = drawnBy(event);
    if (!now) return;
    now.mark = extendImageMark(now.mark, pointAt(event));
    setDrawing(now.mark);
  };
  const end = (event: PointerEvent<SVGSVGElement>, keep = true) => {
    const now = drawnBy(event);
    if (!now) return;
    current.current = null;
    setDrawing(null);
    const mark = keep && finishedImageMark(now.mark);
    if (mark) add(mark);
  };
  const undo = () => {
    markedNonce.current = null;
    sendNonce.current = null;
    setMarks((now) => now.slice(0, -1));
    setNotes((now) => now.slice(0, -1));
  };
  const shown = drawing ? [...marks, drawing] : marks;

  return (
    <div className="flex min-h-0 flex-1 flex-col items-center gap-3">
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <div className="relative">
          {/* The lightbox's height less the notes and tools at their tallest. */}
          <img
            src={src}
            alt={image.name}
            draggable={false}
            className="block max-h-[min(calc(88vh-14rem),36rem)] max-w-full select-none rounded-xl"
          />
          <svg
            role="presentation"
            viewBox="0 0 1 1"
            preserveAspectRatio="none"
            className="absolute inset-0 size-full touch-none cursor-crosshair"
            onPointerDown={start}
            onPointerMove={move}
            onPointerUp={end}
            onPointerCancel={(event) => end(event, false)}
          >
            {IMAGE_MARK_LAYERS.map(([color, width]) => (
              <g
                key={color}
                fill="none"
                stroke={color}
                strokeWidth={width}
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                {shown.map((mark, index) => (
                  <MarkShape key={index} mark={mark} />
                ))}
              </g>
            ))}
          </svg>
          {shown.map((mark, index) => {
            const [x, y] = imageMarkAnchor(mark);
            return (
              <span
                key={index}
                aria-hidden
                className="pointer-events-none absolute flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 text-label font-medium tabular-nums"
                style={{
                  left: `${x * 100}%`,
                  top: `${y * 100}%`,
                  ...badgeColors,
                }}
              >
                {index + 1}
              </span>
            );
          })}
        </div>
      </div>
      <div className="flex w-full max-w-xl shrink-0 flex-col gap-2 rounded-xl bg-background p-3 shadow-lg">
        {/* Notes scroll in place so the tools stay on screen; the padding keeps focus rings. */}
        <div className="-m-1 flex max-h-40 flex-col gap-2 overflow-y-auto p-1 empty:hidden">
          {marks.map((_, index) => (
            <div key={index} className="flex items-center gap-2">
              <span
                className="flex size-6 shrink-0 items-center justify-center rounded-full text-label font-medium tabular-nums"
                style={badgeColors}
              >
                {index + 1}
              </span>
              <Input
                ref={(field) => {
                  fields.current[index] = field;
                }}
                aria-label={t`Note ${index + 1}`}
                placeholder={t`What should change?`}
                maxLength={IMAGE_MARK_NOTE_MAX_LENGTH}
                disabled={send.pending}
                value={notes[index] ?? ""}
                onChange={(event) => {
                  const value = event.target.value;
                  sendNonce.current = null;
                  setNotes((now) => now.map((note, at) => (at === index ? value : note)));
                }}
              />
            </div>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <ToggleGroup
            aria-label={t`Mark`}
            value={[tool]}
            onValueChange={([next]) => next && setTool(next as Tool)}
            spacing={1}
            variant="segmented"
            size="sm"
          >
            <ToggleGroupItem value="stroke">{t`Draw`}</ToggleGroupItem>
            <ToggleGroupItem value="box">{t`Box`}</ToggleGroupItem>
            <ToggleGroupItem value="pin">{t`Pin`}</ToggleGroupItem>
          </ToggleGroup>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t`Undo`}
            disabled={!marks.length || send.pending}
            onClick={undo}
          >
            <Undo2 strokeWidth={1.8} />
          </Button>
          <span className="flex-1" />
          <Button variant="ghost" size="sm" onClick={onCancel}>
            {t`Cancel`}
          </Button>
          <Button
            size="sm"
            disabled={!imageMarkupMessage(notes) || send.pending}
            onClick={() => send.run(sendNonceFor())}
          >
            {t`Send`}
          </Button>
        </div>
      </div>
    </div>
  );
}
