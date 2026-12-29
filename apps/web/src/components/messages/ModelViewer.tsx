import { useLingui } from "@lingui/react/macro";
import type { ImageMarkupSource } from "@rakazo/chat-ui/image-markup";
import { useImageMarkup } from "@rakazo/chat-ui/image-markup";
import {
  IMAGE_MARK_COLOR,
  IMAGE_MARK_EDGE_COLOR,
  IMAGE_MARK_NOTE_MAX_LENGTH,
} from "@rakazo/contracts";
import { isImageInputConfirmation } from "@rakazo/core";
import { Button, cn, Input, Spinner, Switch, ToggleGroup, ToggleGroupItem } from "@rakazo/ui-web";
import { ArrowLeftRight, ArrowUp, Box, FileIcon, Minus, Plus, RotateCw, Slice } from "lucide-react";
import type { CSSProperties, ReactElement, RefObject } from "react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { Vector3 } from "three";
import { uploadArtifactFile } from "../../lib/pages/artifact-open";
import { useSave } from "../../lib/query/query";
import { selectedSpaceId } from "../../lib/query/rpc";
import { useBoundSpaceId } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";
import { useEventListener } from "../../lib/use-event-listener";
import { ErrorBoundary } from "../ErrorBoundary";
import { IconTooltip } from "../IconTooltip";
import { Notice } from "../Notice";
import type { ModelCut } from "./model-file";
import { ModelTooLargeError } from "./model-file";
import type { ModelView } from "./model-view";
import { openModelView } from "./model-view";

const AXES = ["X", "Y", "Z"] as const;
/** A press that moves further than this turned the model instead of placing a pin. */
const CLICK_SLOP = 4;
const GAP = 8;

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
  const [failure, setFailure] = useState<unknown>(null);

  useEffect(() => {
    let closed = false;
    let opened: ModelView | undefined;
    setFailure(null);
    void openModelView(frame.current!, bytes, mimeType).then(
      (next) => {
        if (closed) return next.dispose();
        opened = next;
        setView(next);
      },
      (error: unknown) => {
        if (!closed) setFailure(error);
      },
    );
    return () => {
      closed = true;
      opened?.dispose();
      setView(null);
    };
  }, [bytes, mimeType]);

  const refusal = (
    <Notice tone="error" className="m-5">
      {failure instanceof ModelTooLargeError
        ? t`This model is too large to preview. Download it to view it.`
        : t`Could not open this model. Download it to view it.`}
    </Notice>
  );
  return (
    <div ref={frame} className="absolute inset-0 overflow-hidden bg-muted">
      {failure ? (
        refusal
      ) : view ? (
        <ErrorBoundary fallback={refusal}>
          <ModelControls view={view} source={source} onSent={onSent} />
        </ErrorBoundary>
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
  const controls = useRef<HTMLDivElement>(null);
  const [panel, setPanel] = useState(false);
  const [on, setOn] = useState(false);
  const [cut, setCut] = useState(() => middle(2));
  useEffect(() => view.setCut(on ? cut : null), [view, on, cut]);
  const name = t`3D model`;
  useEffect(() => view.canvas.setAttribute("aria-label", name), [view, name]);

  const min = view.bounds.min.getComponent(cut.axis);
  const max = view.bounds.max.getComponent(cut.axis);
  const position = `${AXES[cut.axis]} ${cut.above ? "≥" : "≤"} ${view.format(cut.at)}`;
  const button = (
    label: string,
    icon: ReactElement,
    onClick: () => void,
    { pressed, className }: { pressed?: boolean; className?: string } = {},
  ) => (
    <IconTooltip label={label} side="left">
      <Button
        variant="secondary"
        size="icon"
        aria-label={label}
        aria-pressed={pressed}
        className={cn(
          "bg-background shadow-sm hover:bg-card aria-pressed:ring-2 aria-pressed:ring-primary aria-pressed:ring-inset",
          className,
        )}
        onClick={onClick}
      >
        {icon}
      </Button>
    </IconTooltip>
  );

  return (
    <>
      {source && takesPins(source) ? (
        <ModelPin
          view={view}
          source={source}
          cut={on ? position : null}
          controls={controls}
          panel={panel}
          onSent={onSent}
        />
      ) : null}
      <div
        ref={controls}
        className="absolute right-3 bottom-3 z-10 flex items-end gap-2"
        style={{ flexDirection: document.documentElement.dir === "rtl" ? "row-reverse" : "row" }}
      >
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
                <RotateCw />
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
              className="w-full"
              style={{ accentColor: "var(--primary)" }}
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
            { pressed: on },
          )}
          <div className="flex flex-col divide-y divide-border rounded-lg shadow-sm">
            {button(t`Zoom in`, <Plus />, () => view.zoom(true), {
              className: "rounded-b-none shadow-none",
            })}
            {button(t`Zoom out`, <Minus />, () => view.zoom(false), {
              className: "rounded-t-none shadow-none",
            })}
          </div>
        </div>
      </div>
    </>
  );
}

/** A pin replies to a stored message: not in a side chat, nor to one still being written. */
const takesPins = ({ target, messageId }: ImageMarkupSource) =>
  messageId !== undefined &&
  !messageId.startsWith("progress:") &&
  !("sideThreadId" in target && target.sideThreadId);

/** Where the note goes: at its pin, clear of the pin itself and of the controls in the corner. */
export function placeNote(pin: { x: number; y: number }, note: HTMLElement, controls: HTMLElement) {
  const { offsetWidth: width, offsetHeight: height } = note;
  const { clientWidth, clientHeight } = controls.parentElement!;
  const topAbove = (bottom: number) => {
    const below = pin.y + 2 * GAP;
    const fits = below + height <= bottom;
    return Math.max(GAP, fits ? below : Math.min(pin.y - 2 * GAP, bottom) - height);
  };
  const left = Math.max(GAP, Math.min(pin.x, clientWidth - GAP - width));
  const top = topAbove(clientHeight - GAP);
  const beside = controls.offsetLeft - GAP - width;
  const over = controls.offsetTop - GAP;
  if (left <= beside || top + height <= over) return { left, top };
  return beside >= GAP ? { left: beside, top } : { left, top: topAbove(over) };
}

/** One pin with a note, placed by clicking the model and sent with a picture of the view. */
function ModelPin({
  view,
  source,
  cut,
  controls,
  panel,
  onSent,
}: {
  view: ModelView;
  source: ImageMarkupSource;
  cut: string | null;
  controls: RefObject<HTMLDivElement | null>;
  /** Whether the controls show the cut panel. */
  panel: boolean;
  onSent?: () => void;
}) {
  const { t } = useLingui();
  const markup = useImageMarkup(source);
  const { renew } = markup;
  const note = markup.notes[0] ?? "";
  const [point, setPoint] = useState<Vector3 | null>(null);
  const layer = useRef<HTMLFormElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const pressed = useRef({ x: 0, y: 0 });
  const shownAt = useRef({ x: 0, y: 0 });
  const fileNoteId = useId();
  const boundSpaceId = useBoundSpaceId();

  const send = useSave({
    // The picture shares the message's id, so sending again reuses both or neither.
    save: ({ id, asFile }: { id: string; asFile?: boolean }, rpc) => {
      const at = point!.toArray().map(view.format);
      const spot = AXES.map((axis, index) => `${axis} ${at[index]}`).join(", ");
      let storedBefore = false;
      return markup.send(
        id,
        {
          markUp: async ({ expectedThreadId }) => {
            const picture = await view.picture(point!);
            const uploaded = await uploadArtifactFile(
              source.target,
              picture,
              {
                // Files of one name are versions of one file and removed together, so each
                // picture gets a name of its own.
                name: `pin-${id.slice(0, 8)}.png`,
                mimeType: "image/png",
                clientNonce: id,
                ...(expectedThreadId ? { expectedThreadId } : {}),
              },
              boundSpaceId === undefined ? selectedSpaceId() : boundSpaceId,
            );
            storedBefore = Boolean(uploaded.replayed);
            return uploaded;
          },
          send: (input) => rpc.threads.send(input),
          // An earlier try may have posted a picture it stored.
          remove: async (input) => {
            if (!storedBefore) await rpc.artifacts.remove(input);
          },
        },
        ` (${cut ? t`pin at ${spot}; cut ${cut}` : t`pin at ${spot}`})`,
        asFile ? "file" : "confirm",
      );
    },
    onSaved: onSent,
    closesScreen: true,
  });

  const sendPin = (asFile?: boolean) => {
    // The button pressed goes away, and Escape must still find the note.
    field.current?.focus();
    send.run({ id: markup.sendNonce(), asFile });
  };

  const place = (x: number, y: number) => {
    const next = send.pending ? null : view.hit(x, y);
    if (!next) return false;
    if (!point) markup.add({ kind: "pin", at: [0, 0] });
    // Setting the note again makes a moved pin a new message, even after a failed send.
    markup.setNote(0, note);
    setPoint(next);
    return true;
  };
  /** Takes a pin without a note off the model. */
  const putAway = () => {
    if (send.pending || !point || note.trim()) return;
    markup.undo();
    setPoint(null);
  };
  useEventListener(view.canvas, "pointerdown", (event) => {
    pressed.current = { x: event.clientX, y: event.clientY };
  });
  useEventListener(view.canvas, "click", (event) => {
    const { x, y } = pressed.current;
    if (Math.hypot(event.clientX - x, event.clientY - y) > CLICK_SLOP) return;
    if (!place(event.offsetX, event.offsetY)) putAway();
  });
  useEventListener(view.canvas, "keydown", (event) => {
    if (event.key === "Enter" && !note.trim())
      place(view.canvas.clientWidth / 2, view.canvas.clientHeight / 2);
  });
  const moveNote = useCallback(() => {
    if (!box.current) return;
    const { left, top } = placeNote(shownAt.current, box.current, controls.current!);
    box.current.style.left = `${left}px`;
    box.current.style.top = `${top}px`;
  }, [controls]);
  useLayoutEffect(() => {
    if (!point) return;
    return view.follow(point, (x, y, cutAway) => {
      renew();
      layer.current!.hidden = cutAway;
      shownAt.current = { x, y };
      layer.current!.style.setProperty("--pin-x", `${x}px`);
      layer.current!.style.setProperty("--pin-y", `${y}px`);
      moveNote();
    });
  }, [view, point, moveNote, renew]);
  useLayoutEffect(() => {
    if (point) field.current?.focus();
  }, [point]);
  // The cut panel takes room from the note, and an error makes the note taller.
  useLayoutEffect(moveNote, [moveNote, panel, send.error]);

  if (!point) return null;
  const refused = isImageInputConfirmation(send.error);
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
        if (markup.message && !send.pending) sendPin();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        // Escape leaves the note for the model; the next one closes the viewer.
        event.stopPropagation();
        putAway();
        view.canvas.focus();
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
        ref={box}
        className="pointer-events-auto absolute z-20 w-72 rounded-3xl bg-popover p-1.5 shadow-lg"
      >
        <div className="flex items-center gap-1">
          <Input
            ref={field}
            className="border-0 bg-transparent shadow-none focus-visible:ring-0 dark:bg-transparent"
            aria-label={t`Note`}
            placeholder={t`What should change?`}
            maxLength={IMAGE_MARK_NOTE_MAX_LENGTH}
            readOnly={send.pending}
            value={note}
            onChange={(event) => {
              send.reset();
              markup.setNote(0, event.target.value);
            }}
          />
          <Button
            type="submit"
            size="icon"
            className="rounded-full"
            aria-label={t`Send`}
            disabled={!markup.message || send.pending}
          >
            <ArrowUp />
          </Button>
        </div>
        {send.error ? (
          <Notice tone={refused ? "warning" : "error"} className="mt-1.5">
            {errorText(send.error, t`Could not send`)}
          </Notice>
        ) : null}
        {refused ? (
          <div className="mt-1.5 flex flex-col items-start gap-1.5 px-2 pb-2">
            <Button
              variant="outline"
              size="sm"
              aria-describedby={fileNoteId}
              onClick={() => sendPin(true)}
            >
              <FileIcon data-icon="inline-start" aria-hidden />
              {t`Send as file`}
            </Button>
            <p id={fileNoteId} className="text-label text-muted-foreground">
              {t`The bot can use the file but won't see the picture.`}
            </p>
          </div>
        ) : null}
      </div>
    </form>
  );
}
