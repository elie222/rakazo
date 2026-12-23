import * as z from "zod";
import { Id } from "../ids.js";

export const MAX_POINT_SOURCES = 8;
export const POINT_SOURCE_MAX = {
  app: 80,
  label: 160,
  text: 4_000,
  context: 2_000,
  pageTitle: 200,
  pageUrl: 2_048,
  windowTitle: 200,
};

export const PointSourceRole = z.enum([
  "message",
  "cell",
  "row",
  "paragraph",
  "event",
  "heading",
  "link",
  "control",
  "text",
  "image",
  "region",
]);
export type PointSourceRole = z.infer<typeof PointSourceRole>;

const upTo = (max: number) => z.string().max(max);
export const PointSourceInputSchema = z.strictObject({
  app: upTo(POINT_SOURCE_MAX.app).trim().min(1),
  role: PointSourceRole,
  label: upTo(POINT_SOURCE_MAX.label).trim().min(1),
  text: upTo(POINT_SOURCE_MAX.text).optional(),
  context: upTo(POINT_SOURCE_MAX.context).optional(),
  windowTitle: upTo(POINT_SOURCE_MAX.windowTitle).optional(),
  pageTitle: upTo(POINT_SOURCE_MAX.pageTitle).optional(),
  pageUrl: upTo(POINT_SOURCE_MAX.pageUrl).optional(),
  imageArtifactId: Id.optional(),
});
export type PointSourceInput = z.infer<typeof PointSourceInputSchema>;

export const PointSourceBlock = PointSourceInputSchema.extend({ kind: z.literal("point_source") });
export type PointSourceBlock = z.infer<typeof PointSourceBlock>;
