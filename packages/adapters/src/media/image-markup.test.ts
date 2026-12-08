import { expect, it } from "vitest";
import { ImageMarkupError, imageMarkupSvg, renderImageMarkup } from "./image-markup.js";

async function pixel(bytes: Uint8Array, x: number, y: number) {
  const { default: sharp } = await import("sharp");
  const { data, info } = await sharp(bytes)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const at = (y * info.width + x) * info.channels;
  return [data[at], data[at + 1], data[at + 2]];
}

it("draws marks at the picture's own size, turned upright as it is shown, and leaves the rest", async () => {
  const { default: sharp } = await import("sharp");
  // Stored 100 wide and 200 tall, shown 200 wide and 100 tall: EXIF orientation 6 turns it.
  const photo = await sharp({
    create: { width: 100, height: 200, channels: 3, background: "#ffffff" },
  })
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer();
  const marked = await renderImageMarkup(photo, [
    { kind: "box", from: [0.6, 0.2], to: [0.9, 0.8] },
  ]);
  expect(marked.mimeType).toBe("image/jpeg");
  expect(await sharp(marked.bytes).metadata()).toMatchObject({ width: 200, height: 100 });
  // The box's right edge runs down x = 180 of the upright picture.
  const [red, green, blue] = await pixel(marked.bytes, 180, 60);
  expect(red).toBeGreaterThan(200);
  expect(green).toBeLessThan(120);
  expect(blue).toBeLessThan(120);
  // Inside the box and away from the marks the picture is unchanged.
  expect(await pixel(marked.bytes, 150, 60)).toEqual([255, 255, 255]);
  expect(await pixel(marked.bytes, 30, 60)).toEqual([255, 255, 255]);
});

it("keeps a PNG a PNG with every mark numbered", async () => {
  const { default: sharp } = await import("sharp");
  const picture = await sharp({
    create: { width: 300, height: 300, channels: 4, background: "#00000000" },
  })
    .png()
    .toBuffer();
  const marked = await renderImageMarkup(picture, [
    {
      kind: "stroke",
      points: [
        [0.1, 0.1],
        [0.3, 0.3],
        [0.5, 0.1],
      ],
    },
    { kind: "pin", at: [0.8, 0.8] },
  ]);
  expect(marked.mimeType).toBe("image/png");
  // The pin's badge is filled where it was placed.
  const { data, info } = await sharp(marked.bytes).raw().toBuffer({ resolveWithObject: true });
  const at = (240 * info.width + 232) * info.channels;
  expect(data[at + 3]).toBe(255);
  expect(data[at]).toBeGreaterThan(200);
});

it("keeps a mark's number over a later mark's line that crosses it", async () => {
  const { default: sharp } = await import("sharp");
  const picture = await sharp({
    create: { width: 300, height: 300, channels: 3, background: "#ffffff" },
  })
    .png()
    .toBuffer();
  const marked = await renderImageMarkup(picture, [
    { kind: "pin", at: [0.5, 0.5] },
    {
      kind: "stroke",
      points: [
        [0.2, 0.5],
        [0.8, 0.5],
      ],
    },
  ]);
  // Inside the pin's badge and left of its digit, where the line's white edge would run.
  const [red, green, blue] = await pixel(marked.bytes, 143, 152);
  expect(red).toBeGreaterThan(200);
  expect(green).toBeLessThan(120);
  expect(blue).toBeLessThan(120);
});

it("shrinks a picture that stays over the limit as a JPEG at full size", async () => {
  const { default: sharp } = await import("sharp");
  const noise = Buffer.alloc(800 * 800 * 3);
  let state = 1;
  for (let at = 0; at < noise.length; at++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    noise[at] = state & 255;
  }
  const picture = await sharp(noise, { raw: { width: 800, height: 800, channels: 3 } })
    .png()
    .toBuffer();
  const marks = [{ kind: "pin" as const, at: [0.5, 0.5] as [number, number] }];
  const full = await sharp(picture).jpeg({ quality: 70 }).toBuffer();
  const marked = await renderImageMarkup(picture, marks, Math.round(full.byteLength * 0.7));
  expect(marked.mimeType).toBe("image/jpeg");
  expect(marked.bytes.byteLength).toBeLessThanOrEqual(Math.round(full.byteLength * 0.7));
  expect((await sharp(marked.bytes).metadata()).width).toBeLessThan(800);
});

it("refuses an animated picture, whose marks were placed on one frame", async () => {
  const { default: sharp } = await import("sharp");
  const frame = (background: string) =>
    sharp({ create: { width: 20, height: 20, channels: 3, background } })
      .png()
      .toBuffer();
  const animated = await sharp([await frame("#ffffff"), await frame("#000000")], {
    join: { animated: true },
  })
    .gif()
    .toBuffer();
  await expect(renderImageMarkup(animated, [{ kind: "pin", at: [0.5, 0.5] }])).rejects.toThrow(
    "animated",
  );
});

it("refuses bytes that are not a picture as the caller's mistake", async () => {
  await expect(
    renderImageMarkup(Buffer.from("not a picture"), [{ kind: "pin", at: [0.5, 0.5] }]),
  ).rejects.toBeInstanceOf(ImageMarkupError);
});

it("keeps the numbers of marks placed at one spot all visible, and a pin's true point marked", () => {
  const same = { kind: "pin" as const, at: [0.5, 0.5] as [number, number] };
  const svg = imageMarkupSvg([same, same], 300, 300);
  const centres = [...svg.matchAll(/<circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)" fill/g)];
  // Two true-point dots at the pin, then two badges that do not cover each other.
  expect(centres).toHaveLength(4);
  const [badgeA, badgeB] = centres.slice(2).map((m) => [Number(m[1]), Number(m[2]), Number(m[3])]);
  expect(Math.hypot(badgeA![0]! - badgeB![0]!, badgeA![1]! - badgeB![1]!)).toBeGreaterThan(
    badgeA![2]! * 1.6,
  );
});
