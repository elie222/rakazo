import type { DesktopNotchAvatar } from "@rakazo/contracts";
import type { AvatarEyes, LogoAvatarSvgNode } from "@rakazo/core/avatar-draw";
import {
  avatarEyeRects,
  avatarIdentitySeed,
  botEyeInk,
  groupAvatarLayout,
  LOGO_AVATAR_BODY_Y,
  LOGO_AVATAR_EYES,
  LOGO_AVATAR_LIGHTING,
  LOGO_AVATAR_VIEWBOX,
  LOGO_BODY_PATH,
  LOGO_LEFT_HAND_PATH,
  LOGO_RIGHT_HAND_PATH,
  logoAvatarEyeInk,
  logoAvatarPaint,
  logoAvatarTask,
  logoAvatarTraits,
  ORGANIC_AVATAR_EYES,
  ORGANIC_AVATAR_VIEWBOX,
  organicAvatarEyeTilt,
  organicAvatarPath,
  parseBotAvatarValue,
  resolvePersonaColorDef,
  SHIPPED_BOT_AVATAR_EYES,
  SHIPPED_BOT_AVATAR_VIEWBOX,
  shippedBotAvatarShapePath,
} from "@rakazo/core/avatar-draw";
import { botEyeColor, tokens } from "@rakazo/ui-tokens";

/**
 * Draws a bot's avatar as the app does (packages/ui-web: logo-avatar.tsx, logo-avatar-body.tsx and
 * bot-avatar.tsx), with the same geometry, traits and paint, and without React. The motion is the
 * apps' own sheets, logo-avatar.css and bot-avatar.css. Nothing is set as an inline style
 * attribute or as markup: the page's content policy allows neither.
 */
const SVG = "http://www.w3.org/2000/svg";
type Attrs = Record<string, string | number | boolean>;

function svg(tag: string, attrs: Attrs = {}, children: Element[] = []): SVGElement {
  const element = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attrs)) element.setAttribute(name, String(value));
  element.append(...children);
  return element;
}

const stop = (color: string, offset?: number | string, opacity?: number | string) =>
  svg("stop", {
    "stop-color": color,
    ...(offset !== undefined && { offset }),
    ...(opacity !== undefined && { "stop-opacity": opacity }),
  });
const radial = (id: string, attrs: Attrs, stops: Element[]) =>
  svg("radialGradient", { id, ...attrs }, stops);
const linear = (id: string, attrs: Attrs, stops: Element[]) =>
  svg("linearGradient", { id, ...attrs }, stops);

/** The SVG a core cue describes (core keeps its drawing as data so every renderer shares it). */
function node({ tag, attrs, children }: LogoAvatarSvgNode): SVGElement {
  return svg(tag, attrs, children?.map(node));
}

let serial = 0;
const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Whether the bot is at work in the sense the app's avatars move for. */
const isMoving = (pose: string) => pose !== "idle" && pose !== "error" && pose !== "waiting";

export interface AvatarOptions {
  size: number;
  /** Only the avatars that should move do: the Notch's compact view animates its first. */
  motion: boolean;
}

/** One bot's avatar, or a group's, at `size`. */
export function drawAvatar(
  lead: DesktopNotchAvatar,
  members: DesktopNotchAvatar[] | undefined,
  options: AvatarOptions,
): HTMLElement | SVGElement {
  if (!members || members.length < 2) return drawBot(lead, options);
  const { size } = options;
  const layout = groupAvatarLayout(members);
  const mini = Math.round(size * layout.scale);
  const group = document.createElement("div");
  group.className = "notch-group";
  group.style.setProperty("--size", `${size}px`);
  for (const { member, slot } of layout.shown) {
    const place = document.createElement("div");
    place.className = "notch-group-member";
    place.dataset.x = slot.x;
    place.dataset.y = slot.y;
    place.append(drawBot(member, { ...options, size: mini }));
    group.append(place);
  }
  return group;
}

function drawBot(avatar: DesktopNotchAvatar, { size, motion }: AvatarOptions) {
  const parsed = parseBotAvatarValue(avatar.color);
  if (parsed.kind === "image") return drawPhoto(parsed.imageUrl, size, isMoving(avatar.pose));
  const effectiveId = avatar.id || "agent";
  const base = parsed.kind === "shape" || parsed.kind === "color" ? parsed.color : "";
  const colorDef = resolvePersonaColorDef(
    effectiveId,
    parsed.kind === "other" ? parsed.raw : base || "#F97316",
  );
  if (parsed.kind !== "shape" && avatar.avatarSet === "rakazo")
    return drawRakazo(effectiveId, avatar.color ? colorDef.hex : undefined, avatar.pose, {
      size,
      motion,
    });
  const seed = avatarIdentitySeed(effectiveId);
  const moving = motion && isMoving(avatar.pose);
  if (parsed.kind === "shape")
    return drawMascot({
      color: colorDef.hex,
      seed,
      body: shippedBotAvatarShapePath(parsed.shapeIndex),
      viewBox: SHIPPED_BOT_AVATAR_VIEWBOX,
      eyes: SHIPPED_BOT_AVATAR_EYES,
      size,
      moving,
    });
  const organicSeed = avatarIdentitySeed(effectiveId || colorDef.hex);
  return drawMascot({
    color: colorDef.hex,
    seed: organicSeed,
    body: organicAvatarPath(organicSeed),
    morph: organicAvatarPath(organicSeed, 0.42),
    viewBox: ORGANIC_AVATAR_VIEWBOX,
    eyes: ORGANIC_AVATAR_EYES,
    eyeTilt: organicAvatarEyeTilt(organicSeed),
    size,
    moving,
  });
}

/** A photo, round; a ring and a breath show it at work, as in the app. */
function drawPhoto(url: string, size: number, working: boolean) {
  const root = document.createElement("div");
  root.className = "rakazo-bot-avatar notch-photo";
  root.dataset.working = String(working);
  root.style.setProperty("--size", `${size}px`);
  const picture = document.createElement("div");
  picture.className = "rakazo-bot-avatar-picture";
  const image = document.createElement("img");
  image.alt = "";
  image.src = url;
  picture.append(image);
  root.append(picture);
  if (working) {
    const ring = svg(
      "svg",
      {
        class: "rakazo-bot-avatar-ring rakazo-bot-avatar-ring-working",
        viewBox: "0 0 48 48",
        fill: "none",
        "aria-hidden": "true",
      },
      [
        svg("circle", {
          cx: 24,
          cy: 24,
          r: 22,
          "stroke-width": 3.2,
          "stroke-linecap": "round",
          "stroke-dasharray": "45 80",
        }),
      ],
    );
    ring.style.setProperty("stroke", "var(--status-working)");
    ring.style.setProperty("inset", "-4px");
    ring.style.setProperty("width", `${size + 8}px`);
    ring.style.setProperty("height", `${size + 8}px`);
    root.append(ring);
  }
  return root;
}

/** The organic and shape bodies: a body with bar eyes that moves while its bot works. */
function drawMascot({
  color,
  seed,
  body,
  morph,
  viewBox,
  eyes,
  eyeTilt = 0,
  size,
  moving,
}: {
  color: string;
  seed: number;
  body: string;
  morph?: string;
  viewBox: string;
  eyes: AvatarEyes;
  eyeTilt?: number;
  size: number;
  moving: boolean;
}) {
  const unit = Number(viewBox.split(" ")[2]) / Number(ORGANIC_AVATAR_VIEWBOX.split(" ")[2]);
  const root = svg("svg", {
    viewBox,
    "aria-hidden": "true",
    class: "rakazo-mascot-avatar notch-mascot",
    "data-working": moving,
    "data-paused": false,
    "data-shape-family": seed % 10,
    "data-eye-pattern": seed % 4,
    width: size,
    height: size,
  });
  root.style.setProperty("--rakazo-mascot-unit", `${unit}px`);
  for (const mode of ["idle", "working"] as const) {
    const path = svg("path", {
      class: `rakazo-mascot-avatar-body rakazo-mascot-avatar-body-${mode}`,
      d: body,
      fill: color,
    });
    path.style.setProperty("--rakazo-mascot-path", `path("${body}")`);
    path.style.setProperty(
      "filter",
      mode === "working"
        ? `drop-shadow(0 0 ${Math.round(size * 0.16 * unit)}px ${color})`
        : "drop-shadow(0 calc(2 * var(--rakazo-mascot-unit)) calc(3 * var(--rakazo-mascot-unit)) rgba(0,0,0,.34))",
    );
    if (morph && moving && mode === "working" && !reducedMotion()) {
      path.append(
        svg("animate", {
          attributeName: "d",
          values: `${body};${morph};${body}`,
          dur: `${4800 + (seed % 24) * 100}ms`,
          repeatCount: "indefinite",
        }),
      );
    }
    root.append(path);
  }
  const tilt = svg("g", { transform: `rotate(${eyeTilt})` });
  // Cut-outs in the island's color, unless the body is nearly white or black.
  const eyeFill = botEyeInk(color, { background: "#000000", foreground: tokens.foreground });
  for (const mode of ["idle", "working"] as const) {
    const group = svg(
      "g",
      { class: `rakazo-mascot-avatar-eyes rakazo-mascot-avatar-eyes-${mode}`, fill: eyeFill },
      avatarEyeRects(eyes).map((rect) => svg("rect", rect)),
    );
    group.style.setProperty(
      "transform-origin",
      `${(eyes.leftCx + eyes.rightCx) / 2}px ${eyes.cy}px`,
    );
    tilt.append(group);
  }
  root.append(tilt);
  return root;
}

/** The Rakazo set: a body with oval eyes in the Pose the app resolved for the bot. */
function drawRakazo(
  identity: string,
  avatarValue: string | undefined,
  pose: string,
  { size, motion }: AvatarOptions,
) {
  const id = `n${++serial}`;
  const parsed = avatarValue ? parseBotAvatarValue(avatarValue) : null;
  const traits = logoAvatarTraits(identity, parsed && "color" in parsed ? parsed.color : undefined);
  const activity = (pose in traits.periods ? pose : "idle") as keyof typeof traits.periods;
  const canMove = motion && size >= 24;
  const eyeInk = logoAvatarEyeInk(traits.color, tokens);
  const root = svg("svg", {
    viewBox: LOGO_AVATAR_VIEWBOX,
    width: size,
    height: size,
    class: "rakazo-logo-avatar notch-rakazo",
    "data-activity": activity,
    "data-working": activity !== "idle" && activity !== "error",
    "data-vector-body": true,
    "data-motion": canMove,
    "data-small": size < 24,
    "data-compact": size <= 38,
    "data-paused": false,
    "data-color": traits.color,
    "aria-hidden": "true",
  });
  const vars: Record<string, string> = {
    "--logo-task-stroke": String(Math.max(2.4, 100 / Math.max(1, size))),
    "--logo-eye-light": eyeInk === botEyeColor ? tokens.foreground : botEyeColor,
    "--logo-blink-name": `logo-avatar-blink-${traits.blinkVariant}`,
    "--logo-blink-duration": `${traits.blinkMs}ms`,
    "--logo-blink-delay": `${traits.blinkDelayMs}ms`,
    "--logo-side": String(traits.side),
  };
  for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value);
  const plate = { width: 100, height: 100, rx: 23 };
  root.append(
    svg("defs", {}, [
      svg("clipPath", { id: `logo-plate-${id}` }, [svg("rect", plate)]),
      linear(`logo-eye-${id}`, { x2: 0.8, y2: 1 }, [
        stop(eyeInk, undefined, 0.8),
        stop(eyeInk, 0.35),
        stop(eyeInk, 1),
      ]),
    ]),
  );
  const eyes = LOGO_AVATAR_EYES;
  const lids = [eyes.leftCx, eyes.rightCx].map((x, index) => {
    const origin = `${x}px ${eyes.cy}px`;
    const lid = svg("g", { class: `logo-avatar-eye-lid logo-avatar-eye-${index}` });
    const eye = svg("g", { class: "logo-avatar-eye" }, [
      svg("ellipse", {
        cx: x,
        cy: eyes.cy,
        rx: eyes.width / 2,
        ry: eyes.height / 2,
        fill: `url(#logo-eye-${id})`,
      }),
      svg("ellipse", {
        class: "logo-avatar-glint",
        cx: x - 1.2,
        cy: eyes.cy - 3.6,
        rx: 1.4,
        ry: 2.2,
      }),
    ]);
    lid.style.setProperty("transform-origin", origin);
    eye.style.setProperty("transform-origin", origin);
    lid.append(eye);
    return lid;
  });
  const task = logoAvatarTask(activity, `${id}-0`);
  const layer = svg(
    "g",
    {
      class: "logo-avatar-layer",
      "data-logo-layer": 0,
      "data-activity": activity,
      "data-entering": false,
      "data-outgoing": false,
    },
    [
      svg("g", { class: "logo-avatar-body" }, [
        svg("g", { transform: `translate(0 ${LOGO_AVATAR_BODY_Y})` }, [
          logoBody(`${id}-0`, traits.color, traits.originalOrange),
          svg("g", { class: "logo-avatar-gaze" }, [svg("g", { class: "logo-avatar-scan" }, lids)]),
        ]),
        ...(task ? [node(task)] : []),
      ]),
    ],
  );
  const period = traits.periods[activity];
  layer.style.setProperty("--logo-move-duration", `${period}ms`);
  layer.style.setProperty(
    "--logo-move-delay",
    `${-Math.round(period * traits.phase * 1000) / 1000}ms`,
  );
  root.append(
    svg("g", { "clip-path": `url(#logo-plate-${id})` }, [
      svg("rect", { class: "logo-avatar-plate", ...plate }),
      layer,
    ]),
    svg("rect", { class: "logo-avatar-outline", x: 0.5, y: 0.5, width: 99, height: 99, rx: 22.5 }),
  );
  return root;
}

/** The body and hands with the app's lighting (logo-avatar-body.tsx), gradients and all. */
function logoBody(id: string, color: string, originalOrange: boolean) {
  const paint = logoAvatarPaint(color, originalOrange);
  const lighting = LOGO_AVATAR_LIGHTING;
  const contact = () => [
    stop(paint.contact, undefined, 0.72),
    stop(paint.contact, 0.45, 0.64),
    stop(paint.contact, 0.65, 0.3),
    stop(paint.contact, 0.9, 0.04),
    stop(paint.contact, 1, 0),
  ];
  const hand = () => [stop(paint.base), stop(paint.base, 0.28), stop(paint.shadow, 1)];
  const handLight = (peak: number) => [stop("white", undefined, peak), stop("white", 1, 0)];
  const rim = (side: "Left" | "Right") => {
    const left = side === "Left";
    return [
      stop(paint.rim, undefined, 0),
      stop(paint.rim, 0.873, 0),
      stop(paint.rim, 0.891, left ? 0.22 : 0.46),
      stop(paint.rim, 0.912, left ? 0.22 : 0.46),
      stop(paint.rim, 0.93, left ? 0.1 : 0.2),
      stop(paint.rim, 0.955, 0),
      stop(paint.rim, 1, 0),
    ];
  };
  const userSpace = { gradientUnits: "userSpaceOnUse", x1: 0, y1: 0 };
  const mask = (maskId: string, ...rects: Element[]) => {
    const element = svg(
      "mask",
      { id: maskId, maskUnits: "userSpaceOnUse", x: 0, y: 0, width: 100, height: 110 },
      rects,
    );
    element.style.setProperty("mask-type", "luminance");
    return element;
  };
  const cover = (fill: string) => svg("rect", { width: 100, height: 110, fill: `url(#${fill})` });
  const body = (fill: string, extra: Attrs = {}) =>
    svg("path", { d: LOGO_BODY_PATH, fill: `url(#${fill}-${id})`, ...extra });
  const handPath = (d: string, fill: string) => svg("path", { d, fill: `url(#${fill}-${id})` });
  const defs = svg("defs", {}, [
    svg("clipPath", { id: `body-clip-${id}` }, [svg("path", { d: LOGO_BODY_PATH })]),
    radial(`body-fill-${id}`, lighting.body, [
      stop(paint.base),
      stop(paint.base, 0.48),
      stop(paint.edge, 1),
    ]),
    radial(`body-shade-${id}`, lighting.flank, [
      stop(paint.flank, undefined, 0.94),
      stop(paint.flank, 0.4, 0.94),
      stop(paint.flank, 0.65, 0.76),
      stop(paint.flank, 0.85, 0.22),
      stop(paint.flank, 1, 0),
    ]),
    radial(
      `body-light-${id}`,
      {
        gradientUnits: lighting.crown.gradientUnits,
        cx: lighting.crown.cx,
        cy: lighting.crown.cy,
        r: lighting.crown.r,
        gradientTransform: lighting.crown.gradientTransform,
      },
      [
        stop("white", undefined, lighting.crown.peak),
        stop("white", 0.4, lighting.crown.shoulder),
        stop("white", 1, 0),
      ],
    ),
    radial(`hand-left-${id}`, lighting.leftHand, hand()),
    radial(`hand-right-${id}`, lighting.rightHand, hand()),
    radial(
      `hand-left-light-${id}`,
      { ...lighting.leftHand, r: lighting.handLight.radius },
      handLight(lighting.handLight.leftPeak),
    ),
    radial(
      `hand-right-light-${id}`,
      { ...lighting.rightHand, r: lighting.handLight.radius },
      handLight(lighting.handLight.rightPeak),
    ),
    radial(`hand-left-shadow-${id}`, lighting.leftContact, contact()),
    radial(`hand-right-shadow-${id}`, lighting.rightContact, contact()),
    linear(`rim-direction-${id}`, { ...userSpace, x2: 100, y2: 0 }, [
      stop("white", undefined, 0.25),
      stop("white", 0.5, 0.72),
      stop("white", 1),
    ]),
    linear(`rim-lower-fade-${id}`, { ...userSpace, x2: 0, y2: 100 }, [
      stop("white", undefined, 0),
      stop("white", 0.36, 0),
      stop("white", 0.58),
      stop("white", 1),
    ]),
    linear(`rim-upper-cut-${id}`, { ...userSpace, x2: 0, y2: 100 }, [
      stop("black", undefined, 0),
      stop("black", 0.36, 0),
      stop("black", 0.58),
      stop("black", 1),
    ]),
    mask(
      `rim-upper-mask-${id}`,
      cover(`rim-direction-${id}`),
      cover(`rim-upper-cut-${id}`),
      cover(`rim-left-trim-${id}`),
    ),
    mask(`rim-lower-mask-${id}`, cover(`rim-lower-fade-${id}`)),
    radial(`rim-left-trim-${id}`, lighting.rimLeftTrim, [
      stop("black", undefined, 0.6),
      stop("black", 0.9, 0.6),
      stop("black", 0.94, 0.5),
      stop("black", 0.965, 0),
      stop("black", 1, 0),
    ]),
    radial(`rim-upper-${id}`, lighting.rimUpper, [
      stop(paint.rim, undefined, 0),
      stop(paint.rim, 0.818, 0),
      stop(paint.rim, 0.855, 0.035),
      stop(paint.rim, 0.882, 0.14),
      stop(paint.rim, 0.9, 0.42),
      stop(paint.rim, 0.918, 0.53),
      stop(paint.rim, 0.941, 0.2),
      stop(paint.rim, 0.973, 0),
      stop(paint.rim, 1, 0),
    ]),
    radial(`rim-left-${id}`, lighting.rimLeft, rim("Left")),
    radial(`rim-right-${id}`, lighting.rimRight, rim("Right")),
  ]);
  const clipped = svg("g", { "clip-path": `url(#body-clip-${id})` }, [
    body("rim-upper", { mask: `url(#rim-upper-mask-${id})` }),
    svg("g", { mask: `url(#rim-lower-mask-${id})` }, [body("rim-left"), body("rim-right")]),
    body("hand-left-shadow"),
    body("hand-right-shadow"),
    handPath(LOGO_LEFT_HAND_PATH, "hand-left"),
    handPath(LOGO_RIGHT_HAND_PATH, "hand-right"),
    handPath(LOGO_LEFT_HAND_PATH, "hand-left-light"),
    handPath(LOGO_RIGHT_HAND_PATH, "hand-right-light"),
  ]);
  return svg("g", { class: "logo-avatar-art" }, [
    defs,
    body("body-fill"),
    body("body-shade"),
    body("body-light"),
    clipped,
  ]);
}
