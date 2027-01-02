import { useSyncExternalStore } from "react";
import type {
  MobileBot,
  MobileBotSection,
  MobileGroup,
  MobileMe,
  MobileSpace,
} from "../api/mobile-types";
import { accountKey } from "../preferences/all-accounts";
import { retainInboxValue } from "./inbox-retention";

type InboxCacheSource = "empty" | "cached" | "live";

type ActiveInboxMe = Pick<MobileMe, "userId" | "spaceId" | "name"> &
  Partial<Pick<MobileMe, "botAvatarSet" | "labs" | "accountCreatedAt" | "dismissedChangelogIds">>;

export type ActiveInboxSnapshot = {
  apiBase: string;
  userId: string;
  spaceId: string;
  bots: MobileBot[];
  groups: MobileGroup[];
  botSections: MobileBotSection[];
  spaces: MobileSpace[];
  me: ActiveInboxMe;
  savedAt: number;
};

export type ParkedInboxSnapshot = {
  id: string;
  name: string;
  bots: MobileBot[];
  groups: MobileGroup[];
  botSections: MobileBotSection[];
  savedAt: number;
};

type AccountInboxEntry = {
  /** Monotonic fence bumped on sign-out, eviction, or wipe. */
  epoch: number;
  source: InboxCacheSource;
  syncing: boolean;
  active: ActiveInboxSnapshot | null;
  parked: ParkedInboxSnapshot | null;
};

type InboxCachePayload = {
  active?: ActiveInboxSnapshot;
  parked?: ParkedInboxSnapshot;
};

type InboxCacheEvent =
  | { type: "hydrate"; key: string; epoch: number; payload: InboxCachePayload }
  | { type: "syncStart"; key: string; epoch: number }
  | { type: "commitLive"; key: string; epoch: number; payload: InboxCachePayload }
  | { type: "syncFail"; key: string; epoch: number }
  | { type: "forget"; key: string }
  | { type: "forgetServer"; apiBase: string }
  | { type: "clearAll" };

type InboxCacheDiskAdapter = {
  writeAccount: (account: { apiBase: string; userId: string }, epoch: number) => void;
  hydrateParked: (account: { apiBase: string; userId: string }) => Promise<void>;
};

let diskAdapter: InboxCacheDiskAdapter | null = null;

/** Registers native disk persistence hooks without importing `expo-file-system` in UI modules. */
export function registerInboxCacheDiskAdapter(adapter: InboxCacheDiskAdapter | null): void {
  diskAdapter = adapter;
}

const EMPTY_ENTRY: AccountInboxEntry = {
  epoch: 1,
  source: "empty",
  syncing: false,
  active: null,
  parked: null,
};

function deriveParkedFromActive(active: ActiveInboxSnapshot): ParkedInboxSnapshot {
  const currentSpace = active.spaces.find((space) => space.id === active.spaceId);
  return {
    id: active.spaceId,
    name: currentSpace?.name ?? "",
    bots: active.bots,
    groups: active.groups,
    botSections: active.botSections,
    savedAt: active.savedAt,
  };
}

function retainActive(
  current: ActiveInboxSnapshot | null,
  next: ActiveInboxSnapshot,
): ActiveInboxSnapshot {
  if (!current || current.spaceId !== next.spaceId || current.userId !== next.userId) return next;
  return {
    ...next,
    bots: retainInboxValue(current.bots, next.bots),
    groups: retainInboxValue(current.groups, next.groups),
    botSections: retainInboxValue(current.botSections, next.botSections),
    spaces: retainInboxValue(current.spaces, next.spaces),
    me: retainInboxValue(current.me, next.me),
  };
}

function retainParked(
  current: ParkedInboxSnapshot | null,
  next: ParkedInboxSnapshot,
): ParkedInboxSnapshot {
  if (!current || current.id !== next.id) return next;
  return {
    ...next,
    bots: retainInboxValue(current.bots, next.bots),
    groups: retainInboxValue(current.groups, next.groups),
    botSections: retainInboxValue(current.botSections, next.botSections),
  };
}

export type AccountChatFields = Partial<{
  pinned: boolean;
  unread: boolean;
  snoozedUntil: string | null;
  sectionId: string | null;
  notifyOnFinish: boolean;
}>;

export type AccountChatPatch =
  | { type: "update"; kind: "bot" | "group"; chatId: string; update: AccountChatFields }
  | { type: "remove"; kind: "bot" | "group"; chatId: string };

export function patchChatRows<T extends { id: string }>(rows: T[], patch: AccountChatPatch): T[] {
  if (patch.type === "remove") {
    const next = rows.filter((row) => row.id !== patch.chatId);
    return next.length === rows.length ? rows : next;
  }
  let changed = false;
  const next = rows.map((row) => {
    if (row.id !== patch.chatId) return row;
    const entries = Object.entries(patch.update).filter(
      ([field, value]) => value !== undefined && (row as Record<string, unknown>)[field] !== value,
    );
    if (entries.length === 0) return row;
    changed = true;
    return { ...row, ...Object.fromEntries(entries) };
  });
  return changed ? next : rows;
}

function patchActiveChat(
  active: ActiveInboxSnapshot,
  patch: AccountChatPatch,
): ActiveInboxSnapshot {
  const bots = patch.kind === "bot" ? patchChatRows(active.bots, patch) : active.bots;
  const groups = patch.kind === "group" ? patchChatRows(active.groups, patch) : active.groups;
  let spacesChanged = false;
  const spaces = active.spaces.map((space) => {
    const nextBots = patch.kind === "bot" ? patchChatRows(space.bots, patch) : space.bots;
    const nextGroups = patch.kind === "group" ? patchChatRows(space.groups, patch) : space.groups;
    if (nextBots === space.bots && nextGroups === space.groups) return space;
    spacesChanged = true;
    return { ...space, bots: nextBots, groups: nextGroups };
  });
  if (bots === active.bots && groups === active.groups && !spacesChanged) return active;
  return { ...active, bots, groups, spaces: spacesChanged ? spaces : active.spaces };
}

function patchParkedChat(
  parked: ParkedInboxSnapshot,
  patch: AccountChatPatch,
): ParkedInboxSnapshot {
  const bots = patch.kind === "bot" ? patchChatRows(parked.bots, patch) : parked.bots;
  const groups = patch.kind === "group" ? patchChatRows(parked.groups, patch) : parked.groups;
  if (bots === parked.bots && groups === parked.groups) return parked;
  return { ...parked, bots, groups };
}

function keyMatchesServer(key: string, apiBase: string): boolean {
  try {
    const parsed: unknown = JSON.parse(key);
    return Array.isArray(parsed) && parsed[0] === apiBase;
  } catch {
    return false;
  }
}

/** Pure state transition matching `scripts/formal-models/inbox-cache.tla`. */
function reduceInboxCacheEntry(
  current: AccountInboxEntry,
  event: Exclude<InboxCacheEvent, { type: "forgetServer" | "clearAll" }>,
): AccountInboxEntry {
  switch (event.type) {
    case "hydrate": {
      if (event.epoch !== current.epoch) return current;
      // Disk cache never overwrites confirmed live data.
      if (current.source === "live") return current;
      const active =
        event.payload.active && !current.active ? event.payload.active : current.active;
      const derivedParked = active ? deriveParkedFromActive(active) : null;
      const parked = current.parked ?? event.payload.parked ?? derivedParked;
      if (!active && !parked) return current;
      return {
        ...current,
        source: "cached",
        active,
        parked,
      };
    }
    case "syncStart": {
      if (event.epoch !== current.epoch || current.syncing) return current;
      return { ...current, syncing: true };
    }
    case "commitLive": {
      if (event.epoch !== current.epoch) return current;
      const active = event.payload.active
        ? retainActive(current.active, event.payload.active)
        : current.active;
      const rawParked = event.payload.parked ?? (active ? deriveParkedFromActive(active) : null);
      const parked = rawParked ? retainParked(current.parked, rawParked) : current.parked;
      return {
        ...current,
        source: "live",
        syncing: false,
        active,
        parked,
      };
    }
    case "syncFail": {
      if (event.epoch !== current.epoch || !current.syncing) return current;
      return { ...current, syncing: false };
    }
    case "forget":
      return {
        epoch: current.epoch + 1,
        source: "empty",
        syncing: false,
        active: null,
        parked: null,
      };
  }
}

export function createInboxCacheStore() {
  let entries: ReadonlyMap<string, AccountInboxEntry> = new Map();
  const listeners = new Set<() => void>();

  function notify() {
    for (const listener of listeners) listener();
  }

  function get(key: string): AccountInboxEntry {
    return entries.get(key) ?? EMPTY_ENTRY;
  }

  function dispatch(event: InboxCacheEvent): boolean {
    if (event.type === "clearAll") {
      if (entries.size === 0) return false;
      const next = new Map<string, AccountInboxEntry>();
      for (const [key, entry] of entries) {
        next.set(key, reduceInboxCacheEntry(entry, { type: "forget", key }));
      }
      entries = next;
      notify();
      return true;
    }
    if (event.type === "forgetServer") {
      let changed = false;
      const next = new Map(entries);
      for (const [key, entry] of entries) {
        if (!keyMatchesServer(key, event.apiBase)) continue;
        const updated = reduceInboxCacheEntry(entry, { type: "forget", key });
        next.set(key, updated);
        changed = true;
      }
      if (!changed) return false;
      entries = next;
      notify();
      return true;
    }
    const current = get(event.key);
    const updated = reduceInboxCacheEntry(current, event);
    if (updated === current) return false;
    const next = new Map(entries);
    next.set(event.key, updated);
    entries = next;
    notify();
    return true;
  }

  function snapshot(): ReadonlyMap<string, AccountInboxEntry> {
    return entries;
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function epoch(key: string): number {
    return get(key).epoch;
  }

  function getActiveForBootstrap(
    apiBase: string,
    userId: string | undefined,
    spaceId: string | null,
  ): ActiveInboxSnapshot | null {
    if (!userId) return null;
    const entry = get(accountKey({ apiBase, userId }));
    if (entry.active) {
      if (!spaceId || entry.active.spaceId === spaceId) return entry.active;
      const matchingSpace = entry.active.spaces.find((space) => space.id === spaceId);
      if (matchingSpace) {
        // Keep the full Spaces roster visible immediately while the selected Space's full bot list syncs.
        return {
          ...entry.active,
          spaceId: matchingSpace.id,
          bots: [],
          groups: [],
          botSections: matchingSpace.botSections,
          me: { ...entry.active.me, spaceId: "" },
        };
      }
    }
    if (entry.parked && (!spaceId || entry.parked.id === spaceId)) {
      const parked = entry.parked;
      return {
        apiBase,
        userId,
        spaceId: parked.id,
        bots: parked.bots,
        groups: parked.groups,
        botSections: parked.botSections,
        spaces: [],
        me: { userId, spaceId: parked.id, name: "" },
        savedAt: parked.savedAt,
      };
    }
    return null;
  }

  return {
    get,
    epoch,
    snapshot,
    subscribe,
    hydrate(key: string, expectedEpoch: number, payload: InboxCachePayload): boolean {
      return dispatch({ type: "hydrate", key, epoch: expectedEpoch, payload });
    },
    syncStart(key: string, expectedEpoch = epoch(key)): number {
      dispatch({ type: "syncStart", key, epoch: expectedEpoch });
      return expectedEpoch;
    },
    commitLive(key: string, expectedEpoch: number, payload: InboxCachePayload): boolean {
      return dispatch({ type: "commitLive", key, epoch: expectedEpoch, payload });
    },
    syncFail(key: string, expectedEpoch: number): void {
      dispatch({ type: "syncFail", key, epoch: expectedEpoch });
    },
    forgetAccount(apiBase: string, userId: string): void {
      if (!userId) {
        dispatch({ type: "forgetServer", apiBase });
        return;
      }
      dispatch({ type: "forget", key: accountKey({ apiBase, userId }) });
    },
    forgetServer(apiBase: string): void {
      dispatch({ type: "forgetServer", apiBase });
    },
    clearAll(): void {
      dispatch({ type: "clearAll" });
    },
    persistAccount(account: { apiBase: string; userId: string }, expectedEpoch: number): void {
      diskAdapter?.writeAccount(account, expectedEpoch);
    },
    hydrateParkedAccount(account: { apiBase: string; userId: string }): Promise<void> {
      return diskAdapter?.hydrateParked(account) ?? Promise.resolve();
    },
    patchAccountChat(
      account: { apiBase: string; userId: string },
      patch: AccountChatPatch,
    ): boolean {
      const key = accountKey(account);
      const current = get(key);
      if (current.source === "empty" || (!current.active && !current.parked)) return false;
      const active = current.active ? patchActiveChat(current.active, patch) : null;
      const parked = current.parked ? patchParkedChat(current.parked, patch) : null;
      if (active === current.active && parked === current.parked) return false;
      const next = new Map(entries);
      next.set(key, { ...current, active, parked });
      entries = next;
      notify();
      diskAdapter?.writeAccount(account, current.epoch);
      return true;
    },
    getActiveForBootstrap,
  };
}

export const inboxCache = createInboxCacheStore();

export function useInboxCacheSnapshot(): ReadonlyMap<string, AccountInboxEntry> {
  return useSyncExternalStore(inboxCache.subscribe, inboxCache.snapshot);
}
