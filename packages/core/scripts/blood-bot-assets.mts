// Rasterize the same organic shapes and eyes as the web and mobile clients at build time.
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { BOT_COLOR_LIST } from "@rakazo/contracts";
import {
  avatarEyeRects,
  avatarIdentitySeed,
  ORGANIC_AVATAR_EYES,
  ORGANIC_AVATAR_LOOKS,
  ORGANIC_AVATAR_VIEWBOX,
  organicAvatarPath,
  organicAvatarSampleIdentity,
} from "../src/avatars/avatar-shape.ts";
import { botEyeTone } from "../src/avatars/bot-avatar-colors.ts";
import {
  SHIPPED_BOT_AVATAR_EYES,
  SHIPPED_BOT_AVATAR_VIEWBOX,
  shippedBotAvatarShapePath,
} from "../src/avatars/bot-avatar-shapes.ts";
import { illustratedAvatar } from "../src/avatars/illustrated-avatar.ts";

const sharp = createRequire(new URL("../../packages/ui-tokens/package.json", import.meta.url))(
  "sharp",
);
const palette = BOT_COLOR_LIST.map(({ hex, name, previousHex }) => ({
  hex,
  name,
  previousHex,
  r: parseInt(hex.slice(1, 3), 16),
  g: parseInt(hex.slice(3, 5), 16),
  b: parseInt(hex.slice(5), 16),
}));
await writeFile(`${process.argv[2]}/palette.json`, JSON.stringify(palette));
for (const [color, { hex }] of palette.entries()) {
  for (const [index, style] of ["graphic", "matte"].entries()) {
    const svg = illustratedAvatar(style, hex, "", false);
    if (!svg) throw Error("Missing shared portrait");
    await writeFile(
      `${process.argv[2]}/${color * 18 + 16 + index}.rgba`,
      await sharp(Buffer.from(svg)).resize(128, 128).ensureAlpha().raw().toBuffer(),
    );
  }
  for (let shape = 0; shape < 16; shape++) {
    const family = ORGANIC_AVATAR_LOOKS[shape];
    const organic = family !== undefined;
    const box = organic ? ORGANIC_AVATAR_VIEWBOX : SHIPPED_BOT_AVATAR_VIEWBOX;
    const path = organic
      ? organicAvatarPath(avatarIdentitySeed(organicAvatarSampleIdentity(family)))
      : shippedBotAvatarShapePath(shape - 8);
    const ink = botEyeTone(hex) === "dark" ? "#222" : "#fff";
    const eyes = avatarEyeRects(organic ? ORGANIC_AVATAR_EYES : SHIPPED_BOT_AVATAR_EYES)
      .map(
        ({ x, y, width, height, rx }) =>
          `<rect fill="${ink}" x="${x}" y="${y}" width="${width}" height="${height}" rx="${rx}"/>`,
      )
      .join("");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}" width="128" height="128"><path fill="${hex}" stroke="#0002" stroke-width="1" d="${path}"/>${eyes}</svg>`;
    await writeFile(
      `${process.argv[2]}/${color * 18 + shape}.rgba`,
      await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer(),
    );
  }
}

// Use the same Lucide paths as the desktop app. No web runtime ships in the app.
const fromWeb = createRequire(new URL("../../packages/ui-web/package.json", import.meta.url));
const icons = fromWeb("lucide-react");
const { createElement } = fromWeb("react");
const { renderToStaticMarkup } = fromWeb("react-dom/server");
const glyphs = {
  "sidebar.left": "PanelLeftClose",
  magnifyingglass: "Search",
  bell: "Bell",
  "bell.fill": "Bell",
  plus: "Plus",
  desktopcomputer: "Monitor",
  xmark: "X",
  ellipsis: "Ellipsis",
  "chevron.left": "ChevronLeft",
  powerplug: "Plug",
  lock: "Lock",
  "chevron.down": "ChevronDown",
  "chevron.right": "ChevronRight",
  "arrow.up": "ArrowUp",
};
for (const [key, name] of Object.entries(glyphs)) {
  for (const theme of ["dark", "light"]) {
    const color = theme === "dark" ? "#dedede" : "#424242";
    const svg = renderToStaticMarkup(
      createElement(icons[name], {
        size: 16,
        strokeWidth: 1.55,
        color,
        fill: key === "bell.fill" ? color : "none",
      }),
    );
    await writeFile(
      `${process.argv[2]}/${theme}-${key}.rgba`,
      await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer(),
    );
  }
}
await writeFile(`${process.argv[2]}/symbols.json`, JSON.stringify(Object.keys(glyphs)));

// Reuse the website artwork and the bundled Workspace marks. Never fetch arbitrary catalog URLs.
const { mcpAppLogo } = await import("../src/integrations/mcp-app-logos.ts");
const marks = new Map<string, Buffer>();
for (const name of [
  "github",
  "gmail",
  "googlecalendar",
  "linear",
  "notion",
  "slack",
  "telegram",
  "whatsapp",
  "microsoftteams",
  "imessage",
  "wix",
]) {
  marks.set(
    name,
    await readFile(
      new URL(`../../../apps/www/src/components/brand-logos/${name}.svg`, import.meta.url),
    ),
  );
}
for (const name of ["drive", "docs", "sheets", "slides"]) {
  const url = mcpAppLogo(`https://${name}mcp.googleapis.com/mcp`);
  if (url) marks.set(`google${name}`, Buffer.from(url.split(",")[1], "base64"));
}
marks.set(
  "mail",
  Buffer.from(renderToStaticMarkup(createElement(icons.Mail, { size: 24, color: "#287ae8" }))),
);
for (const [name, svg] of marks) {
  await writeFile(
    `${process.argv[2]}/mark-${name}.rgba`,
    await sharp(svg, { density: 216 })
      .resize(48, 48, { fit: "contain", background: "#0000" })
      .ensureAlpha()
      .raw()
      .toBuffer(),
  );
}
await writeFile(`${process.argv[2]}/marks.json`, JSON.stringify([...marks.keys()]));
