import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@rakazo/ui-web";
import { cn } from "@rakazo/ui-web/lib/utils";
import { Download } from "lucide-react";
import type { ReactNode } from "react";
import { useRef } from "react";
import { downloadArtifactUrl, downloadBlob } from "../../../lib/pages/artifact-open";

const EXPORT_SIZE = 512;

const MIME_EXTENSIONS: Record<string, string> = {
  "image/webp": "webp",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/avif": "avif",
};

function avatarFileBase(name?: string): string {
  const slug = name
    ?.trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return slug ? `${slug}-avatar` : "avatar";
}

function rasterExtension(src: string): string {
  const match = /^data:(image\/[a-z0-9+.-]+)[;,]/i.exec(src);
  if (match?.[1]) return MIME_EXTENSIONS[match[1].toLowerCase()] ?? "png";
  return "png";
}

function rasterizeToPng(src: string, fileName: string, fallback: () => void): void {
  const img = new Image();
  img.onload = () => {
    const canvas = document.createElement("canvas");
    canvas.width = EXPORT_SIZE;
    canvas.height = EXPORT_SIZE;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      fallback();
      return;
    }
    ctx.drawImage(img, 0, 0, EXPORT_SIZE, EXPORT_SIZE);
    canvas.toBlob((blob) => {
      if (blob) downloadBlob(fileName, blob);
      else fallback();
    }, "image/png");
  };
  img.onerror = fallback;
  img.src = src;
}

function serializeInlineSvg(svg: SVGSVGElement): string {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.setAttribute("width", String(EXPORT_SIZE));
  clone.setAttribute("height", String(EXPORT_SIZE));
  const origElements = svg.querySelectorAll("*");
  const cloneElements = clone.querySelectorAll("*");
  for (let index = origElements.length - 1; index >= 0; index -= 1) {
    const orig = origElements[index];
    const copy = cloneElements[index];
    if (!orig || !copy) continue;
    const computed = window.getComputedStyle(orig);
    if (
      computed.display === "none" ||
      computed.visibility === "hidden" ||
      computed.opacity === "0"
    ) {
      copy.remove();
      continue;
    }
    if (computed.fill && computed.fill !== "none") copy.setAttribute("fill", computed.fill);
    if (computed.stroke && computed.stroke !== "none") copy.setAttribute("stroke", computed.stroke);
  }
  return new XMLSerializer().serializeToString(clone);
}

/** Exports the rendered avatar inside `root` as an image file download. */
export function downloadAvatarFromElement(root: HTMLElement | null, name?: string): boolean {
  if (!root) return false;
  const base = avatarFileBase(name);
  const img = root.querySelector<HTMLImageElement>("img");
  if (img?.src) {
    if (img.src.startsWith("data:image/svg+xml")) {
      rasterizeToPng(img.src, `${base}.png`, () => downloadArtifactUrl(`${base}.svg`, img.src));
      return true;
    }
    downloadArtifactUrl(`${base}.${rasterExtension(img.src)}`, img.src);
    return true;
  }
  const svg = root.querySelector<SVGSVGElement>("svg");
  if (!svg) return false;
  const markup = serializeInlineSvg(svg);
  const svgUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
  rasterizeToPng(svgUrl, `${base}.png`, () =>
    downloadBlob(`${base}.svg`, new Blob([markup], { type: "image/svg+xml;charset=utf-8" })),
  );
  return true;
}

/** Wraps a rendered avatar so right-clicking offers a Download option. */
export function AvatarDownloadMenu({
  name,
  disabled,
  className,
  children,
}: {
  name?: string;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const containerRef = useRef<HTMLSpanElement>(null);
  return (
    <ContextMenu disabled={disabled}>
      <ContextMenuTrigger
        onContextMenu={(event) => event.stopPropagation()}
        render={<span ref={containerRef} className={cn("inline-flex shrink-0", className)} />}
      >
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent aria-label={t`Avatar actions`}>
        <ContextMenuItem onClick={() => downloadAvatarFromElement(containerRef.current, name)}>
          <Download />
          <Trans>Download avatar</Trans>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
