import * as z from "zod";
import { Id } from "../ids.js";

/** The longest variant a restock watch takes, and keeps from what a check saw. */
export const RESTOCK_VARIANT_MAX = 200;
/** How much of a web page's text a watch keeps, to say what changed. */
export const WATCH_PAGE_TEXT_MAX = 20_000;

/**
 * A routine that starts "when something changes". A checker, not a model,
 * takes a fingerprint of the watched thing on an interval; the routine only
 * runs when the fingerprint differs from the last one.
 *
 * - `files`: paths on the bot's computer (relative paths resolve into the
 *   bot's own folder). Names, sizes and modified times are compared.
 * - `command`: a shell command on the bot's computer; its output is the
 *   fingerprint. It runs every interval in the bot's folder, without a model
 *   or per-run approval, equivalent to the bot running the command itself.
 *   A non-zero exit is a failed check.
 * - `tool`: a read-only tool from a connected integration, called with fixed
 *   arguments; its result is the fingerprint.
 * - `http`: a public HTTPS endpoint, checked with GET without a computer.
 *   No custom headers, credentials, request body, or redirects are supported.
 *
 * - `restock`: a public HTTPS product page, read like `http`. Its structured
 *   product data (JSON-LD, Open Graph, microdata or a JSON product) is checked,
 *   and the routine runs only when an item, or the `variant` asked for, goes
 *   from out of stock to available.
 *
 * - `webpage`: a public HTTPS page, read like `restock`. Its visible text is
 *   compared, so markup and scripts never count as a change.
 *
 * `track` (tool, command, and http) narrows a JSON result to its items: objects that
 * carry the first field are compared by the listed fields only, so a fetch
 * time or a snippet does not count as a change, and the note can say which
 * items are new, updated or gone.
 */
export const ROUTINE_WATCH_KINDS = [
  "files",
  "command",
  "tool",
  "http",
  "mcp",
  "restock",
  "webpage",
] as const;
export const ROUTINE_WATCH_DEFAULT_MINUTES = 15;
/** Keep unattended checks from hammering computers or connected services. */
export const ROUTINE_WATCH_MIN_MINUTES = 5;

const MAX_MCP_ARGUMENT_BYTES = 16 * 1024;
const MAX_MCP_ARGUMENT_DEPTH = 32;
const MCP_ARGUMENTS_TOO_LARGE = "MCP event arguments are too large.";

/** Bound the work before recursive JSON validation or serialization. */
function mcpArgumentsWithinBudget(value: unknown): boolean {
  let budget = MAX_MCP_ARGUMENT_BYTES;
  const visit = (item: unknown, depth: number): boolean => {
    budget -= typeof item === "string" ? item.length + 1 : 1;
    if (budget < 0 || depth > MAX_MCP_ARGUMENT_DEPTH) return false;
    if (Array.isArray(item)) return item.every((child) => visit(child, depth + 1));
    if (item && typeof item === "object") {
      for (const key in item) {
        if (!Object.hasOwn(item, key)) continue;
        budget -= key.length;
        if (!visit((item as Record<string, unknown>)[key], depth + 1)) return false;
      }
    }
    return true;
  };
  return visit(value, 0);
}

export const McpRoutineEventSchema = z.object({
  serverId: Id,
  name: z.string().min(1).max(256),
  arguments: z
    .unknown()
    .refine(mcpArgumentsWithinBudget, MCP_ARGUMENTS_TOO_LARGE)
    .pipe(z.record(z.string(), z.json()))
    .refine(
      (args) => new TextEncoder().encode(JSON.stringify(args)).byteLength <= MAX_MCP_ARGUMENT_BYTES,
      MCP_ARGUMENTS_TOO_LARGE,
    )
    .default({}),
});
export type McpRoutineEvent = z.infer<typeof McpRoutineEventSchema>;

export const McpEventArgumentFieldSchema = z.object({
  name: z.string().min(1).max(256),
  title: z.string().max(256).optional(),
  description: z.string().max(500).optional(),
  type: z.enum(["string", "number", "integer", "boolean"]),
  choices: z.array(z.string()).min(1).max(30).optional(),
});
export type McpEventArgumentField = z.infer<typeof McpEventArgumentFieldSchema>;

export const McpRoutineEventTypeSchema = z.object({
  name: McpRoutineEventSchema.shape.name,
  title: z.string().max(256).optional(),
  argumentNames: z.array(z.string()),
  requiredArguments: z.array(z.string()),
  acceptsArguments: z.boolean(),
  argumentFields: z.array(McpEventArgumentFieldSchema).optional(),
});

/** An address an HTTPS, restock or web page watch may check: HTTPS, with no credentials, port or fragment. */
export function isRoutineWatchHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash && !url.port;
  } catch {
    return false;
  }
}

export const RoutineWatchSchema = z
  .object({
    kind: z.enum(ROUTINE_WATCH_KINDS),
    paths: z.array(z.string().trim().min(1).max(500)).min(1).max(20).optional(),
    command: z.string().trim().min(1).max(2000).optional(),
    tool: z.string().trim().min(1).max(200).optional(),
    url: z.string().trim().min(1).max(2000).optional(),
    args: z.record(z.string(), z.unknown()).optional(),
    mcpEvent: McpRoutineEventSchema.optional(),
    track: z.array(z.string().trim().min(1).max(100)).min(1).max(5).optional(),
    /** restock: the option or size to watch, such as "Blue / M". */
    variant: z.string().trim().min(1).max(RESTOCK_VARIANT_MAX).optional(),
    everyMinutes: z
      .number()
      .int()
      .min(ROUTINE_WATCH_MIN_MINUTES)
      .max(1440)
      .default(ROUTINE_WATCH_DEFAULT_MINUTES),
    /** Post "No changes" in chat on every quiet check, not only in history. */
    loud: z.boolean().default(false),
  })
  .superRefine((value, ctx) => {
    if (value.kind === "mcp" && !value.mcpEvent) {
      ctx.addIssue({ code: "custom", message: "Pick an MCP event", path: ["mcpEvent"] });
    }
    if (value.kind === "files" && !value.paths?.length) {
      ctx.addIssue({ code: "custom", message: "Add a file or folder to watch", path: ["paths"] });
    }
    if (value.kind === "command" && !value.command) {
      ctx.addIssue({ code: "custom", message: "Add a command to run", path: ["command"] });
    }
    if (
      (value.kind === "files" || value.kind === "restock" || value.kind === "webpage") &&
      value.track
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Tracked fields apply to a command, tool, or HTTP endpoint",
        path: ["track"],
      });
    }
    if (value.kind === "tool") {
      if (!value.tool) {
        ctx.addIssue({ code: "custom", message: "Pick a tool to check", path: ["tool"] });
      }
    }
    if (value.kind !== "restock" && value.variant) {
      ctx.addIssue({
        code: "custom",
        message: "A variant applies to a product restock",
        path: ["variant"],
      });
    }
    if (value.kind === "http" || value.kind === "restock" || value.kind === "webpage") {
      if (!isRoutineWatchHttpsUrl(value.url ?? "")) {
        ctx.addIssue({ code: "custom", message: "Enter an HTTPS URL", path: ["url"] });
      }
    }
  });
export type RoutineWatch = z.infer<typeof RoutineWatchSchema>;
export type RoutineWatchInput = z.input<typeof RoutineWatchSchema>;

const RESTOCK_AVAILABILITY = ["available", "unavailable", "unknown"] as const;

/** What a restock check read from the product page. Page data, never instructions. */
export const RestockObservationSchema = z.object({
  availability: z.enum(RESTOCK_AVAILABILITY),
  /** The last definite answer, kept across checks that could not tell. */
  lastKnownAvailability: z.enum(["available", "unavailable"]).optional(),
  /** Checks in a row that could not read the stock, while no check ever could. */
  unknownChecks: z.number().int().nonnegative().max(100).optional(),
  productName: z.string().max(200).optional(),
  variant: z.string().max(RESTOCK_VARIANT_MAX).optional(),
  price: z.string().max(80).optional(),
  seller: z.string().max(120).optional(),
});
export type RestockObservation = z.infer<typeof RestockObservationSchema>;

export const ROUTINE_WATCH_OUTCOMES = ["baseline", "unchanged", "changed", "failed"] as const;

/** What the last check saw. Written by the checker, never by clients. */
const RoutineWatchStateBase = z.object({
  checkedAt: z.string(),
  outcome: z.enum(ROUTINE_WATCH_OUTCOMES),
  /** A failed check that is being tried again; absent after success or a permanent pause. */
  retrying: z.boolean().optional(),
  fingerprint: z.string().nullable(),
  /**
   * files: path -> "size:mtime"; tracked items: identity -> their tracked fields and title.
   * Kept so a change can be described, not just detected.
   */
  entries: z.record(z.string(), z.string()).optional(),
  /** What changed, or why the check failed, in a sentence or a short list. */
  detail: z.string().nullable(),
  restock: RestockObservationSchema.optional(),
  /** webpage: the start of the page's visible text, one block per line. Page data, never instructions. */
  pageText: z.string().max(WATCH_PAGE_TEXT_MAX).optional(),
});
// Routing and event state are internal and omitted from routine views.
export const RoutineWatchStateSchema = RoutineWatchStateBase;
// A non-hash route also fails closed on workers that only compare route keys.
export const TRANSFERRED_WATCH_ROUTE = "transferred";
export const WatchBindingSchema = z.object({
  // A display name can be reassigned when policy hides an installation.
  installId: z.string().optional(),
  installName: z.string().optional(),
  routeKey: z.string().optional(),
});
export type WatchBinding = z.infer<typeof WatchBindingSchema>;
export const StoredRoutineWatchStateSchema = RoutineWatchStateBase.extend({
  ...WatchBindingSchema.shape,
  mcp: z
    .object({
      revision: z.number().int(),
      cursor: z.string().max(8192).nullable(),
      seen: z.array(z.string()).max(256),
    })
    .optional(),
});
export type RoutineWatchState = z.infer<typeof RoutineWatchStateSchema>;
export type StoredRoutineWatchState = z.infer<typeof StoredRoutineWatchStateSchema>;
