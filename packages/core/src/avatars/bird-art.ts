import type { AvatarWardrobe } from "@rakazo/contracts";
import { ellipse, line, pair, path as svgPath } from "./avatar-svg.js";

const ink = "#211c30",
  milk = "#fff8e8",
  gold = "#ffbf27",
  red = "#ff5141",
  blue = "#3962e7",
  sea = "#75e6dc",
  navy = "#343250";
const path = (d: string, f = "none", w = 3.6) => svgPath(d, f, `stroke-width="${w}"`);
const dot = (x: number, y: number, r: number, f: string, w = 0, h = r) =>
  ellipse(x, y, r, h, f, `stroke-width="${w}"`);
const star = (x: number, y: number, k: number, f: string) =>
  '<g transform="translate(' +
  x +
  " " +
  y +
  ") scale(" +
  k +
  ')">' +
  path("M0 -13Q2 -2 11 0Q2 2 0 13Q-2 2 -11 0Q-2 -2 0 -13", f, 0) +
  "</g>";
const lens =
  dot(76, 52, 21, gold, 4, 19) +
  dot(76, 52, 15, navy, 3, 13) +
  line("M67 53l9 -9m-2 14 9 -9", sea, 4);
export function birdArt(outfit: AvatarWardrobe["outfit"], c: string, s: string, b: string) {
  const hats: Record<AvatarWardrobe["outfit"], string> = {
    pilot:
      path("M36 83L39 65Q98 39 161 65L164 83Q100 61 36 83", navy) +
      path("M89 48Q100 43 111 48V58H89Z", gold) +
      pair(lens),
    gardener:
      path("M99 53Q101 17 66 19Q68 43 98 41M100 41Q100 8 135 12Q133 40 100 41", "#33bf69") +
      path("M99 45L82 31M100 40L118 23", "none", 3) +
      path("M45 75Q54 34 100 36Q148 35 155 75Q99 54 45 75", gold) +
      path("M97 39Q80 46 81 66") +
      path("M40 77Q31 71 44 64Q100 45 156 64Q169 71 160 77Q100 63 40 77", gold),
    dj:
      path("M31 101C27 3 171 3 169 101L158 100C159 21 42 21 42 100Z", navy) +
      pair(
        dot(36, 108, 15, navy, 4, 26) + dot(30, 108, 9, sea, 3, 20) + line("M30 101v12", ink, 3),
      ) +
      path("M78 53Q61 40 71 32Q84 29 92 45Q91 22 105 26Q119 31 100 50", c),
    artist:
      '<g transform="rotate(-12 100 54)">' +
      path("M103 37Q99 22 114 17", ink, 8) +
      path("M43 66C12 43 68 25 105 28C162 27 177 56 151 65Z", red) +
      path("M43 63Q99 50 154 63L152 73Q100 61 45 73Z", navy) +
      star(65, 45, 0.78, milk) +
      "</g>",
    sailor:
      path("M55 66L42 39Q98 11 158 39L145 66", milk) +
      path("M48 56Q100 37 152 56L148 70Q100 55 52 70Z", navy) +
      dot(100, 49, 14, gold, 3) +
      path("M100 43V56M92 50Q100 63 108 50", "none", 2.8) +
      dot(100, 43, 3, gold, 2),
    ranger:
      path("M49 65L59 34Q63 19 81 25Q100 33 118 25Q137 19 141 34L151 65", "#c16b42") +
      path("M54 49Q100 60 146 49L150 64H50Z", navy) +
      path(
        "M100 70C63 71 31 95 19 54Q17 45 27 49Q100 71 173 49Q183 45 181 54C169 95 137 71 100 70Z",
        "#ec9454",
      ) +
      dot(100, 59, 12, gold, 3) +
      star(100, 59, 0.68, ink),
  };
  const suits: Record<AvatarWardrobe["outfit"], string> = {
    pilot:
      path("M45 149L15 141L29 161L18 176L62 167", red) +
      path("M36 208Q34 149 100 143Q166 149 164 208", "#915039") +
      path("M100 169V202") +
      path("M41 143Q100 158 159 143L161 160Q100 189 39 160Z", red) +
      path("M58 160Q83 168 113 165", "none", 3),
    gardener:
      path("M33 209Q37 144 100 146Q163 144 167 209", milk) +
      pair(path("M49 151L68 146L78 193H57Z", blue)) +
      path("M53 205V172H147V205", blue) +
      pair(dot(67, 180, 5, gold, 2.6)),
    dj:
      path("M32 208Q31 166 49 159Q19 126 65 132H135Q181 126 151 159Q169 166 168 208", navy) +
      path("M42 151L100 175L158 151") +
      pair(line("M81 171L78 188", sea, 4) + dot(78, 188, 3, sea)),
    artist:
      path("M30 204Q36 143 100 143Q164 143 170 204", milk) +
      line("M42 173H158M44 192H156", navy, 9) +
      path("M48 144L142 147L127 167L100 161L75 167Z", red) +
      path("M117 160Q146 158 150 184Q127 182 117 160", red) +
      dot(117, 161, 9, red, 3),
    sailor:
      path("M22 205Q23 151 100 139Q177 151 178 205", milk) +
      path("M46 151L100 187L154 151L137 140H63Z", navy) +
      pair(line("M55 152L94 175", milk, 3)) +
      path("M88 166L112 166L106 180L114 204H86L94 180Z", red),
    ranger:
      path("M32 204Q35 147 100 143Q165 147 168 204", "#448ab3") +
      pair(path("M34 197L50 152L72 158L68 204Z", "#a05232")) +
      path("M44 144Q100 156 156 144L144 163L100 190L56 163Z", red) +
      star(100, 172, 0.8, milk) +
      pair(dot(76, 165, 2.6, milk)),
  };
  const eye = dot(78, 108, 8, ink, 0, 13) + dot(76, 103, 2.7, "white");
  const smile = line("M68 112Q78 94 88 112", ink, 6.5);
  const expression =
    outfit === "gardener"
      ? pair(smile)
      : outfit === "artist"
        ? eye + line("M113 111Q122 101 132 109", ink, 6)
        : pair(eye);
  return `<defs><clipPath id="bird"><circle cx="100" cy="100" r="99"/></clipPath></defs>
<g clip-path="url(#bird)" stroke="${ink}" stroke-linejoin="round" stroke-linecap="round">
${dot(100, 100, 100, b) + suits[outfit]}<g class="head">
${path("M36 96C36 13 164 13 164 96Q165 110 175 118L165 121L172 131Q154 158 100 158Q46 158 28 131L35 121L25 118Q35 110 36 96Z", c, 4)}
${path("M33 130Q60 149 100 147Q149 147 166 128Q152 156 100 156Q54 156 33 130", s, 0)}
${path("M100 89C78 60 48 81 48 113C48 140 76 150 100 150C124 150 152 140 152 113C152 81 122 60 100 89", milk, 0)}
${pair(dot(62, 124, 8, "#ff9c88", 0, 4.5))}
<g class="eyes">${expression}</g>
${path("M86 123Q100 109 114 123Q100 145 86 123Z", gold, 3.4) + path("M88 124Q100 128 112 124", "none", 2.4) + hats[outfit]}
</g></g>`;
}
