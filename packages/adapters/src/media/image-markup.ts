import type { ImageMark, ImageMarkPoint } from "@rakazo/contracts";
import {
  ATTACHMENT_MAX_BYTES,
  IMAGE_MARK_COLOR,
  IMAGE_MARK_EDGE_COLOR,
  imageMarkAnchor,
  imageMarkBox,
} from "@rakazo/contracts";
import type Sharp from "sharp";

/** The most pixels a picture may have for a copy to be made of it. */
export const MAX_INPUT_PIXELS = 100_000_000;
/** The most pixels held decoded at once while a copy is encoded as a JPEG. */
const RAW_PIXELS_MAX = 25_000_000;
const JPEG_QUALITIES = [90, 80, 70];
/** Each size tried in turn, as a share of the picture's own, until the copy fits. */
const JPEG_SCALES = [1, 0.7, 0.5, 0.35];

/** Which of a seven-segment digit's segments light up, a to g. */
const DIGIT_SEGMENTS = [
  "abcdef",
  "bc",
  "abdeg",
  "abcdg",
  "bcfg",
  "acdfg",
  "acdefg",
  "abc",
  "abcdefg",
  "abcdfg",
];
/** Each segment's ends in a digit one unit wide and two high. */
const SEGMENT_ENDS: Record<string, [number, number, number, number]> = {
  a: [0, 0, 1, 0],
  b: [1, 0, 1, 1],
  c: [1, 1, 1, 2],
  d: [0, 2, 1, 2],
  e: [0, 1, 0, 2],
  f: [0, 0, 0, 1],
  g: [0, 1, 1, 1],
};

const round = (value: number) => Math.round(value * 10) / 10;

/** A mark's number in a filled circle centred at (x, y), drawn with paths so no font is needed. */
function badge(number: number, x: number, y: number, radius: number): string {
  const digits = String(number).split("").map(Number);
  const height = radius * 0.9;
  const width = height / 2;
  const gap = width * 0.6;
  const stroke = radius * 0.2;
  const total = digits.length * width + (digits.length - 1) * gap;
  const lines = digits.flatMap((digit, position) => {
    const left = x - total / 2 + position * (width + gap);
    const top = y - height / 2;
    return [...(DIGIT_SEGMENTS[digit] ?? "")].map((segment) => {
      const [x1, y1, x2, y2] = SEGMENT_ENDS[segment]!;
      return `M${round(left + x1 * width)} ${round(top + (y1 * height) / 2)}L${round(left + x2 * width)} ${round(top + (y2 * height) / 2)}`;
    });
  });
  return [
    `<circle cx="${round(x)}" cy="${round(y)}" r="${round(radius)}" fill="${IMAGE_MARK_COLOR}" stroke="${IMAGE_MARK_EDGE_COLOR}" stroke-width="${round(stroke)}"/>`,
    `<path d="${lines.join("")}" stroke="${IMAGE_MARK_EDGE_COLOR}" stroke-width="${round(stroke)}" stroke-linecap="round" fill="none"/>`,
  ].join("");
}

/**
 * The marks as an SVG the size of the picture: each line and region in red with a white edge, and
 * every mark's number in a badge, at its start, its top left corner, or where it was pinned.
 */
export function imageMarkupSvg(marks: readonly ImageMark[], width: number, height: number) {
  const line = Math.max(3, Math.round(Math.min(width, height) / 150));
  const radius = line * 4;
  const at = ([x, y]: ImageMarkPoint): [number, number] => [x * width, y * height];
  const inside = ([x, y]: [number, number]): [number, number] => [
    Math.min(Math.max(x, radius), width - radius),
    Math.min(Math.max(y, radius), height - radius),
  ];
  const shapes: string[] = [];
  const badges: string[] = [];
  const dots: string[] = [];
  const placed: Array<[number, number]> = [];
  // A badge that would cover an earlier one steps right (then down at the edge) until it is clear.
  const clear = (start: [number, number]): [number, number] => {
    let [x, y] = start;
    for (let tries = 0; tries < 2 * placed.length + 1; tries++) {
      if (!placed.some(([px, py]) => Math.hypot(px - x, py - y) < radius * 1.6)) break;
      x += radius * 1.8;
      if (x > width - radius) {
        x = radius;
        y += radius * 1.8;
      }
      [x, y] = inside([x, y]);
    }
    return [x, y];
  };
  marks.forEach((mark, index) => {
    if (mark.kind === "stroke")
      shapes.push(
        `<polyline points="${mark.points
          .map(at)
          .map(([x, y]) => `${round(x)},${round(y)}`)
          .join(" ")}"/>`,
      );
    else if (mark.kind === "box") {
      const box = imageMarkBox(mark);
      shapes.push(
        `<rect x="${round(box.x * width)}" y="${round(box.y * height)}" width="${round(box.width * width)}" height="${round(box.height * height)}"/>`,
      );
    }
    const anchor = at(imageMarkAnchor(mark));
    const centre = clear(inside(anchor));
    placed.push(centre);
    if (mark.kind === "pin")
      dots.push(
        `<circle cx="${round(anchor[0])}" cy="${round(anchor[1])}" r="${round(line * 1.2)}" fill="${IMAGE_MARK_COLOR}" stroke="${IMAGE_MARK_EDGE_COLOR}" stroke-width="${round(line * 0.5)}"/>`,
      );
    badges.push(badge(index + 1, ...centre, radius));
  });
  const group = (color: string, strokeWidth: number) =>
    `<g fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">${shapes.join("")}</g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${group(IMAGE_MARK_EDGE_COLOR, line * 2)}${group(IMAGE_MARK_COLOR, line)}${dots.join("")}${badges.join("")}</svg>`;
}

/** Sharp's messages for bytes it cannot read; any other failure is ours and is not the picture's fault. */
const DECODE_FAILURE =
  /\binput (?:buffer|file|image)\b|unsupported image format|pixel limit|vips(?:jpeg|png|webp|gif|foreign)|corrupt|truncated|bad seek|premature end/i;

function isDecodeFailure(error: unknown) {
  return error instanceof Error && DECODE_FAILURE.test(error.message);
}

/** A picture that cannot be marked up, whose message is fit to show the person who tried. */
export class ImageMarkupError extends Error {}

/**
 * A copy of the picture, turned upright as it is shown, with the marks drawn over it at its own
 * size. Kept in the picture's format where it can be, else as a JPEG within `maxBytes`, the
 * deployment's upload limit, at a smaller size if it must. An animated picture is refused, for the
 * marks were placed on one of its frames.
 */
export async function renderImageMarkup(
  bytes: Uint8Array,
  marks: readonly ImageMark[],
  maxBytes = ATTACHMENT_MAX_BYTES,
): Promise<{ bytes: Uint8Array; mimeType: "image/png" | "image/jpeg" | "image/webp" }> {
  // sharp is a native addon; load it only when a picture is marked up.
  const { default: sharp } = await import("sharp");
  try {
    return await renderMarked(sharp, bytes, marks, maxBytes);
  } catch (error) {
    if (error instanceof ImageMarkupError || !isDecodeFailure(error)) throw error;
    throw new ImageMarkupError("This picture can't be marked up.", { cause: error });
  }
}

async function renderMarked(
  sharp: typeof Sharp,
  bytes: Uint8Array,
  marks: readonly ImageMark[],
  maxBytes: number,
) {
  const input = { limitInputPixels: MAX_INPUT_PIXELS };
  const stored = await sharp(bytes, { ...input, animated: true }).metadata();
  if ((stored.pages ?? 1) > 1)
    throw new ImageMarkupError("An animated picture can't be marked up.");
  const turned = (stored.orientation ?? 1) >= 5;
  const uprightWidth = (turned ? stored.height : stored.width) ?? 0;
  const uprightHeight = (turned ? stored.width : stored.height) ?? 0;
  // The picture upright, drawn on at the size it is then made, in one pass over the stored bytes.
  const marked = (scale: number) => {
    const width = Math.max(1, Math.round(uprightWidth * scale));
    const height = Math.max(1, Math.round(uprightHeight * scale));
    const upright = sharp(bytes, { ...input, animated: false }).rotate();
    return (scale === 1 ? upright : upright.resize(width, height, { fit: "fill" })).composite([
      { input: Buffer.from(imageMarkupSvg(marks, width, height)), top: 0, left: 0 },
    ]);
  };
  if (
    (stored.format === "png" || stored.format === "webp") &&
    uprightWidth * uprightHeight <= RAW_PIXELS_MAX
  ) {
    const full = marked(1);
    const kept = await (stored.format === "png" ? full.png() : full.webp()).toBuffer();
    if (kept.byteLength <= maxBytes)
      return {
        bytes: kept,
        mimeType: stored.format === "png" ? "image/png" : "image/webp",
      } as const;
  }
  for (const scale of JPEG_SCALES) {
    if (uprightWidth * uprightHeight * scale * scale > RAW_PIXELS_MAX) continue;
    // Drawn once per size, then only encoded for each quality.
    const { data, info } = await marked(scale)
      .flatten({ background: "#ffffff" })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const { width, height, channels } = info;
    for (const quality of JPEG_QUALITIES) {
      const jpeg = await sharp(data, { raw: { width, height, channels } })
        .jpeg({ quality })
        .toBuffer();
      if (jpeg.byteLength <= maxBytes) return { bytes: jpeg, mimeType: "image/jpeg" } as const;
    }
  }
  throw new ImageMarkupError("This picture is too large to mark up.");
}
