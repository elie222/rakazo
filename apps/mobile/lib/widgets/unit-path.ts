/**
 * SVG paths as the widget extension draws them: absolute M, L, Q, C and Z commands in a unit
 * square, written as space-separated tokens. The extension has no SVG renderer, and SwiftUI's
 * Path has a call for each of these commands.
 */

type Point = readonly [number, number];
export type PathCommand = { op: "M" | "L" | "Q" | "C"; points: Point[] } | { op: "Z" };

const TOKEN = /[MmLlHhVvCcSsQqTtZzAa]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g;
const ARITY: Record<string, number> = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, Z: 0 };

/** Every command of `d` made absolute, with H/V as lines and S/T as their full curves. Null for
 * an arc or a path that does not parse, which the widget draws as a plain circle instead. */
export function absolutePath(d: string): PathCommand[] | null {
  const tokens = d.match(TOKEN) ?? [];
  const commands: PathCommand[] = [];
  let at: Point = [0, 0];
  let start: Point = [0, 0];
  // The last curve's second control point, which a following S or T reflects.
  let lastCubic: Point | null = null;
  let lastQuad: Point | null = null;
  let index = 0;
  let command = "";
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (/[a-z]/i.test(token)) {
      command = token;
      index++;
    } else if (!command || /z/i.test(command)) {
      return null;
    }
    const op = command.toUpperCase();
    const arity = ARITY[op];
    if (arity === undefined) return null;
    const relative = command !== op;
    if (op === "Z") {
      commands.push({ op: "Z" });
      at = start;
      lastCubic = lastQuad = null;
      continue;
    }
    const args = tokens.slice(index, index + arity).map(Number);
    if (args.length < arity || args.some((value) => !Number.isFinite(value))) return null;
    index += arity;
    const point = (x: number, y: number): Point => (relative ? [at[0] + x, at[1] + y] : [x, y]);
    const reflect = (control: Point | null): Point =>
      control ? [2 * at[0] - control[0], 2 * at[1] - control[1]] : at;
    let next: PathCommand;
    switch (op) {
      case "M":
        next = { op: "M", points: [point(args[0]!, args[1]!)] };
        start = next.points[0]!;
        // Pairs after a move's first are lines.
        command = relative ? "l" : "L";
        break;
      case "L":
        next = { op: "L", points: [point(args[0]!, args[1]!)] };
        break;
      case "H":
        next = { op: "L", points: [[relative ? at[0] + args[0]! : args[0]!, at[1]]] };
        break;
      case "V":
        next = { op: "L", points: [[at[0], relative ? at[1] + args[0]! : args[0]!]] };
        break;
      case "C":
        next = {
          op: "C",
          points: [point(args[0]!, args[1]!), point(args[2]!, args[3]!), point(args[4]!, args[5]!)],
        };
        break;
      case "S":
        next = {
          op: "C",
          points: [reflect(lastCubic), point(args[0]!, args[1]!), point(args[2]!, args[3]!)],
        };
        break;
      case "Q":
        next = { op: "Q", points: [point(args[0]!, args[1]!), point(args[2]!, args[3]!)] };
        break;
      default:
        next = { op: "Q", points: [reflect(lastQuad), point(args[0]!, args[1]!)] };
    }
    commands.push(next);
    at = next.points.at(-1)!;
    lastCubic = next.op === "C" ? next.points[1]! : null;
    lastQuad = next.op === "Q" ? next.points[0]! : null;
  }
  return commands.length > 0 && commands[0]!.op === "M" ? commands : null;
}

/** Bezier handle length for a quarter circle. */
const KAPPA = 0.5523;

/** An ellipse as four cubic curves. */
export function ellipsePath(cx: number, cy: number, rx: number, ry: number): PathCommand[] {
  const kx = rx * KAPPA;
  const ky = ry * KAPPA;
  return [
    { op: "M", points: [[cx + rx, cy]] },
    {
      op: "C",
      points: [
        [cx + rx, cy + ky],
        [cx + kx, cy + ry],
        [cx, cy + ry],
      ],
    },
    {
      op: "C",
      points: [
        [cx - kx, cy + ry],
        [cx - rx, cy + ky],
        [cx - rx, cy],
      ],
    },
    {
      op: "C",
      points: [
        [cx - rx, cy - ky],
        [cx - kx, cy - ry],
        [cx, cy - ry],
      ],
    },
    {
      op: "C",
      points: [
        [cx + kx, cy - ry],
        [cx + rx, cy - ky],
        [cx + rx, cy],
      ],
    },
    { op: "Z" },
  ];
}

/** A rectangle with corners of radius `r`, as SVG's `rect` draws one. */
export function roundedRectPath(
  x: number,
  y: number,
  width: number,
  height: number,
  r: number,
): PathCommand[] {
  const radius = Math.min(r, width / 2, height / 2);
  const k = radius * (1 - KAPPA);
  const right = x + width;
  const bottom = y + height;
  return [
    { op: "M", points: [[x + radius, y]] },
    { op: "L", points: [[right - radius, y]] },
    {
      op: "C",
      points: [
        [right - k, y],
        [right, y + k],
        [right, y + radius],
      ],
    },
    { op: "L", points: [[right, bottom - radius]] },
    {
      op: "C",
      points: [
        [right, bottom - k],
        [right - k, bottom],
        [right - radius, bottom],
      ],
    },
    { op: "L", points: [[x + radius, bottom]] },
    {
      op: "C",
      points: [
        [x + k, bottom],
        [x, bottom - k],
        [x, bottom - radius],
      ],
    },
    { op: "L", points: [[x, y + radius]] },
    {
      op: "C",
      points: [
        [x, y + k],
        [x + k, y],
        [x + radius, y],
      ],
    },
    { op: "Z" },
  ];
}

/**
 * Writes `commands` into the unit square `viewBox` maps to, after moving each point down by
 * `offsetY` and turning it `tilt` degrees about the origin (an SVG `translate` then `rotate`).
 */
export function unitPath(
  commands: readonly PathCommand[],
  viewBox: string,
  { offsetY = 0, tilt = 0 }: { offsetY?: number; tilt?: number } = {},
): string {
  const [minX = 0, minY = 0, width = 1, height = 1] = viewBox.split(/[\s,]+/).map(Number);
  const radians = (tilt * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const round = (value: number) => String(Math.round(value * 10_000) / 10_000);
  const place = ([x, y]: Point) => {
    const turnedX = x * cos - y * sin;
    const turnedY = x * sin + y * cos + offsetY;
    return `${round((turnedX - minX) / width)} ${round((turnedY - minY) / height)}`;
  };
  return commands
    .map((command) =>
      command.op === "Z" ? "Z" : `${command.op} ${command.points.map(place).join(" ")}`,
    )
    .join(" ");
}
