import { useLingui } from "@lingui/react/macro";
import type { ImageMarkupSource } from "@rakazo/chat-ui/image-markup";
import { useImageMarkup } from "@rakazo/chat-ui/image-markup";
import {
  IMAGE_MARK_COLOR,
  IMAGE_MARK_EDGE_COLOR,
  IMAGE_MARK_NOTE_MAX_LENGTH,
} from "@rakazo/contracts";
import { newClientId } from "@rakazo/core";
import { Button, Input, Spinner, Switch, ToggleGroup, ToggleGroupItem } from "@rakazo/ui-web";
import { ArrowLeftRight, ArrowUp, Box, Minus, Plus, RotateCcw, Slice } from "lucide-react";
import type { CSSProperties, ReactElement } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Vector3 } from "three";
import { uploadArtifactFile } from "../../lib/pages/artifact-open";
import { useSave } from "../../lib/query/query";
import { selectedSpaceId } from "../../lib/query/rpc";
import { useBoundSpaceId } from "../../lib/query/space-rpc";
import { useEventListener } from "../../lib/use-event-listener";
import { IconTooltip } from "../IconTooltip";
import { Notice } from "../Notice";
import type { ModelCut } from "./model-file";
import type { ModelView } from "./model-view";
import { openModelView } from "./model-view";

const AXES = ["X", "Y", "Z"] as const;
/** A press that moves further than this turned the model instead of placing a pin. */
const CLICK_SLOP = 4;

/** A 3D model to turn, zoom and cut open; with `source`, a spot on it can be sent to its chat. */
export function ModelViewer({
  bytes,
  mimeType,
  source,
  onSent,
}: {
  bytes: Uint8Array;
  mimeType: string;
  source?: ImageMarkupSource;
  onSent?: () => void;
}) {
  const { t } = useLingui();
  const frame = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<ModelView | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let closed = false;
    let opened: ModelView | undefined;
    setFailed(false);
    void openModelView(frame.current!, bytes, mimeType).then(
      (next) => {
        if (closed) return next.dispose();
        opened = next;
        setView(next);
      },
      () => {
        if (!closed) setFailed(true);
      },
    );
    return () => {
      closed = true;
      opened?.dispose();
      setView(null);
    };
  }, [bytes, mimeType]);

  return (
    <div ref={frame} className="absolute inset-0 overflow-hidden bg-muted">
      {failed ? (
        <Notice tone="error" className="m-5">
          {t`Could not open this model. Download it to view it.`}
        </Notice>
      ) : view ? (
        <ModelControls view={view} source={source} onSent={onSent} />
      ) : (
        <div className="grid h-full place-items-center text-muted-foreground">
          <Spinner aria-label={t`Loading preview…`} />
        </div>
      )}
    </div>
  );
}

function ModelControls({
  view,
  source,
  onSent,
}: {
  view: ModelView;
  source?: ImageMarkupSource;
  onSent?: () => void;
}) {
  const { t } = useLingui();
  const middle = (axis: ModelCut["axis"]): ModelCut => ({
    axis,
    at: (view.bounds.min.getComponent(axis) + view.bounds.max.getComponent(axis)) / 2,
    above: false,
  });
  const [panel, setPanel] = useState(false);
  const [on, setOn] = useState(false);
  const [cut, setCut] = useState(() => middle(2));
  useEffect(() => view.setCut(on ? cut : null), [view, on, cut]);

  const min = view.bounds.min.getComponent(cut.axis);
  const max = view.bounds.max.getComponent(cut.axis);
  const position = `${AXES[cut.axis]} ${cut.above ? "≥" : "≤"} ${view.format(cut.at)}`;
  const button = (label: string, icon: ReactElement, onClick: () => void, pressed?: boolean) => (
    <IconTooltip label={label} side="left">
      <Button
        variant="secondary"
        size="icon"
        aria-label={label}
        aria-pressed={pressed}
        className="bg-background shadow-sm hover:bg-card aria-pressed:bg-accent"
        onClick={onClick}
      >
        {icon}
      </Button>
    </IconTooltip>
  );

  return (
    <>
      {source ? (
        <ModelPin view={view} source={source} cut={on ? position : null} onSent={onSent} />
      ) : null}
      <div className="absolute right-3 bottom-3 z-10 flex items-end gap-2">
        {panel ? (
          <div className="flex w-60 flex-col gap-3 rounded-xl border border-border bg-popover p-3 text-body-sm shadow-lg">
            <div className="flex items-center gap-2">
              <span className="flex-1 font-medium">{t`Cross-section`}</span>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t`Reset cut`}
                onClick={() => setCut(middle(2))}
              >
                <RotateCcw />
              </Button>
              <Switch aria-label={t`Cross-section`} checked={on} onCheckedChange={setOn} />
            </div>
            <ToggleGroup
              aria-label={t`Axis`}
              className="w-full"
              variant="segmented"
              size="sm"
              spacing={1}
              disabled={!on}
              value={[AXES[cut.axis]]}
              onValueChange={([next]) =>
                next && setCut(middle(AXES.indexOf(next as "X") as ModelCut["axis"]))
              }
            >
              {AXES.map((axis) => (
                <ToggleGroupItem key={axis} value={axis} className="flex-1">
                  {axis}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            <div className="flex items-center gap-2">
              <span className="flex-1 text-muted-foreground">{t`Plane`}</span>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t`Keep the other side`}
                disabled={!on}
                onClick={() => setCut({ ...cut, above: !cut.above })}
              >
                <ArrowLeftRight />
              </Button>
              <span dir="ltr" className="tabular-nums">
                {position}
              </span>
            </div>
            <input
              type="range"
              aria-label={t`Plane`}
              aria-valuetext={position}
              className="w-full accent-primary"
              disabled={!on}
              min={min}
              max={max}
              step={(max - min) / 200}
              value={cut.at}
              onChange={(event) => setCut({ ...cut, at: event.target.valueAsNumber })}
            />
          </div>
        ) : null}
        <div className="flex flex-col gap-1.5">
          {button(t`Reset view`, <Box />, view.resetView)}
          {button(
            t`Cross-section`,
            <Slice />,
            () => {
              if (!panel) setOn(true);
              setPanel(!panel);
            },
            on,
          )}
          {button(t`Zoom in`, <Plus />, () => view.zoom(true))}
          {button(t`Zoom out`, <Minus />, () => view.zoom(false))}
        </div>
      </div>
    </>
  );
}

/** One pin with a note, placed by clicking the model and sent with a picture of the view. */
function ModelPin({
  view,
  source,
  cut,
  onSent,
}: {
  view: ModelView;
  source: ImageMarkupSource;
  cut: string | null;
  onSent?: () => void;
}) {
  const { t } = useLingui();
  const markup = useImageMarkup(source);
  const note = markup.notes[0] ?? "";
  const [point, setPoint] = useState<Vector3 | null>(null);
  const layer = useRef<HTMLFormElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const pressed = useRef({ x: 0, y: 0 });
  const boundSpaceId = useBoundSpaceId();

  const send = useSave({
    save: (clientNonce: string, rpc) => {
      const at = point!.toArray().map(view.format);
      const spots = [...AXES.map((axis, index) => `${axis} ${at[index]}`), ...(cut ? [cut] : [])];
      return markup.send(
        clientNonce,
        {
          markUp: async ({ expectedThreadId }) => {
            // Files of one name are versions of one file and removed together, so each picture
            // gets a name of its own.
            const id = newClientId();
            return uploadArtifactFile(
              source.target,
              await view.picture(point!),
              {
                name: `pin-${id.slice(0, 8)}.png`,
                mimeType: "image/png",
                clientNonce: id,
                ...(expectedThreadId ? { expectedThreadId } : {}),
              },
              boundSpaceId === undefined ? selectedSpaceId() : boundSpaceId,
            );
          },
          send: (input) => rpc.threads.send(input),
          remove: (input) => rpc.artifacts.remove(input),
        },
        ` (${spots.join(", ")})`,
      );
    },
    onSaved: onSent,
    failed: t`Could not send`,
    closesScreen: true,
  });

  const place = (x: number, y: number) => {
    if (send.pending) return;
    const next = view.hit(x, y);
    // A press beside the model puts an unused pin away, but never a written note.
    if (!next && note.trim()) return;
    markup.undo();
    if (next) {
      markup.add({ kind: "pin", at: [0, 0] });
      markup.setNote(0, note);
    }
    setPoint(next);
  };
  useEventListener(view.canvas, "pointerdown", (event) => {
    pressed.current = { x: event.clientX, y: event.clientY };
  });
  useEventListener(view.canvas, "click", (event) => {
    const { x, y } = pressed.current;
    if (Math.hypot(event.clientX - x, event.clientY - y) > CLICK_SLOP) return;
    place(event.offsetX, event.offsetY);
  });
  useEventListener(view.canvas, "keydown", (event) => {
    if (event.key === "Enter" && !note.trim())
      place(view.canvas.clientWidth / 2, view.canvas.clientHeight / 2);
  });
  useLayoutEffect(() => {
    if (!point) return;
    field.current?.focus();
    return view.follow(point, (x, y) => {
      layer.current?.style.setProperty("--pin-x", `${x}px`);
      layer.current?.style.setProperty("--pin-y", `${y}px`);
    });
  }, [view, point]);

  if (!point) return null;
  const pinned: CSSProperties = {
    left: "var(--pin-x)",
    top: "var(--pin-y)",
    backgroundColor: IMAGE_MARK_COLOR,
    borderColor: IMAGE_MARK_EDGE_COLOR,
    color: IMAGE_MARK_EDGE_COLOR,
  };
  return (
    <form
      ref={layer}
      className="pointer-events-none absolute inset-0"
      onSubmit={(event) => {
        event.preventDefault();
        if (markup.message && !send.pending) send.run(markup.sendNonce());
      }}
    >
      <span
        aria-hidden
        className="absolute flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 text-label font-medium"
        style={pinned}
      >
        1
      </span>
      <div
        className="pointer-events-auto absolute z-20 flex w-72 items-center gap-1 rounded-xl bg-popover p-1.5 shadow-lg"
        style={{
          left: "clamp(0.5rem, var(--pin-x), 100% - 18.5rem)",
          top: "clamp(0.5rem, var(--pin-y) + 1rem, 100% - 3.5rem)",
        }}
      >
        <Input
          ref={field}
          aria-label={t`Note`}
          placeholder={t`What should change?`}
          maxLength={IMAGE_MARK_NOTE_MAX_LENGTH}
          disabled={send.pending}
          value={note}
          onChange={(event) => markup.setNote(0, event.target.value)}
        />
        <Button
          type="submit"
          size="icon"
          aria-label={t`Send`}
          disabled={!markup.message || send.pending}
        >
          <ArrowUp />
        </Button>
      </div>
    </form>
  );
}
