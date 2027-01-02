import * as z from "zod";
import { Id, IsoDate } from "../ids.js";
import { PageAbilitiesSchema } from "./page-abilities.js";
import { PageStateSchema } from "./page-reader-state.js";

export const PAGE_TITLE_MAX_LENGTH = 200;

/** Error code when a Space member reads an unshared page from a shared chat. */
export const PAGE_PRIVATE_ERROR_CODE = "PAGE_PRIVATE";

/** What someone a page is shared with may do with the lists it shows. */
export const PageAccessLevelSchema = z.enum(["view", "edit"]);
export type PageAccessLevel = z.infer<typeof PageAccessLevelSchema>;
export const PAGE_LIST_MAX_LIMIT = 60;
/** The most UTF-8 a page's source may be, wherever it comes from: a save or an import. */
export const PAGE_SOURCE_MAX_BYTES = 256 * 1024;

export function pageSourceBytes(source: string): number {
  return new TextEncoder().encode(source).byteLength;
}

/** Page source as stored: bounded before anything parses or compiles it. */
export const PageSourceSchema = z
  .string()
  // A string longer in UTF-16 than the limit is over it in UTF-8 too; skip encoding it.
  .max(PAGE_SOURCE_MAX_BYTES, { abort: true })
  .refine(
    (source) => pageSourceBytes(source) <= PAGE_SOURCE_MAX_BYTES,
    `Page source must fit within ${PAGE_SOURCE_MAX_BYTES} UTF-8 bytes`,
  );

export const PAGE_IMAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const PAGE_IMAGE_PREFIX = "image:";
export const PAGE_IMAGES_MAX = 24;

export const PageImagesSchema = z
  .record(z.string().regex(PAGE_IMAGE_NAME), Id)
  .refine((images) => Object.keys(images).length <= PAGE_IMAGES_MAX);
export type PageImages = z.infer<typeof PageImagesSchema>;

export const PageImageSourceSchema = z.strictObject({ src: z.string().startsWith("data:image/") });
export type PageImageSource = z.infer<typeof PageImageSourceSchema>;

/** Colors a page's app icon can take; each names a gradient in the UI tokens. */
export const PAGE_ICON_COLORS = [
  "blue",
  "indigo",
  "purple",
  "pink",
  "red",
  "orange",
  "yellow",
  "green",
  "teal",
  "gray",
] as const;
export const PageIconColorSchema = z.enum(PAGE_ICON_COLORS);
export type PageIconColor = z.infer<typeof PageIconColorSchema>;

/** UI affordance only; the server still checks Page ownership and the run's destination. */
export function pageOffersRoutine(page: {
  botId: string | null;
  groupId: string | null;
  visibility: string;
}): boolean {
  return !!page.botId && !page.groupId && page.visibility === "private";
}

export const PageVisibilitySchema = z.enum(["private", "people", "link"]);
export type PageVisibility = z.infer<typeof PageVisibilitySchema>;

/**
 * A page title is one line: control characters and line breaks fold into single spaces, since
 * the title sits in pills, chips and `[title](page:id)` links that a break would cut.
 */
export const PageTitleSchema = z
  .string()
  .transform((title) => title.replace(/[\p{Cc}\u2028\u2029\s]+/gu, " ").trim())
  .pipe(z.string().min(1).max(PAGE_TITLE_MAX_LENGTH));

export const PageSummarySchema = z.strictObject({
  id: Id,
  title: z.string().max(PAGE_TITLE_MAX_LENGTH),
  botId: Id.nullable(),
  groupId: Id.nullable(),
  visibility: PageVisibilitySchema,
  /** Shared with everyone in the Space, not only the people named. */
  spaceWide: z.boolean().optional(),
  currentVersion: z.number().int().positive(),
  pinned: z.boolean(),
  chatPinned: z.boolean().optional(),
  /** The page-kit icon and color its app icon is drawn with; null until the bot picks them. */
  icon: z.string().nullable(),
  iconColor: PageIconColorSchema.nullable(),
  createdAt: IsoDate,
  updatedAt: IsoDate,
});
export type PageSummary = z.infer<typeof PageSummarySchema>;

export const WidgetLayoutSchema = z.strictObject({
  layout: z.enum(["metrics", "list"]),
  fields: z
    .array(
      z.strictObject({
        label: z.string().trim().min(1).max(32),
        path: z.array(z.string().min(1).max(100)).max(8),
      }),
    )
    .min(1)
    .max(6),
});

export type PageWidgetLayout = z.infer<typeof WidgetLayoutSchema>;

const PageWidgetSchema = z.strictObject({
  layout: WidgetLayoutSchema.shape.layout,
  items: z
    .array(z.strictObject({ label: z.string(), value: z.string() }))
    .min(1)
    .max(6),
  binding: z.string(),
});
export type PageWidget = z.infer<typeof PageWidgetSchema>;

export const PageDetailSchema = z.strictObject({
  ...PageSummarySchema.shape,
  /** False when reading another Space member's shared page; omitted for the page's owner. */
  isOwner: z.boolean().optional(),
  widget: PageWidgetSchema.optional(),
  /** Keep source reads in the Space where the signed-in viewer opened the page. */
  viewerSpaceId: Id.optional(),
  /** The version shown; `currentVersion` is the newest. */
  version: z.number().int().positive(),
  /** The version's source compiled for the viewer, which carries no compiler. */
  code: z.string(),
  images: PageImagesSchema,
  /** What the version shown may ask its host for. */
  abilities: PageAbilitiesSchema,
  owner: z.strictObject({ name: z.string(), image: z.string().nullable() }),
  /** Set while anyone with the link can open the page. */
  shareUrl: z.string().nullable(),
  /** Signed-in print view, returned alongside links when requested. */
  printUrl: z.url().optional(),
  /** Signed-in view that the browser can install as this page’s own app. */
  appUrl: z.url().optional(),
  readerState: PageStateSchema.optional(),
  /** What the share controls need, returned with the link. */
  sharing: z
    .strictObject({
      /** What everyone in the Space may do; null while it is not shared with them. */
      spaceAccess: PageAccessLevelSchema.nullable(),
      /** Whether the Space has anyone else to share with. */
      hasSpaceMembers: z.boolean(),
      /** Names of the lists the page shows. */
      lists: z.array(z.string()),
      /** Whether readers can be allowed to change those lists. */
      editable: z.boolean(),
    })
    .optional(),
});
export type PageDetail = z.infer<typeof PageDetailSchema>;

/** What anyone with a page's link reads; no owner, bot or ids. */
export const SharedPageSchema = z.strictObject({
  title: z.string().max(PAGE_TITLE_MAX_LENGTH),
  /** Compiled for the viewer, as in PageDetail. */
  code: z.string(),
  images: PageImagesSchema,
  version: z.number().int().positive(),
  updatedAt: IsoDate,
});
export type SharedPage = z.infer<typeof SharedPageSchema>;

/** 32 random bytes as base64url. */
const PAGE_SHARE_TOKEN_LENGTH = 43;

export const SHARED_PAGE_PATH_PREFIX = "/api/v1/pages/shared/";

/** `<web origin>/p/<title slug>-<token>`; the token is the last 43 characters. */
export function pageShareUrl(webOrigin: string, title: string, token: string): string {
  const slug = title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return new URL(`/p/${slug ? `${slug}-` : ""}${token}`, webOrigin).href;
}

/** The token at the end of a share URL path segment, or null when it cannot hold one. */
export function pageShareTokenFromSlug(segment: string): string | null {
  const token = segment.slice(-PAGE_SHARE_TOKEN_LENGTH);
  return token.length === PAGE_SHARE_TOKEN_LENGTH && /^[A-Za-z0-9_-]+$/.test(token) ? token : null;
}
