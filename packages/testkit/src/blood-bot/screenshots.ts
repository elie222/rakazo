import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PNG } from "pngjs";

export interface Frame {
  rail: number;
  connected: boolean;
  name: string;
  sequence: number;
  transcript: string[];
  labels: string[];
  buttons: string[];
  draft: string;
  streams: string[];
}

export function emptyFrame(): Frame {
  return {
    connected: false,
    rail: 0,
    name: "",
    sequence: 0,
    transcript: [],
    labels: [],
    buttons: [],
    draft: "",
    streams: [],
  };
}

export async function saveFrame(dir: string, name: string, dimensions: number[]) {
  const bytes = await readFile(resolve(dir, "frame.bgra"));
  const [width, height] = dimensions;
  assert(width && height && bytes.length === width * height * 4);
  for (let i = 0; i < bytes.length; i += 4) {
    const b = bytes[i]!;
    bytes[i] = bytes[i + 2]!;
    bytes[i + 2] = b;
  }
  const image = new PNG({ width, height });
  image.data = bytes;
  await writeFile(resolve(dir, `${name}.png`), PNG.sync.write(image));
  assert(image.width >= 820 && image.height >= 540);
  assert(new Set(image.data).size > 32);
  assert.equal(image.data[(image.width * 5 + image.width - 4) * 4 + 3], 255);
  console.log("Captured", name, image.width, image.height);
}

export async function writeGallery(dir: string, screenshots: string[]) {
  const cards = await Promise.all(
    screenshots.map(async (name) => {
      const bytes = await readFile(resolve(dir, `${name}.png`));
      return `<figure><figcaption>${name.replace(/^\d+-/, "").replaceAll("-", " ")}</figcaption><img alt="${name}" src="data:image/png;base64,${bytes.toString("base64")}"></figure>`;
    }),
  );
  await writeFile(
    resolve(dir, "index.html"),
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Blood Bot · Local verification</title>
 <style>body{background:#f5f5f5;color:#161616;margin:5vw auto;max-width:1120px;padding:0 3vw;font:16px system-ui}figure{margin:3em 0}figcaption{font-weight:600;text-transform:capitalize;margin-bottom:12px}img{width:100%;border-radius:14px;box-shadow:0 3px 18px #0001}</style>
 <h1>Blood Bot</h1><p>${screenshots.length} native window captures from a local Rakazo session with the Pi runtime and model emulator.</p>${cards.join("")}</html>`,
  );
}
