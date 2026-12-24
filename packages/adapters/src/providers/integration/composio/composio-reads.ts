import type { AdapterContext, ConnectorCall } from "@rakazo/adapter-kit";
import type { ComposioClient } from "./composio-connector.js";
import { sanitizeIntegrationError } from "./composio-errors.js";
export const COMPOSIO_CONNECTOR_CAPABILITIES = {
  discover: true,
  oauth: true,
  secretsBrokered: true,
  vetsToolEffects: true,
};

export const COMPOSIO_TOOL_PREFIX = "COMPOSIO_";

const ACTION_READS_TTL_MS = 60 * 60 * 1000;
const ACTION_READS_MAX = 5_000;
const ACTION_READS_LOOKUP_MAX = 50;
const WRITE_TAGS = new Set(["destructiveHint", "createHint", "updateHint"]);

function actionSlug(action: string): string {
  return action.trim().toUpperCase();
}

/** A read carries the read-only tag and none that says it creates, changes or deletes. */
export function composioTagsDeclareRead(tags: unknown): boolean {
  return (
    Array.isArray(tags) &&
    tags.includes("readOnlyHint") &&
    !tags.some((tag) => typeof tag === "string" && WRITE_TAGS.has(tag))
  );
}

export class ComposioReads {
  constructor(private readonly sdk: () => Promise<ComposioClient>) {}
  private readonly actionReads = new Map<string, { read: boolean; at: number }>();
  /** Composio writes every action and its effect tags itself; nothing a user connects adds one. */
  async declaredReads(
    _call: ConnectorCall,
    actions: readonly string[],
    context: AdapterContext,
  ): Promise<ReadonlySet<string>> {
    const now = Date.now();
    const fresh = (slug: string) => {
      const entry = this.actionReads.get(slug);
      return entry !== undefined && now - entry.at < ACTION_READS_TTL_MS;
    };
    // Session tools run code or other actions, so no tag frees one. A batch naming more actions
    // than one lookup covers is not looked up past that, so the rest ask.
    const missing = [...new Set(actions.map(actionSlug))]
      .filter((slug) => slug && !slug.startsWith(COMPOSIO_TOOL_PREFIX) && !fresh(slug))
      .slice(0, ACTION_READS_LOOKUP_MAX);
    if (missing.length > 0) {
      let page: Awaited<ReturnType<ReturnType<ComposioClient["getClient"]>["tools"]["list"]>>;
      try {
        page = await (await this.sdk())
          .getClient()
          .tools.list(
            { tool_slugs: missing.join(","), limit: missing.length },
            { signal: context.signal },
          );
      } catch (error) {
        // The caller logs and ignores it; only the redacted message may reach the log.
        if (context.signal.aborted) throw error;
        throw new Error(sanitizeIntegrationError(error));
      }
      const listed = new Map(
        page.items.flatMap((item) => {
          const raw = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
          return typeof raw.slug === "string" ? [[actionSlug(raw.slug), raw.tags] as const] : [];
        }),
      );
      // An action missing from a partial answer may be on a later page, so it is not cached.
      const complete = !page.next_cursor;
      for (const slug of missing) {
        if (!listed.has(slug) && !complete) continue;
        this.actionReads.delete(slug);
        this.actionReads.set(slug, { read: composioTagsDeclareRead(listed.get(slug)), at: now });
      }
      for (const slug of this.actionReads.keys()) {
        if (this.actionReads.size <= ACTION_READS_MAX) break;
        this.actionReads.delete(slug);
      }
    }
    return new Set(
      actions.filter(
        (action) =>
          !actionSlug(action).startsWith(COMPOSIO_TOOL_PREFIX) &&
          fresh(actionSlug(action)) &&
          this.actionReads.get(actionSlug(action))?.read === true,
      ),
    );
  }
}
