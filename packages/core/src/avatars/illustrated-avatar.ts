import type { AvatarWardrobe, BotAvatarSet } from "@rakazo/contracts";
import {
  AVATAR_HATS,
  AVATAR_PROPS,
  BIRD_OUTFITS,
  isIllustratedSet,
  parseBotAvatarValue,
  parseWardrobe,
  wardrobeValue,
} from "@rakazo/contracts";
import { ellipse, group as g, line, pair, path } from "./avatar-svg.js";
import { birdArt } from "./bird-art.js";
import { resolvePersonaColorDef, shippedHash } from "./bot-avatar-colors.js";

export const avatarPackSamples = [
  wardrobeValue("#FF781C", { prop: "mail", hat: "none", outfit: "pilot" }),
  wardrobeValue("#1CC3B0", { prop: "coffee", hat: "sprout", outfit: "gardener" }),
  wardrobeValue("#A97EFE", { prop: "record", hat: "headphones", outfit: "dj" }),
].map((color, index) => ({ color, identity: `portrait-${index}` }));
const defaultHats: Partial<Record<AvatarWardrobe["prop"], AvatarWardrobe["hat"]>> = {
  coffee: "sprout",
  camera: "flower",
  rocket: "wizard",
  record: "headphones",
  gift: "beanie",
  globe: "rain",
};
const automaticProps = AVATAR_PROPS.filter((prop) => prop !== "none");
function avatarWardrobe(identity: string, value: string): AvatarWardrobe {
  const saved = parseWardrobe(value);
  if (saved) return saved.wardrobe;
  const seed = shippedHash(identity);
  const prop = automaticProps[seed % automaticProps.length]!;
  return {
    prop,
    hat: defaultHats[prop] ?? "none",
    outfit: BIRD_OUTFITS[seed % BIRD_OUTFITS.length]!,
  };
}

/** Restoring a bot assigns a new id, so pin the outfit its old id selected. */
export function restoredAvatarColor({
  id,
  color,
  avatarSet,
}: {
  id: string;
  color: string;
  avatarSet?: string | null;
}) {
  if (!isIllustratedSet(avatarSet) || parseWardrobe(color)) return color;
  const parsed = parseBotAvatarValue(color);
  return parsed.kind === "color" ? wardrobeValue(parsed.color, avatarWardrobe(id, color)) : color;
}

export function wardrobeChoices(set: BotAvatarSet, value: string, identity: string) {
  const parsed = parseBotAvatarValue(value);
  if (parsed.kind !== "color") return [];
  const wardrobe = avatarWardrobe(identity, value);
  const color = resolvePersonaColorDef(identity, parsed.color).hex;
  function group<K extends keyof AvatarWardrobe>(
    key: K,
    items: readonly AvatarWardrobe[K][],
    preview?: (item: AvatarWardrobe[K]) => string,
  ): {
    key: K;
    items: {
      item: AvatarWardrobe[keyof AvatarWardrobe];
      selected: boolean;
      value: string;
      art: string;
    }[];
  } {
    return {
      key,
      items: items.map((item) => {
        const value = wardrobeValue(color, { ...wardrobe, [key]: item });
        return {
          item,
          selected: wardrobe[key] === item,
          value,
          art: preview?.(item) ?? illustratedAvatar(set, value, identity)!,
        };
      }),
    };
  }
  if (set === "birds") return [group("outfit", BIRD_OUTFITS)];
  return set === "graphic" || set === "matte"
    ? [
        group("hat", AVATAR_HATS, (item) => itemArt(hats[item].art, hats[item].box)),
        group("prop", ["none", ...automaticProps], (item) =>
          itemArt(accessories[item].art, "39 64 122 122"),
        ),
      ]
    : [];
}

function mix(hex: string, target: number, amount: number) {
  const full =
    hex.length === 4
      ? hex
          .slice(1)
          .split("")
          .map((v) => v + v)
          .join("")
      : hex.slice(1);
  return (
    "#" +
    full.replace(/../g, (pair) =>
      Math.round(Number.parseInt(pair, 16) * (1 - amount) + target * amount)
        .toString(16)
        .padStart(2, "0"),
    )
  );
}
export function illustratedAvatar(
  set: string | undefined,
  value: string,
  identity: string,
  animate = false,
) {
  if (!isIllustratedSet(set)) return;
  const parsed = parseBotAvatarValue(value);
  if (parsed.kind !== "color") return;
  const { prop, hat, outfit } = avatarWardrobe(identity, value);
  const color = resolvePersonaColorDef(identity, parsed.color).hex;
  const fill = color.toLowerCase() === "#ffffff" ? "#dde4ef" : color;
  const dark = mix(fill, 0, 0.24);
  const light = mix(fill, 255, 0.34);
  const content =
    set === "birds"
      ? birdArt(outfit, fill, dark, mix(fill, 255, 0.75))
      : mascotArt(prop, hat, set === "graphic", fill, light, dark);
  const motion = animate
    ? `<style>@media(prefers-reduced-motion:no-preference){.eyes{transform-origin:100px ${set === "birds" ? 108 : 63}px;animation:blink ${4 + (shippedHash(identity) % 24) / 10}s infinite}.body{transform-origin:100px 190px;animation:breath 2.5s ease-in-out infinite alternate}.lift{transform-origin:152px 120px;animation:lift 3s ease-in-out infinite}@keyframes lift{0%,65%,100%{transform:rotate(0)}75%,92%{transform:rotate(10deg)}83%{transform:rotate(-6deg)}}@keyframes blink{0%,92%,98%,100%{transform:scaleY(1)}95%{transform:scaleY(.06)}}@keyframes breath{to{transform:scale(1.005,.98)}}}</style>`
    : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200">${motion}<g class="body">${content}</g></svg>`;
}

const black = "#191828",
  white = "#f3f0ea",
  gold = "#ffcf29",
  green = "#85d638",
  blue = "#3562bc",
  violet = "#4532a3",
  red = "#ff4936",
  band = "#f3eee4",
  trim = "#ff4837",
  ink = "#262638",
  paper = "#fffcf4",
  ice = "#bfe7ff",
  steel = "#e5e7f0";
const p = (d: string, f: string, o = 1) => path(d, f, `opacity="${o}"`);
const e = (x: number, y: number, w: number, h: number, f: string, o = 1) =>
  ellipse(x, y, w, h, f, `opacity="${o}"`);
const l = (d: string, f: string, w: number, o = 1) => line(d, f, w, o);
const sparkle = (x: number, y: number, k: number) =>
  g(`translate(${x} ${y}) scale(${k})`, p("M0 -10Q1 -1 8 0Q1 1 0 10Q-1 1 -8 0Q-1 -1 0 -10", gold));
const headset =
  l("M26 101C26 -1 174 -1 174 101", band, 11) +
  l("M30 98C30 4 170 4 170 98", "#867970", 2, 0.65) +
  pair(
    g(
      "rotate(7 30 106)",
      e(31, 106, 14, 29, white) + e(23, 106, 10, 23, band) + e(21, 106, 8, 21, white),
    ),
  );
const leaf =
  p("M99 42Q63 47 62 19Q96 13 99 42", green) +
  p("M99 42Q96 9 138 12Q137 41 99 42", green) +
  l("M78 28Q100 39 99 46Q101 33 123 22", "#307629", 2, 0.52);
const wizard =
  p("M44 74Q55 21 135 12Q118 30 153 71Z", violet) +
  p("M49 60Q97 42 143 55L150 70H46Z", gold) +
  p("M20 83C12 60 167 42 180 72Q183 83 153 85Q105 68 48 90Q22 94 20 83", violet) +
  sparkle(99, 38, 0.98) +
  sparkle(120, 28, 0.48) +
  sparkle(77, 50, 0.42);
const flower =
  Array.from({ length: 8 }, (_: unknown, k: number) =>
    g(`rotate(${k * 45} 145 63)`, e(145, 48, 8.3, 15, white)),
  ).join("") + e(145, 63, 12, 12, gold);
const hat =
  p("M38 75Q47 22 100 22Q153 22 162 75Z", gold) +
  p("M19 84C33 57 160 48 181 84Q183 98 152 85Q97 67 48 85Q15 99 19 84", gold) +
  l("M52 58Q101 42 148 58", "#fff393", 2, 0.6);
const knit =
  p("M42 80Q44 27 100 27Q156 27 158 80Z", red) +
  Array.from({ length: 15 }, (_: unknown, k: number) =>
    l(
      "M" +
        (100 + (k - 7) * 4) +
        " " +
        (29 + (k - 7) ** 2 * 0.31) +
        "Q" +
        (100 + (k - 7) * 7) +
        " 52 " +
        (100 + (k - 7) * 8) +
        " 75",
      "#91131c",
      2,
      0.32,
    ),
  ).join("") +
  l("M46 73Q99 51 154 73", trim, 22) +
  Array.from({ length: 21 }, (_: unknown, k: number) =>
    l(
      "M" +
        (100 + (k - 10) * 5.3) +
        " " +
        (55 + (k - 10) ** 2 * 0.11) +
        "l" +
        (k - 10) * 0.32 +
        " 14",
      "#981419",
      1.9,
      0.4,
    ),
  ).join("") +
  e(100, 24, 15, 14, white);
const rect = (x: number, y: number, w: number, h: number, r: number, f: string) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${f}"/>`;
const circle = (x: number, y: number, r: number, f: string) => e(x, y, r, r, f);
const mail =
  rect(52, 93, 96, 65, 7, white) +
  l("M56 153L99 119L144 153", "#c4bdb7", 2) +
  p("M52 100L93 134Q100 140 107 134L148 100Z", "#aa9995", 0.6) +
  p("M52 99Q52 93 60 93H140Q148 93 148 99L106 130Q100 135 94 130Z", paper);
const lens =
  l("M116 140L143 165", paper, 15) +
  circle(97, 119, 38, white) +
  circle(97, 119, 30, "#8599ad") +
  circle(97, 120, 28, ice) +
  l("M78 116Q81 104 93 101", "white", 5, 0.9);
const code =
  rect(51, 93, 98, 65, 7, ink) +
  l("M85 115L74 125L85 135M115 115L126 125L115 135M104 111L96 139", "#96ffdc", 6) +
  rect(44, 153, 112, 9, 4, steel);
const mug =
  l("M128 111C168 99 165 146 127 143", paper, 10) +
  p("M57 104H136L131 144Q126 166 96 164Q66 164 61 144Z", white) +
  e(96.5, 104, 39.5, 11, paper) +
  e(96, 105, 34, 8, "#61351f") +
  e(96, 107, 29, 6, "#b77140") +
  p("M96 148C69 132 89 118 96 130C103 118 123 132 96 148", red);
const camera =
  rect(63, 91, 18, 10, 4, red) +
  rect(83, 86, 36, 19, 6, ink) +
  rect(49, 97, 102, 61, 10, steel) +
  rect(49, 110, 102, 39, 5, ink) +
  circle(100, 127, 28, white) +
  circle(100, 127, 24, ink) +
  circle(100, 127, 18, blue) +
  circle(100, 127, 12, black) +
  circle(94, 120, 5, "#ddfbff") +
  circle(131, 104, 3, red);
const calendar =
  rect(56, 92, 88, 69, 8, white) +
  rect(56, 92, 88, 19, 6, red) +
  pair(l("M78 87V99", ink, 7)) +
  l("M84 134L96 145L117 122", "#13936e", 8);
const book =
  pair(
    p("M100 103Q80 89 48 94V157Q74 153 100 165Z", violet) +
      p("M99 101Q82 89 55 89V150Q78 149 99 159Z", white) +
      [108, 119, 130].map((y) => l(`M68 ${y}q10 0 19 4`, "#a39387", 3)).join(""),
  ) + p("M112 96L123 93V126L117 121L112 128Z", red);
const rocket = g(
  "rotate(24 100 125)",
  p("M89 147Q100 194 111 147", gold) +
    pair(p("M87 118Q64 124 67 158L93 144Z", red)) +
    p("M100 79Q67 105 84 149H116Q133 105 100 79", white) +
    p("M100 79Q88 88 84 100H116Q112 88 100 79", red) +
    circle(100, 119, 13, ink) +
    circle(100, 119, 9, ice) +
    rect(85, 144, 30, 7, 3, red),
);
const disc =
  circle(100, 125, 42, black) +
  [31, 36]
    .map((r) => `<circle cx="100" cy="125" r="${r}" stroke="#ffffff" opacity=".18" fill="none"/>`)
    .join("") +
  p("M100 125L69 104L84 88Z M100 125L131 146L116 162Z", "white", 0.24) +
  circle(100, 125, 19, red) +
  circle(100, 125, 5, paper);
const chart =
  rect(53, 92, 94, 68, 8, white) +
  [16, 28, 44]
    .map((h: number, k: number) =>
      rect(74 + k * 20, 148 - h, 13, h, 4, [gold, blue, "#17b589"][k]!),
    )
    .join("");
const gift =
  rect(61, 105, 78, 58, 6, red) +
  rect(55, 99, 90, 18, 5, trim) +
  rect(93, 99, 14, 64, 2, gold) +
  pair(l("M100 100C56 101 79 64 100 100", "#ffdb51", 8));
const globe =
  circle(100, 124, 42, blue) +
  p(
    "M68 97Q83 80 106 83L99 98L86 102L83 114L70 119L60 114ZM85 122L107 133L95 157L87 150L86 139L77 133ZM125 92Q141 104 142 125L125 140L116 128L106 118L113 107L126 107Z",
    green,
  );
const sides = "C201 149 179 183 150 188C131 192 69 192 50 188C21 183 -1 149 26 101";

const hats: Record<AvatarWardrobe["hat"], { art: string; box: string }> = {
  none: { art: "", box: "" },
  headphones: { art: headset, box: "0 -15 200 200" },
  sprout: { art: leaf, box: "54 -18 92 92" },
  wizard: { art: wizard, box: "8 -40 184 184" },
  flower: { art: flower, box: "108 26 74 74" },
  rain: { art: hat, box: "8 -40 184 184" },
  beanie: { art: knit, box: "24 -34 152 152" },
};
const accessories: Record<
  AvatarWardrobe["prop"],
  { art: string; palmX: number; gaze: number; angle: number }
> = {
  mail: { art: mail, palmX: 40, gaze: -5, angle: -6 },
  search: { art: lens, palmX: 48, gaze: -6, angle: 0 },
  code: { art: code, palmX: 40, gaze: 0, angle: 0 },
  coffee: { art: mug, palmX: 44, gaze: 0, angle: 0 },
  camera: { art: camera, palmX: 40, gaze: 0, angle: 0 },
  calendar: { art: calendar, palmX: 42, gaze: 5, angle: 5 },
  book: { art: book, palmX: 38, gaze: -3, angle: -4 },
  rocket: { art: rocket, palmX: 56, gaze: 0, angle: 0 },
  record: { art: disc, palmX: 46, gaze: 3, angle: 6 },
  chart: { art: chart, palmX: 41, gaze: -4, angle: -4 },
  gift: { art: gift, palmX: 44, gaze: 0, angle: 0 },
  globe: { art: globe, palmX: 46, gaze: 3, angle: 0 },
  none: { art: "", palmX: 43, gaze: 0, angle: 0 },
};
function itemArt(art: string, box: string) {
  if (!art)
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M22 78L78 22" stroke="#93939c" stroke-width="7" stroke-linecap="round"/></svg>';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}"><g stroke="#737381" stroke-width="1.3" stroke-opacity=".45" stroke-linejoin="round">${art}</g></svg>`;
}
function mascotArt(
  prop: AvatarWardrobe["prop"],
  head: AvatarWardrobe["hat"],
  graphic: boolean,
  fill: string,
  light: string,
  dark: string,
) {
  const accessory =
    head !== "none"
      ? g(
          head === "wizard"
            ? "translate(20 -21) scale(.8)"
            : head === "flower"
              ? "translate(25 -21) scale(.8)"
              : "translate(20 -15) scale(.8)",
          hats[head].art,
        )
      : "";
  const crown = head === "wizard" ? 35 : 9;
  const outline = `M100 ${crown}C151 ${crown} 151 62 174 101${sides}C49 62 49 ${crown} 100 ${crown}Z`;
  const body = p(outline, fill) + accessory;
  const wrap = (art: string) => (head !== "none" ? g("translate(8 16) scale(.92)", art) : art);
  const eyes = (face: string) => `<g class="eyes">${face}</g>`;
  const palm = (x: number, y: number, angle: number, w = 26, h = 20) =>
    g(`translate(${x} ${y}) rotate(${angle})`, e(0, 0, w, h, light));

  const { art, palmX: x, gaze, angle } = accessories[prop];
  if (!graphic || prop === "none") {
    const y = art ? 131 : 149;
    return wrap(
      body +
        eyes(pair(e(85, 63, 9, 13, black))) +
        art +
        pair(e(x, y + 4, 26, 19, dark, 0.42) + palm(x, y, 26)),
    );
  }
  const tilt = (angle: number, a: string) => g(`rotate(${angle} 100 125)`, a);
  const doteye = e(83, 62, 9.7, 14.3, black),
    joy = l("M73 65Q82 46 92 65", black, 7.5);
  const wink = doteye + l("M109 64Q118 53 127 64", black, 7);
  const gazeY = prop === "code" || prop === "book" || prop === "chart" ? 5 : 0;
  let face = g(
    `translate(${gaze} ${gazeY}) rotate(${angle} 100 63)`,
    prop === "coffee" || prop === "gift" ? pair(joy) : prop === "camera" ? wink : pair(doteye),
  );
  const ring = (x: number, y: number, r: number, c: string, w: number) =>
    '<circle cx="' +
    x +
    '" cy="' +
    y +
    '" r="' +
    r +
    '" fill="none" stroke="' +
    c +
    '" stroke-width="' +
    w +
    '"/>';
  if (prop === "book") face = pair(e(80, 67, 8, 11, black));
  const glasses = pair(ring(80, 67, 18, ink, 4.5)) + l("M98 66H102", ink, 5);
  const wave =
    palm(161, 93, -56, 28, 20) + l("M154 56L157 44M171 60L181 49M182 71L193 67", dark, 5);
  const note =
    p("M0 0V-25L22 -30V-6H17V-21L5 -18V0Z", violet) +
    e(-2, 0, 7, 5, violet) +
    e(15, -6, 7, 5, violet);
  const bounce = (a: string) => `<g class="lift">${a}</g>`;
  const mailArt = g(
    "translate(-15 3) rotate(-10 100 125)",
    rect(48, 91, 104, 70, 9, "#ffe5bd") +
      p("M48 100L94 136Q100 141 106 136L152 100Q152 91 143 91H57Q48 91 48 100", paper) +
      circle(100, 131, 11, "#ff4638") +
      p("M100 137C88 129 97 124 100 129C103 124 112 129 100 137", paper),
  );
  const search =
    l("M133 87L161 129", ink, 14) +
    circle(123, 65, 34, ink) +
    circle(123, 65, 28, "#fff1b8") +
    e(121, 65, 13, 19, black) +
    l("M103 58Q106 49 114 46", paper, 5);
  const poses = {
    mail: () => mailArt + palm(43, 135, 32) + bounce(wave),
    search: () => search + palm(149, 119, -33) + palm(43, 141, 24),
    code: () => tilt(2, code + palm(41, 132, 24) + palm(159, 132, -24)),
    coffee: () =>
      g("translate(3 3)", mug) +
      pair(palm(55, 137, 31)) +
      bounce(l("M96 94q-6 -4 0 -10M106 94q-6 -4 0 -10", paper, 3)),
    camera: () => tilt(-8, camera + palm(42, 120, 35) + palm(157, 136, -25)) + sparkle(40, 85, 1.4),
    calendar: () => tilt(7, calendar + palm(51, 138, 24) + palm(153, 121, -47)),
    book: () => tilt(-4, book + palm(42, 131, 31) + palm(156, 136, -28)),
    rocket: () =>
      tilt(9, rocket + palm(60, 141, 26) + palm(145, 120, -40)) +
      sparkle(56, 96, 1.3) +
      sparkle(146, 151, 0.8),
    record: () =>
      g("translate(-10 3)", disc) +
      palm(44, 134, 31) +
      palm(154, 94, -48) +
      bounce(g("translate(177 49) rotate(10) scale(.8)", note)),
    chart: () => tilt(-6, chart + palm(48, 133, 25) + palm(154, 107, -30)),
    gift: () =>
      tilt(-7, gift + palm(54, 132, 35) + palm(151, 140, -30)) +
      sparkle(40, 94, 1.1) +
      sparkle(161, 102, 1.35),
    globe: () =>
      globe +
      palm(55, 120, 27) +
      palm(141, 143, -27) +
      p("M119 124Q90 90 119 87Q148 90 119 124", red) +
      circle(119, 100, 6, paper),
  };

  return wrap(body + eyes(face) + (prop === "book" ? glasses : "") + poses[prop]());
}
