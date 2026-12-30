/**
 * The marketing pages' edge handler. Without them, none: every page is served as built.
 * `scripts/clone-marketing.sh` replaces this file with a re-export when they provide `edge.ts`;
 * the edge bundler resolves only relative imports, not tsconfig paths.
 */
import type { MarketingEdge } from "./marketing-edge-types";

export const marketingEdge: MarketingEdge | undefined = undefined;
