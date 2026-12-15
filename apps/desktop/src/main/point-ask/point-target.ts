import type { PointSourceInput, PointSourceRole } from "@rakazo/contracts";
import { POINT_SOURCE_MAX } from "@rakazo/contracts";
import { PointSourceRefusedError, pointSourceBlocks, sliceWellFormed } from "@rakazo/core";
import { looksLikeCredential } from "@rakazo/core/credentials";
import type { Point, Rect } from "./point-geometry.js";
import { clipTo, contains } from "./point-geometry.js";

export type RawElement = {
  role: string;
  name?: string;
  value?: string;
  description?: string;
  frame?: Rect;
  protected?: boolean;
};

export type RawHit = {
  status: "ok" | "none" | "ambiguous" | "denied" | "locked" | "unsupported" | "error";
  window?: {
    pid: number;
    appId: string;
    app: string;
    path?: string;
    title?: string;
    frame: Rect;
  };
  chain?: RawElement[];
  pageTitle?: string;
  pageUrl?: string;
};

export type Refusal =
  | "protected"
  | "private"
  | "secret"
  | "ambiguous"
  | "uncertain"
  | "locked"
  | "denied"
  | "unsupported";

export type PickTarget = {
  key: string;
  rect: Rect;
  windowKey: string;
  iconPath?: string;
  source: PointSourceInput;
  crop?: string;
};

export type HitOutcome =
  | { kind: "target"; target: PickTarget }
  | { kind: "refused"; reason: Refusal; rect?: Rect }
  | { kind: "none" };

const ROLE_MAP: [PointSourceRole, RegExp][] = [
  [
    "cell",
    /^(ax)?cell$|^(table ?|grid ?)cell$|^dataitem$|^gridcell$|^(table )?(column|row) ?header$/,
  ],
  ["row", /^(ax)?row$|^table ?row$|^tree ?item$|^axoutlinerow$/],
  ["message", /^article$|^list ?item$|^axlistitem$|^comment$/],
  ["event", /^calendar ?event$|^event$/],
  ["heading", /^(ax)?heading$|^header$/],
  ["paragraph", /^paragraph$|^section$|^document ?text$|^axtextarea$|^block ?quote$/],
  ["link", /^(ax)?link$|^hyperlink$/],
  ["image", /^(ax)?image$|^graphic$|^figure$/],
  ["control", /button|check ?box|radio|menu ?item|combo ?box|slider|tab$|switch/],
];

export function sourceRole(platformRole: string): PointSourceRole {
  const role = platformRole.trim().toLowerCase().replace(/[_-]+/g, " ");
  for (const [mapped, pattern] of ROLE_MAP) if (pattern.test(role)) return mapped;
  return "text";
}

const MEANINGFUL = new Set<PointSourceRole>(["message", "cell", "row", "paragraph", "event"]);
const GRANULAR = new Set<PointSourceRole>(["text", "heading", "paragraph", "image"]);
const CONTAINERS = new Set<PointSourceRole>(["message", "cell", "row", "event", "link", "control"]);
const PANE_SHARE = 0.6;
const CONTAINER_SHARE = 0.25;
const WHOLE = 0.95;

function area(rect: Rect | undefined) {
  return rect ? Math.max(0, rect.width) * Math.max(0, rect.height) : 0;
}

function snapToMeaningful(
  chain: readonly RawElement[],
  windowFrame: Rect,
  point?: Point,
): { element: RawElement; parent?: RawElement } | null {
  const bounded = chain.filter(
    (element) =>
      element.frame && area(element.frame) > 0 && (!point || contains(element.frame, point)),
  );
  if (!bounded.length) return null;
  const limit = area(windowFrame) * PANE_SHARE;
  const roles = bounded.map((element) => sourceRole(element.role));
  const nearest = roles.findIndex((role) => !GRANULAR.has(role));
  const holder =
    nearest >= 0 &&
    CONTAINERS.has(roles[nearest]!) &&
    area(bounded[nearest]!.frame) <= area(windowFrame) * CONTAINER_SHARE;
  const block = roles
    .slice(0, nearest < 0 ? undefined : nearest)
    .findIndex((role, index) => role === "paragraph" && area(bounded[index]!.frame) <= limit);
  const at = holder ? nearest : Math.max(block, 0);
  if (area(bounded[at]?.frame) > limit) return null;
  const parent = bounded[at + 1];
  return {
    element: bounded[at]!,
    parent:
      parent && area(parent.frame) <= limit && MEANINGFUL.has(sourceRole(parent.role))
        ? parent
        : undefined,
  };
}

function oneLine(value: string | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function shortLabel(value: string, max: number): string {
  const text = oneLine(value);
  if (text.length <= max) return text;
  const cut = sliceWellFormed(text, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${space > max / 2 ? cut.slice(0, space) : cut}…`;
}

function elementText(element: RawElement | undefined): string {
  if (!element) return "";
  const parts = [element.name, element.value, element.description].map((part) => part?.trim());
  return [...new Set(parts.filter(Boolean))].join("\n");
}

const PRIVATE_APPS = [
  /^com\.apple\.(keychainaccess|loginwindow|securityagent|systemuiserver\.passwords|passwords)$/i,
  /^com\.apple\.(coreservices\.uiagent|localauthentication)/i,
  /1password|bitwarden|keepass|lastpass|dashlane|enpass|protonpass|keeper/i,
  /^(logonui|lockapp|credentialuibroker|consent|securityhealthsystray)(\.exe)?$/i,
  /^(gcr-prompter|gnome-keyring|seahorse|polkit|kwalletmanager|pinentry)/i,
];
const PRIVATE_TITLE = /\b(private browsing|private window|incognito|inprivate)\b/i;

const FIREFOX_PRIVATE = [
  "التصفح الخاص",
  "privater modus",
  "navegación privada",
  "navigation privée",
  "גלישה פרטית",
  "meramban privat",
  "penjelajahan pribadi",
  "navigazione anonima",
  "プライベートブラウジング",
  "사생활 보호 모드",
  "privénavigatie",
  "tryb prywatny",
  "navegação privativa",
  "приватный просмотр",
  "การเรียกดูแบบส่วนตัว",
  "การท่องเว็บแบบส่วนตัว",
  "gizli gezinti",
  "приватний перегляд",
  "duyệt web riêng tư",
  "隐私浏览",
  "隱私瀏覽",
];
const CHROMIUM_PRIVATE = [
  "التصفح المتخفي",
  "anonym",
  "incógnito",
  "גלישה בסתר",
  "गुप्त",
  "samaran",
  "シークレット モード",
  "시크릿 모드",
  "modo anônimo",
  "инкогнито",
  "โหมดไม่ระบุตัวตน",
  "gizli mod",
  "анонімний перегляд",
  "ẩn danh",
  "无痕",
  "無痕模式",
];
const LOCALIZED_PRIVATE_TITLE = new RegExp(
  `${FIREFOX_PRIVATE.join("|")}|[(（](?:${CHROMIUM_PRIVATE.join("|")})[)）]`,
  "i",
);

export function isPrivateSurface(window: { appId: string; title?: string }): boolean {
  const title = (window.title ?? "").normalize("NFC");
  return (
    !window.appId.trim() ||
    PRIVATE_APPS.some((pattern) => pattern.test(window.appId)) ||
    PRIVATE_TITLE.test(title) ||
    LOCALIZED_PRIVATE_TITLE.test(title)
  );
}

function paneAt(chain: readonly RawElement[], windowFrame: Rect, point?: Point) {
  for (const element of chain) {
    const rect = element.frame && clipTo(element.frame, windowFrame);
    if (!rect || area(rect) <= 0 || (point && !contains(rect, point))) continue;
    return area(rect) < area(windowFrame) * WHOLE ? { element, rect } : null;
  }
  return null;
}

function readable(chain: readonly RawElement[], windowFrame: Rect, point?: Point) {
  const leaf = chain[0];
  const snapped = snapToMeaningful(chain, windowFrame, point);
  const rect = snapped?.element.frame && clipTo(snapped.element.frame, windowFrame);
  const inside = (frame: Rect | null | undefined) => frame && (!point || contains(frame, point));
  const text =
    snapped && inside(rect)
      ? elementText(snapped.element) || (inside(leaf?.frame) ? elementText(leaf) : "")
      : "";
  return snapped && rect && text ? { snapped, rect, text } : null;
}

export function acceptHit(
  raw: RawHit,
  context: { ownPids: ReadonlySet<number>; newKey: () => string; point?: Point },
): HitOutcome {
  if (raw.status === "none") return { kind: "none" };
  if (raw.status !== "ok" && raw.status !== "error") return { kind: "refused", reason: raw.status };
  const window = raw.window;
  if (raw.status !== "ok" || !window) return { kind: "refused", reason: "uncertain" };
  if (context.ownPids.has(window.pid)) return { kind: "none" };
  if (isPrivateSurface(window)) return { kind: "refused", reason: "private" };
  const chain = raw.chain ?? [];
  if (chain.some((element) => element.protected))
    return { kind: "refused", reason: "protected", rect: chain[0]?.frame };
  const leaf = chain[0];
  const leafText = elementText(leaf);
  if (looksLikeCredential(leafText))
    return { kind: "refused", reason: "secret", rect: leaf?.frame };
  const appName = oneLine(window.app) || window.appId;
  const found = readable(chain, window.frame, context.point);
  const page = { pageTitle: raw.pageTitle, pageUrl: raw.pageUrl };
  const surroundings = elementText(found?.snapped.parent);
  const title = oneLine(window.title);
  const pane = found ? undefined : paneAt(chain, window.frame, context.point);
  const source: PointSourceInput = found
    ? {
        app: appName,
        role: sourceRole(found.snapped.element.role),
        label: shortLabel(found.text, POINT_SOURCE_MAX.label),
        text: found.text,
        ...(surroundings && surroundings !== found.text ? { context: surroundings } : {}),
        ...(title && title !== appName && !(raw.pageTitle && title.includes(raw.pageTitle))
          ? { windowTitle: title }
          : {}),
        ...page,
      }
    : {
        app: appName,
        role: "region",
        label: shortLabel(oneLine(pane?.element.name) || title || appName, POINT_SOURCE_MAX.label),
        ...page,
      };
  const picked = found?.rect ?? pane?.rect ?? window.frame;
  try {
    const [block] = pointSourceBlocks([source]);
    if (!block) return { kind: "refused", reason: "uncertain", rect: picked };
    const { kind: _kind, ...clean } = block;
    return {
      kind: "target",
      target: {
        key: context.newKey(),
        rect: picked,
        windowKey: `${window.pid}:${window.appId}`,
        ...(window.path ? { iconPath: window.path } : {}),
        source: clean,
      },
    };
  } catch (error) {
    if (error instanceof PointSourceRefusedError)
      return { kind: "refused", reason: "secret", rect: picked };
    throw error;
  }
}
