import { mkdir, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = new URL("../../../", import.meta.url);
const path = (name: string) => fileURLToPath(new URL(name, root));
const sources = "packages/ui-tokens/assets/app-icons";

const variants = (await readdir(path(sources)))
  .filter((file) => file.endsWith(".png"))
  .map((file) => ({ id: file.slice(0, -4), square: path(`${sources}/${file}`) }));
const icons = [{ id: "default", square: path("apps/mobile/assets/icon.png") }, ...variants];

for (const dir of ["apps/mobile/assets/app-icons", "apps/web/public/app-icons"]) {
  await mkdir(path(dir), { recursive: true });
}
for (const { id, square } of icons) {
  // iPhone home screen icons top out at 60pt @3x, so 180px is the largest any device draws.
  await sharp(square)
    .resize(180)
    .png()
    .toFile(path(`apps/mobile/assets/app-icons/${id}.png`));
  await sharp(square)
    .resize(128)
    .webp({ quality: 88 })
    .toFile(path(`apps/web/public/app-icons/${id}.webp`));
}
