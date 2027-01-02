import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { isMarkableImageMimeType } from "@rakazo/contracts";
import { Button, cn, Dialog, DialogClose, DialogContent, DialogTitle } from "@rakazo/ui-web";
import { ChevronLeft, ChevronRight, Download, Pencil, X } from "lucide-react";
import type { ReactNode } from "react";
import {
  createContext,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ArtifactTarget } from "../../../lib/pages/artifact-open";
import { downloadArtifactUrl } from "../../../lib/pages/artifact-open";
import type { ArtifactImageKeeper } from "../../../lib/pages/use-artifact-image";
import {
  useArtifactImage,
  useArtifactImageKeeper,
  useArtifactImageLoad,
} from "../../../lib/pages/use-artifact-image";
import { lazyComponent } from "../../../lib/platform/preload-recovery";
import { useEventListener } from "../../../lib/use-event-listener";
import { useNearViewport } from "../../../lib/use-near-viewport";
import { isEditableTarget } from "../shell-shortcuts";

const ImageMarkup = lazyComponent(() => import("./image-markup").then((mod) => mod.ImageMarkup));

export type GalleryImage = {
  artifactId: string;
  name: string;
  /** Known where the picture is part of a chat that can be marked up. */
  mimeType?: string;
  target: ArtifactTarget;
  /** The chat and the message the picture is shown in, which a markup of it is sent back to. */
  threadId?: string;
  messageId?: string;
};

const ImageGalleryContext = createContext<((image: GalleryImage) => void) | null>(null);

/** Opens an image in the chat's gallery; null outside a gallery, so the caller shows it alone. */
export function useOpenImage() {
  return useContext(ImageGalleryContext);
}

export function galleryImageKey(image: GalleryImage) {
  const owner =
    "botId" in image.target ? `bot:${image.target.botId}` : `group:${image.target.groupId}`;
  return `${owner}:${image.artifactId}`;
}

/**
 * The pictures one message carries, as one row. The first two stay whole and the third carries a
 * count of the rest; every tile opens the chat's lightbox at its own picture.
 */
export function MessageImageRow({ images }: { images: GalleryImage[] }) {
  const { t } = useLingui();
  const openImage = useOpenImage();
  const row = useRef<HTMLDivElement>(null);
  const visible = useNearViewport(row);
  const shown = images.slice(0, 3);
  const rest = images.length - 2;
  return (
    <div
      ref={row}
      className={cn("flex max-w-full gap-2", shown.length > 2 ? "w-[32.5rem]" : "w-[21.5rem]")}
    >
      {shown.map((image, position) => {
        const counts = images.length > 3 && position === shown.length - 1;
        return (
          <ImageTile
            key={`${galleryImageKey(image)}-${position}`}
            image={image}
            visible={visible}
            label={
              counts
                ? t`${plural(images.length, { one: "Show all # picture", other: "Show all # pictures" })}`
                : t`Show ${image.name}`
            }
            count={counts ? `+${rest}` : undefined}
            onOpen={() => openImage?.(image)}
          />
        );
      })}
    </div>
  );
}

/** A tile shows its file name until its picture arrives, as a lone picture does. */
function ImageTile({
  image,
  visible,
  label,
  count,
  onOpen,
}: {
  image: GalleryImage;
  visible: boolean;
  label: string;
  /** How many pictures the last tile stands for. */
  count?: string;
  onOpen: () => void;
}) {
  const { src, failed, retry } = useArtifactImageLoad(image.target, image.artifactId, visible);
  const name = count ? "" : image.name;
  const tile =
    "relative aspect-[2/3] min-w-0 shrink basis-[10.5rem] overflow-hidden rounded-xl bg-muted";
  if (failed && !count) return <ImageLoadFailure name={name} onRetry={retry} className={tile} />;
  return (
    <button
      data-message-attachment
      type="button"
      aria-label={label}
      onClick={onOpen}
      className={tile}
    >
      {src ? (
        <img src={src} alt={name} loading="lazy" className="size-full object-contain" />
      ) : (
        <span className="flex size-full items-end bg-muted p-2 text-label break-words text-muted-foreground">
          {name}
        </span>
      )}
      {count ? (
        <span className="absolute inset-0 flex items-center justify-center bg-black/50 text-heading1 font-medium text-white tabular-nums">
          {count}
        </span>
      ) : null}
    </button>
  );
}

/** Stands in for a picture that did not load, with the way to try it again. */
export function ImageLoadFailure({
  name,
  onRetry,
  className,
}: {
  name: string;
  onRetry: () => void;
  className: string;
}) {
  const { t } = useLingui();
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center gap-2 bg-muted p-2 text-center text-label text-muted-foreground",
        className,
      )}
    >
      <span className="line-clamp-2 max-w-full wrap-anywhere">{name}</span>
      <span role="alert">{t`Could not load image`}</span>
      <Button variant="secondary" size="sm" onClick={onRetry}>
        {t`Retry`}
      </Button>
    </div>
  );
}

/** Holds the chat's images and the one lightbox they all open in, in message order. */
export function ImageGalleryProvider({
  images,
  children,
}: {
  images: GalleryImage[];
  children: ReactNode;
}) {
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  // The list holds a picture once, under the first message with it, so the tile it was opened
  // from says which message a markup of it answers.
  const [opened, setOpened] = useState<GalleryImage | null>(null);
  const open = useCallback((image: GalleryImage) => {
    setOpened(image);
    setSelectedKey(galleryImageKey(image));
  }, []);
  const shown = useMemo(() => {
    if (!opened?.messageId) return images;
    const key = galleryImageKey(opened);
    return images.map((image) =>
      galleryImageKey(image) === key
        ? { ...image, threadId: opened.threadId, messageId: opened.messageId }
        : image,
    );
  }, [images, opened]);
  const selectedAt = selectedKey
    ? images.findIndex((image) => galleryImageKey(image) === selectedKey)
    : -1;
  useEffect(() => {
    if (selectedKey && selectedAt === -1) setSelectedKey(null);
  }, [selectedKey, selectedAt]);
  return (
    <ImageGalleryContext.Provider value={open}>
      {children}
      {selectedKey && selectedAt !== -1 ? (
        <ImageLightbox
          images={shown}
          selectedKey={selectedKey}
          onSelect={setSelectedKey}
          onClose={() => setSelectedKey(null)}
        />
      ) : null}
    </ImageGalleryContext.Provider>
  );
}

function GalleryThumb({
  image,
  active,
  onSelect,
  tabIndex,
}: {
  image: GalleryImage;
  active: boolean;
  onSelect: () => void;
  tabIndex?: number;
}) {
  const { t } = useLingui();
  const src = useArtifactImage(image.target, image.artifactId);
  return (
    <button
      type="button"
      aria-label={t`Show ${image.name}`}
      aria-current={active || undefined}
      tabIndex={tabIndex}
      onClick={onSelect}
      className="block h-20 w-28 shrink-0 overflow-hidden rounded-lg bg-muted shadow-lg"
    >
      {src ? (
        <img src={src} alt="" loading="lazy" className="size-full object-cover" />
      ) : (
        <span className="block size-full" />
      )}
    </button>
  );
}

// Keyed by image, so switching never shows the previous picture under the new name.
function LightboxPicture({
  image,
  keeper,
  marking,
  onMark,
  onMarked,
}: {
  image: GalleryImage;
  keeper: ArtifactImageKeeper;
  marking: boolean;
  onMark: () => void;
  onMarked: (sent: boolean) => void;
}) {
  const { t } = useLingui();
  const { src, failed, retry } = useArtifactImageLoad(image.target, image.artifactId, true, keeper);
  if (marking && src)
    return (
      <Suspense>
        <ImageMarkup
          image={image}
          src={src}
          onCancel={() => onMarked(false)}
          onSent={() => onMarked(true)}
        />
      </Suspense>
    );
  return src ? (
    <>
      <img
        src={src}
        alt={image.name}
        className="max-h-full max-w-[calc(100%-6rem)] cursor-zoom-out rounded-xl object-contain"
      />
      <div className="absolute end-12 top-2 flex gap-2">
        <Button
          variant="floating"
          size="icon-sm"
          aria-label={t`Download ${image.name}`}
          onClick={() => downloadArtifactUrl(image.name, src)}
        >
          <Download strokeWidth={1.8} />
        </Button>
        {image.mimeType &&
        !("sideThreadId" in image.target && image.target.sideThreadId) &&
        isMarkableImageMimeType(image.mimeType) &&
        !image.messageId?.startsWith("progress:") ? (
          <Button variant="floating" size="icon-sm" aria-label={t`Mark up`} onClick={onMark}>
            <Pencil strokeWidth={1.8} />
          </Button>
        ) : null}
      </div>
    </>
  ) : failed ? (
    <ImageLoadFailure name={image.name} onRetry={retry} className="size-40 rounded-xl" />
  ) : (
    <div className="size-40 rounded-xl bg-muted" />
  );
}

/**
 * The picture at full size over the page, with the chat's other pictures beside it: arrows and
 * the carousel move through them, and the arrow keys, Escape or a click dismiss the lightbox.
 */
export function ImageLightbox({
  images,
  selectedKey,
  onSelect,
  onClose,
}: {
  images: GalleryImage[];
  selectedKey: string;
  onSelect: (key: string) => void;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const index = images.findIndex((image) => galleryImageKey(image) === selectedKey);
  const current = images[index];
  const close = useRef<HTMLButtonElement>(null);
  const keeper = useArtifactImageKeeper(images);
  const [marking, setMarking] = useState(false);
  const single = images.length < 2;
  const step = (delta: number) => {
    const next = images[(index + delta + images.length) % images.length];
    if (next) onSelect(galleryImageKey(next));
  };

  useEffect(() => {
    close.current?.focus();
  }, []);
  // Capture: the dialog popup stops arrow keys from bubbling to the page.
  useEventListener(
    single || marking ? null : document,
    "keydown",
    (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      // Leave modified arrows (back and forward) and caret moves in a field above the lightbox alone.
      if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
      if (isEditableTarget(event.target)) return;
      event.preventDefault();
      step(event.key === "ArrowLeft" ? -1 : 1);
    },
    true,
  );
  if (!current) return null;

  return (
    // While marking up, dismissing drops the marks and returns to the picture.
    <Dialog open onOpenChange={(next) => !next && (marking ? setMarking(false) : onClose())}>
      <DialogContent
        showCloseButton={false}
        onClick={(event) => {
          if (!marking && !(event.target as Element).closest("button")) onClose();
        }}
        className="flex h-[min(88vh,52rem)] w-[min(94vw,60rem)] max-w-none flex-col gap-0 overflow-visible bg-transparent p-0 shadow-none ring-0 sm:max-w-none"
      >
        <DialogTitle className="sr-only">{current.name}</DialogTitle>
        <div className="relative flex min-h-0 flex-1 items-center justify-center">
          <LightboxPicture
            key={selectedKey}
            image={current}
            keeper={keeper}
            marking={marking}
            onMark={() => setMarking(true)}
            onMarked={(sent) => (sent ? onClose() : setMarking(false))}
          />
          <DialogClose
            ref={close}
            render={
              <Button
                variant="floating"
                size="icon-sm"
                aria-label={t`Close image preview`}
                className="absolute end-2 top-2"
              />
            }
          >
            <X strokeWidth={1.8} />
          </DialogClose>
          {single || marking ? null : (
            <>
              <Button
                variant="floating"
                size="icon-lg"
                aria-label={t`Previous image`}
                onClick={() => step(-1)}
                className="absolute left-1 top-1/2 -translate-y-1/2 sm:-left-6"
              >
                <ChevronLeft strokeWidth={1.8} />
              </Button>
              <Button
                variant="floating"
                size="icon-lg"
                aria-label={t`Next image`}
                onClick={() => step(1)}
                className="absolute right-1 top-1/2 -translate-y-1/2 sm:-right-6"
              >
                <ChevronRight strokeWidth={1.8} />
              </Button>
            </>
          )}
        </div>
        {single || marking ? null : (
          <div className="mt-4 shrink-0 pb-1">
            <div className="relative h-24 overflow-hidden [perspective:900px]">
              {images.map((image, position) => {
                const offset = position - index;
                const distance = Math.abs(offset);
                if (distance > 3) return null;
                return (
                  <div
                    key={`${galleryImageKey(image)}-${position}`}
                    className="absolute left-1/2 top-1/2 transition-[transform,opacity] duration-300 ease-out motion-reduce:transition-none"
                    style={{
                      transform: `translate(-50%, -50%) translateX(${offset * 88}px) translateZ(${-distance * 28}px) scale(${1 - distance * 0.2})`,
                      opacity: distance === 0 ? 1 : 0.35,
                      zIndex: images.length - distance,
                    }}
                  >
                    <GalleryThumb
                      image={image}
                      active={distance === 0}
                      onSelect={() => onSelect(galleryImageKey(image))}
                      // Clipped neighbours stay out of the tab order; the arrows reach every image.
                      tabIndex={distance > 1 ? -1 : undefined}
                    />
                  </div>
                );
              })}
            </div>
            <div className="mt-1 flex justify-center gap-2 text-label text-muted-foreground">
              <span className="max-w-[60%] truncate">{current.name}</span>
              <span className="tabular-nums">
                {index + 1} / {images.length}
              </span>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
