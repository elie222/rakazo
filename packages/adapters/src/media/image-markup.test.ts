import { expect, it } from "vitest";
import { renderImageMarkup } from "./image-markup.js";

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
