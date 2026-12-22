import { useLingui } from "@lingui/react/macro";
import { useImageMarkup } from "@rakazo/chat-ui/image-markup";
import type { ImageMark, ImageMarkPoint } from "@rakazo/contracts";
import {
  IMAGE_MARK_COLOR,
  IMAGE_MARK_EDGE_COLOR,
  IMAGE_MARK_LAYERS,
  IMAGE_MARK_NOTE_MAX_LENGTH,
  imageMarkAnchor,
  imageMarkBox,
  imageMarkPointAt,
} from "@rakazo/contracts";
import { Button, Input, ToggleGroup, ToggleGroupItem } from "@rakazo/ui-web";
import { Undo2 } from "lucide-react";
import type { KeyboardEvent, PointerEvent } from "react";
import { useRef, useState } from "react";
import { useSave } from "../../../lib/query/query";
import type { GalleryImage } from "./image-gallery";

const badgeColors = {
  backgroundColor: IMAGE_MARK_COLOR,
  borderColor: IMAGE_MARK_EDGE_COLOR,
  color: IMAGE_MARK_EDGE_COLOR,
};

function pointAt(event: PointerEvent<SVGSVGElement>): ImageMarkPoint {
  const box = event.currentTarget.getBoundingClientRect();
  return imageMarkPointAt(event.clientX - box.left, event.clientY - box.top, box.width, box.height);
}

function MarkShape({ mark }: { mark: ImageMark }) {
  if (mark.kind === "stroke")
    return (
      <polyline
        points={mark.points.map(([x, y]) => `${x},${y}`).join(" ")}
        vectorEffect="non-scaling-stroke"
      />
    );
  if (mark.kind === "box")
    return <rect vectorEffect="non-scaling-stroke" {...imageMarkBox(mark)} />;
  return null;
}

const ARROW_STEPS: Record<string, [number, number] | undefined> = {
  ArrowLeft: [-0.05, 0],
  ArrowRight: [0.05, 0],
  ArrowUp: [0, -0.05],
  ArrowDown: [0, 0.05],
};
const clamp = (value: number) => Math.min(1, Math.max(0, value));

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
  const markup = useImageMarkup(image);
  const { marks, notes, shown } = markup;
  // The source the browser last decoded; marks on a picture it cannot show cannot be checked.
  const [decodedSrc, setDecodedSrc] = useState<string | null>(null);
  const decoded = decodedSrc === src;
  // The pointer drawing the mark under way.
  const drawer = useRef<{ pointerId: number } | null>(null);
  const fields = useRef<(HTMLInputElement | null)[]>([]);
  const send = useSave({
    save: (clientNonce: string, rpc) =>
      markup.send(clientNonce, {
        markUp: (input) => rpc.artifacts.markUp(input),
        send: (input) => rpc.threads.send(input),
        remove: (input) => rpc.artifacts.remove(input),
      }),
    onSaved: onSent,
    failed: t`Could not send`,
    closesScreen: true,
  });

  // Where a key press drops a pin, moved by the arrow keys, for those who cannot point.
  const [cursor, setCursor] = useState<ImageMarkPoint | null>(null);
  const press = (event: KeyboardEvent<SVGSVGElement>) => {
    if (!decoded || markup.full || send.pending || drawer.current) return;
    const step = ARROW_STEPS[event.key];
    if (step) {
      event.preventDefault();
      const [x, y] = cursor ?? [0.5, 0.5];
      setCursor([clamp(x + step[0]), clamp(y + step[1])]);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      markup.add({ kind: "pin", at: cursor ?? [0.5, 0.5] });
      focusNote(marks.length);
    }
  };

  // The note field mounts with the mark at `position`; focus it once it has.
  const focusNote = (position: number) =>
    requestAnimationFrame(() => fields.current[position]?.focus());
  const start = (event: PointerEvent<SVGSVGElement>) => {
    if (!decoded || markup.full || send.pending || event.button !== 0 || drawer.current) return;
    const at = pointAt(event);
    if (markup.tool === "pin") {
      markup.add({ kind: "pin", at });
      focusNote(marks.length);
      return;
    }
    event.currentTarget.setPointerCapture?.(event.pointerId);
    drawer.current = { pointerId: event.pointerId };
    markup.start(at);
  };
  // Only the pointer that started a mark moves or ends it; another finger is left out.
  const draws = (event: PointerEvent<SVGSVGElement>) =>
    drawer.current?.pointerId === event.pointerId;
  const move = (event: PointerEvent<SVGSVGElement>) => {
    if (draws(event)) markup.extend(pointAt(event));
  };
  const end = (event: PointerEvent<SVGSVGElement>, keep = true) => {
    if (!draws(event)) return;
    drawer.current = null;
    if (markup.finish(keep)) focusNote(marks.length);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col items-center gap-3">
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <div className="relative">
          {/* The lightbox's height less the notes and tools at their tallest. */}
          <img
            src={src}
            alt={image.name}
            draggable={false}
            onLoad={(event) => setDecodedSrc(event.currentTarget.naturalWidth > 0 ? src : null)}
            onError={() => setDecodedSrc(null)}
            className="block max-h-[min(calc(88vh-14rem),36rem)] max-w-full select-none rounded-xl"
          />
          <svg
            role="application"
            aria-label={t`Mark a spot`}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: the picture is the keyboard target for placing a pin.
            tabIndex={0}
            onKeyDown={press}
            onBlur={() => setCursor(null)}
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
            {cursor ? (
              <circle
                cx={cursor[0]}
                cy={cursor[1]}
                r={0.012}
                fill="none"
                stroke={IMAGE_MARK_COLOR}
                strokeWidth={2}
                vectorEffect="non-scaling-stroke"
              />
            ) : null}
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
                onChange={(event) => markup.setNote(index, event.target.value)}
              />
            </div>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <ToggleGroup
            aria-label={t`Mark`}
            value={[markup.tool]}
            onValueChange={([next]) => next && markup.setTool(next as ImageMark["kind"])}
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
            onClick={markup.undo}
          >
            <Undo2 strokeWidth={1.8} />
          </Button>
          <span className="flex-1" />
          <Button variant="ghost" size="sm" disabled={send.pending} onClick={onCancel}>
            {t`Cancel`}
          </Button>
          <Button
            size="sm"
            disabled={!decoded || !markup.message || send.pending}
            onClick={() => send.run(markup.sendNonce())}
          >
            {t`Send`}
          </Button>
        </div>
      </div>
    </div>
  );
}
