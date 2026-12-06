import type { ImageMark, ImageMarkPoint } from "@rakazo/contracts";
import {
  ATTACHMENT_MAX_BYTES,
  IMAGE_MARK_COLOR,
  IMAGE_MARK_EDGE_COLOR,
  imageMarkAnchor,
} from "@rakazo/contracts";

const MAX_INPUT_PIXELS = 100_000_000;
const JPEG_QUALITIES = [90, 80, 70];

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
  marks.forEach((mark, index) => {
    if (mark.kind === "stroke")
      shapes.push(
        `<polyline points="${mark.points
          .map(at)
          .map(([x, y]) => `${round(x)},${round(y)}`)
          .join(" ")}"/>`,
      );
    else if (mark.kind === "box") {
      const [left, top] = at(imageMarkAnchor(mark));
      const [x1, y1] = at(mark.from);
      const [x2, y2] = at(mark.to);
      shapes.push(
        `<rect x="${round(left)}" y="${round(top)}" width="${round(Math.abs(x2 - x1))}" height="${round(Math.abs(y2 - y1))}"/>`,
      );
    }
    badges.push(badge(index + 1, ...inside(at(imageMarkAnchor(mark))), radius));
  });
  const group = (color: string, strokeWidth: number) =>
    `<g fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">${shapes.join("")}</g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${group(IMAGE_MARK_EDGE_COLOR, line * 2)}${group(IMAGE_MARK_COLOR, line)}${badges.join("")}</svg>`;
}

/**
 * A copy of the picture, turned upright as it is shown, with the marks drawn over it at its own
 * size. Kept in the picture's format where it can be, else as a JPEG within `maxBytes`, the
 * deployment's upload limit.
 */
export async function renderImageMarkup(
  bytes: Uint8Array,
  marks: readonly ImageMark[],
  maxBytes = ATTACHMENT_MAX_BYTES,
): Promise<{ bytes: Uint8Array; mimeType: "image/png" | "image/jpeg" | "image/webp" }> {
  // sharp is a native addon; load it only when a picture is marked up.
  const { default: sharp } = await import("sharp");
  const upright = await sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS, animated: false })
    .rotate()
    .toBuffer({ resolveWithObject: true });
  const { width, height, format } = upright.info;
  const marked = sharp(upright.data).composite([
    { input: Buffer.from(imageMarkupSvg(marks, width, height)), top: 0, left: 0 },
  ]);
  if (format === "png" || format === "webp") {
    const kept = await (format === "png" ? marked.clone().png() : marked.clone().webp()).toBuffer();
    if (kept.byteLength <= maxBytes)
      return { bytes: kept, mimeType: format === "png" ? "image/png" : "image/webp" };
  }
  for (const quality of JPEG_QUALITIES) {
    const jpeg = await marked
      .clone()
      .flatten({ background: "#ffffff" })
      .jpeg({ quality })
      .toBuffer();
    if (jpeg.byteLength <= maxBytes) return { bytes: jpeg, mimeType: "image/jpeg" };
  }
  throw new Error("Marked image is too large");
}
