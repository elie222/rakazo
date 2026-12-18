import * as z from "zod";

/** A place on a picture as fractions of its width and height, so it holds at any size. */
const Fraction = z.number().min(0).max(1);
const ImageMarkPointSchema = z.tuple([Fraction, Fraction]);
export type ImageMarkPoint = z.infer<typeof ImageMarkPointSchema>;

export const IMAGE_MARKS_MAX = 20;
const IMAGE_MARK_STROKE_POINTS_MAX = 500;
export const IMAGE_MARK_NOTE_MAX_LENGTH = 500;
/** Marks are drawn into the picture, so they keep one colour whatever the app's theme. */
export const IMAGE_MARK_COLOR = "#ff3b30";
export const IMAGE_MARK_EDGE_COLOR = "#ffffff";
/** A white edge under the red line keeps marks visible on any picture, as stroke widths in pixels. */
export const IMAGE_MARK_LAYERS = [
  [IMAGE_MARK_EDGE_COLOR, 6],
  [IMAGE_MARK_COLOR, 3],
] as const;

/** A line drawn by hand, a region, or a pin; each is drawn with its number on the marked copy. */
const ImageMarkSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("stroke"),
    points: z.array(ImageMarkPointSchema).min(2).max(IMAGE_MARK_STROKE_POINTS_MAX),
  }),
  z.strictObject({ kind: z.literal("box"), from: ImageMarkPointSchema, to: ImageMarkPointSchema }),
  z.strictObject({ kind: z.literal("pin"), at: ImageMarkPointSchema }),
]);
export type ImageMark = z.infer<typeof ImageMarkSchema>;
export const ImageMarksSchema = z.array(ImageMarkSchema).min(1).max(IMAGE_MARKS_MAX);

/** A GIF may be animated, and marks are placed on one frame, so only other pictures are marked up. */
export const isMarkableImageMimeType = (mimeType: string) => mimeType !== "image/gif";

/** Points closer than this, as a share of the picture, add nothing to a line. */
const STROKE_STEP = 0.004;
/** A region narrower than this either way was a tap or a straight line, not a region. */
const BOX_MIN = 0.01;

/** Where a mark's number sits: its start, its top left corner, or where it was pinned. */
export function imageMarkAnchor(mark: ImageMark): ImageMarkPoint {
  if (mark.kind === "stroke") return mark.points[0] ?? [0, 0];
  if (mark.kind === "box")
    return [Math.min(mark.from[0], mark.to[0]), Math.min(mark.from[1], mark.to[1])];
  return mark.at;
}

/** A region's top left corner and its size, whichever corner it was drawn from. */
export function imageMarkBox(mark: Extract<ImageMark, { kind: "box" }>) {
  const [x, y] = imageMarkAnchor(mark);
  return {
    x,
    y,
    width: Math.abs(mark.to[0] - mark.from[0]),
    height: Math.abs(mark.to[1] - mark.from[1]),
  };
}

/** Where (x, y) falls in a picture shown `width` by `height`, kept inside it. */
export function imageMarkPointAt(
  x: number,
  y: number,
  width: number,
  height: number,
): ImageMarkPoint {
  const share = (value: number, size: number) => Math.min(1, Math.max(0, value / (size || 1)));
  return [share(x, width), share(y, height)];
}

/** A mark being drawn, moved on to `at`: a line gains a point, a region's far corner follows. */
export function extendImageMark(mark: ImageMark, at: ImageMarkPoint): ImageMark {
  if (mark.kind === "box") return { ...mark, to: at };
  if (mark.kind === "pin") return mark;
  const last = mark.points.at(-1);
  if (
    mark.points.length >= IMAGE_MARK_STROKE_POINTS_MAX ||
    (last && Math.hypot(at[0] - last[0], at[1] - last[1]) < STROKE_STEP)
  )
    return mark;
  return { ...mark, points: [...mark.points, at] };
}

/** The mark once the finger or pointer lifts, or null when it was too small to mean anything. */
export function finishedImageMark(mark: ImageMark): ImageMark | null {
  if (mark.kind === "stroke") return mark.points.length < 2 ? null : mark;
  if (
    mark.kind === "box" &&
    (Math.abs(mark.to[0] - mark.from[0]) < BOX_MIN || Math.abs(mark.to[1] - mark.from[1]) < BOX_MIN)
  )
    return null;
  return mark;
}

/** The message that asks for the edit: each written note under its mark's number. */
export function imageMarkupMessage(notes: readonly string[]): string {
  return notes
    .map((note, index) => ({ note: note.trim(), number: index + 1 }))
    .filter(({ note }) => note)
    .map(({ note, number }) => `${number}. ${note}`)
    .join("\n");
}
