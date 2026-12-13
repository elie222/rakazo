import type { AnalyticsEvent, AnalyticsPersonProperties } from "@rakazo/contracts";

/** Optional, best-effort product measurement. Implementations must never throw or block work. */
export interface ProductAnalytics {
  /** `experiments` maps each running A/B test to the variant the user saw, so results split by it. */
  capture(
    userId: string,
    event: AnalyticsEvent,
    identity?: { id: string; at: Date },
    experiments?: Record<string, string>,
  ): void;
  /** Sets these properties on the user's analytics person, replacing earlier values. */
  setPersonProperties(userId: string, properties: AnalyticsPersonProperties): void;
  /** Links an anonymous marketing visitor id to the user's pseudonymous analytics person. */
  aliasVisitor?(userId: string, visitorId: string): void;
  flush(): Promise<void>;
}
