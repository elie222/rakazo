import type { PurchaseCardField } from "@rakazo/contracts";

export interface WebSearchCapabilities {
  search: boolean;
  /** True when results come from the active model’s native search, not a third-party API. */
  native?: boolean;
  /** True when search works without a hosted search vendor or API key. */
  keyless?: boolean;
  /** The most one search costs the deployment, in USD; absent when it pays nothing for search. */
  searchCostUsd?: number;
}

export interface WebFetchCapabilities {
  fetch: boolean;
  /** True when readable extraction runs without executing page JavaScript. */
  readability: boolean;
}

export interface WebSearchRequest {
  query: string;
  maxResults?: number;
  signal?: AbortSignal;
  /** Called with what the search cost the deployment, in USD, by a provider that charged for it. */
  reportCostUsd?: (usd: number) => void;
}

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
  /** Publication day (`YYYY-MM-DD`), when the provider gives one. */
  published?: string;
}

export interface WebFetchRequest {
  url: string;
  maxChars?: number;
  /** Characters of page text to skip, to read on after a truncated fetch. */
  offset?: number;
  signal?: AbortSignal;
}

export interface WebFetchResult {
  url: string;
  title: string;
  text: string;
  truncated: boolean;
  /** The page’s own preview image, when available. */
  previewImageUrl?: string;
  /** The URL served a picture rather than a page: its raw bytes, with `text` left empty. */
  image?: Uint8Array;
}

/** Page-level browser on the bot computer (DOM refs), not a hosted browser vendor. */
export interface BrowserCapabilities {
  page: boolean;
  /** True when element refs from snapshot can be clicked or filled. */
  refs: boolean;
  /** True when the adapter runs without a hosted browser vendor or API key. */
  keyless?: boolean;
}

export interface BrowserNavigateRequest {
  url: string;
  /** Folder in the computer's home that a file download is saved to; without it, none is saved. */
  downloads?: string;
  signal?: AbortSignal;
}

/** A file the page downloaded: where it was saved, or why it was not. */
export interface BrowserDownload {
  name?: string;
  path?: string;
  /** Bytes saved, or so far while it is still downloading. */
  size?: number;
  type?: string;
  /** Still downloading when the result was sent; the file appears at `path` once it is done. */
  state?: "downloading";
  error?: string;
}

export interface BrowserNavigateResult {
  url: string;
  title: string;
  /** The page it reached, as a snapshot shows it, when that could be read in time. */
  tree?: string;
  elements?: BrowserSnapshotNode[];
  /** The page was still loading or waiting on its own requests when it was captured. */
  loading?: boolean;
  downloads?: BrowserDownload[];
  /** When set, the page tool could not operate; use computer_act instead. */
  fallback?: "computer_act";
  error?: string;
  /** What the page did that the bot should know, such as an alert that was closed. */
  note?: string;
  /** A JavaScript dialog the page has open on the screen, which page tools cannot answer. */
  dialog?: string;
}

export interface BrowserSnapshotRequest {
  /** Words to find controls by anywhere on the page, such as "newsletter signup". */
  query?: string;
  /** Folder in the computer's home that a PDF the tab shows is saved to; without it, none is saved. */
  downloads?: string;
  signal?: AbortSignal;
}

export interface BrowserSnapshotNode {
  /** Stable element ref for browser_act (e.g. e12). */
  ref: string;
  role: string;
  name: string;
  value?: string;
  tag?: string;
  /** A native select's options: what the page shows, the value it keeps, and which one is chosen. */
  options?: Array<{ label: string; value: string; selected?: boolean; disabled?: boolean }>;
  /** How many options a long select has, when only the first ones and the chosen one are listed. */
  optionsTotal?: number;
}

export interface BrowserSnapshotResult {
  url: string;
  title: string;
  /** Compact accessibility-style tree for the model. */
  tree: string;
  elements: BrowserSnapshotNode[];
  /** The page was still loading or waiting on its own requests when it was captured. */
  loading?: boolean;
  downloads?: BrowserDownload[];
  fallback?: "computer_act";
  error?: string;
  /** What the page did that the bot should know, such as an alert that was closed. */
  note?: string;
  /** A JavaScript dialog the page has open on the screen, which page tools cannot answer. */
  dialog?: string;
}

export const MAX_BROWSER_UPLOAD_FILES = 10;

export type BrowserActStep =
  /**
   * `approved`, `site`, `label`, `amount`: the user approved this click, which completes a purchase, on
   * that site, as the card showed the button and total. The click is refused if either has changed.
   */
  | {
      kind: "click";
      ref: string;
      approved?: boolean;
      site?: string;
      label?: string;
      amount?: string;
      /** The page's total the card showed beside the button, or empty when it showed none. */
      total?: string;
    }
  /** Attaches computer files to a file input without opening a native file chooser. */
  | { kind: "upload"; ref: string; paths: string[]; roots?: string[] }
  | {
      kind: "fill";
      ref: string;
      text: string;
      /** Refuse the step unless the page is on this origin when it is applied. */
      origin?: string;
      /**
       * What `text` is: a saved login's hidden field ("password", typed only into a password
       * field) or visible field ("username"), or an approved purchase's card detail. A card fill
       * always carries `origin`.
       */
      field?: "username" | "password" | "card" | "code";
    }
  | {
      kind: "type";
      /** Optional: when omitted, types into the currently focused element. */
      ref?: string;
      text: string;
      origin?: string;
      field?: "username" | "password" | "card" | "code";
    }
  | {
      kind: "scroll";
      ref?: string;
      direction?: "up" | "down" | "left" | "right";
      amount?: number;
    }
  | {
      kind: "press";
      key: string;
    }
  | {
      kind: "wait";
      ms?: number;
    }
  | {
      kind: "fill";
      ref?: undefined;
      text: string;
      origin: string;
      field: "card";
      cardField: PurchaseCardField;
    }
  | {
      kind: "pay_token";
      ref?: undefined;
      text: string;
      origin: string;
      merchantAccountId: string;
    };

export interface BrowserActRequest {
  actions: BrowserActStep[];
  /** Folder in the computer's home that a file download is saved to; without it, none is saved. */
  downloads?: string;
  signal?: AbortSignal;
}

export interface BrowserActResult {
  ok: boolean;
  completed: number;
  /** An action may have taken effect before its response was lost. Observe before continuing. */
  uncertain?: boolean;
  url: string;
  title: string;
  /** Snapshot after the actions when available. */
  tree?: string;
  elements?: BrowserSnapshotNode[];
  /** The page was still loading or waiting on its own requests when that snapshot was taken. */
  loading?: boolean;
  downloads?: BrowserDownload[];
  fallback?: "computer_act";
  error?: string;
  /** What the page did that the bot should know, such as an alert that was closed. */
  note?: string;
  /** A JavaScript dialog the page has open on the screen, which page tools cannot answer. */
  dialog?: string;
}

export interface BrowserRunRequest {
  /** Python Playwright script executed against the live Chrome CDP session (`page`, `context`, `browser`, `json`). */
  code: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface BrowserRunResult {
  ok: boolean;
  url: string;
  title: string;
  output?: string;
  uncertain?: boolean;
  fallback?: "computer_act";
  error?: string;
}

/** A purchase step as the page shows it: the label and amount are page text. */
export interface BrowserPurchase {
  /** The page's host. An approval holds for this site only. */
  site: string;
  label: string;
  amount: string;
  /** Whether the amount is the one the button names or the total the page shows. */
  amountSource?: "button" | "page";
  /** The total the page shows beside a button that names its own amount; older computers omit it. */
  total?: string;
  /** The order lines the page lists above its total, as page text; none when it lists none or is older. */
  items?: BrowserPurchaseItem[];
}

/** An order line as the checkout page shows it, such as an item with its quantity, or delivery. */
export interface BrowserPurchaseItem {
  name: string;
  amount: string;
}

export interface BrowserPurchaseCheckRequest {
  /** The steps of a browser_act call; only clicks are looked at. */
  actions?: Array<{ kind: string; ref?: string }>;
  /**
   * Ask about clicks or a key on the screen, which name no element. `points` are the clicks' spots in screen
   * pixels; `enter` is a key that submits or presses the focused control.
   */
  desktop?: boolean;
  enter?: boolean;
  points?: Array<{ x: number; y: number }>;
  /** A click whose spot cannot be told (the page may have changed under it): the page decides. */
  unplaced?: boolean;
  signal?: AbortSignal;
}

/** `steps`: the indexes of the clicks that would complete the purchase. */
export interface BrowserPurchaseCheckResult {
  purchase: (BrowserPurchase & { steps: number[] }) | null;
  /**
   * The page could not be read because a JavaScript dialog is open on it: its type (alert, confirm,
   * prompt, beforeunload). The caller decides whether a press may answer it.
   */
  dialog?: string;
}

/** A sandbox must route these commands through its owned screen, never generic host execution. */
export type PageBrowserCommand =
  | { command: "navigate"; url: string; downloads?: string }
  | { command: "snapshot"; query?: string; downloads?: string }
  | { command: "act"; actions: BrowserActStep[]; downloads?: string }
  | { command: "run"; code: string; timeoutMs?: number }
  | {
      command: "purchase_check";
      actions?: BrowserPurchaseCheckRequest["actions"];
      desktop?: boolean;
      enter?: boolean;
      points?: BrowserPurchaseCheckRequest["points"];
      unplaced?: boolean;
    }
  | {
      command: "hydrate_session";
      connectionId: string;
      revision: number;
      force?: boolean;
      commitMarker?: boolean;
      clearAll?: boolean;
      keepOrigins?: string[];
      sites: Array<{
        siteKey: string;
        origin: string;
        cookies: unknown[];
        localStorage: unknown[];
        indexedDB: unknown[];
        storageComplete?: boolean;
      }>;
    };

export type PageBrowserResult = Partial<BrowserSnapshotResult & BrowserActResult> & {
  ok: boolean;
  /** Stdout captured from a `run` (Playwright CDP Code Mode) script. */
  output?: string;
  /** Internal browser helper diagnostics, validated before logging. */
  browserHealth?: unknown;
  browserCrash?: unknown;
  /** A purchase check: the page's host, and what the purchase is as the page shows it. */
  site?: string;
  purchase?: unknown;
  /** Per-cookie or per-origin hydration warnings when partial hydration occurred. */
  warnings?: string[];
  /** True when clearing revoked or removed browser origins failed and access must fail closed. */
  cleanupFailed?: boolean;
  /** True when live-browser hydration skipped work because the current revision is already applied. */
  skipped?: boolean;
};
