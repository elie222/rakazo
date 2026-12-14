import { readStoredString, writeStoredString } from "./stored-preference";

const STORAGE_PREFIX = "autobots:bots-sidebar-collapsed:";

export function botsSidebarCollapsedStorageKey(userId: string | null | undefined): string | null {
  if (!userId) return null;
  return `${STORAGE_PREFIX}${userId}`;
}

export function readBotsSidebarCollapsed(userId: string | null | undefined): boolean {
  const storageKey = botsSidebarCollapsedStorageKey(userId);
  return storageKey ? readStoredString(storageKey) === "1" : false;
}

export function writeBotsSidebarCollapsed(
  userId: string | null | undefined,
  collapsed: boolean,
): void {
  const storageKey = botsSidebarCollapsedStorageKey(userId);
  if (storageKey) writeStoredString(storageKey, collapsed ? "1" : null);
}

export const BOTS_SIDEBAR_MINI_WIDTH = 72;
export const BOTS_SIDEBAR_DEFAULT_WIDTH = 316;
export const BOTS_SIDEBAR_MIN_WIDTH = 256;
export const BOTS_SIDEBAR_MAX_WIDTH = 480;
export const BOTS_SIDEBAR_SNAP_WIDTH = 160;
const MIN_CHAT_WIDTH = 320;

export function botsSidebarWidthStorageKey(userId: string | null | undefined): string | null {
  return userId ? `autobots:bots-sidebar-width:${userId}` : null;
}

export function maximumBotsSidebarWidth(viewportWidth: number): number {
  return Math.max(
    BOTS_SIDEBAR_MIN_WIDTH,
    Math.min(BOTS_SIDEBAR_MAX_WIDTH, viewportWidth - MIN_CHAT_WIDTH),
  );
}

export function clampBotsSidebarWidth(width: number, maximum = BOTS_SIDEBAR_MAX_WIDTH) {
  return Math.max(BOTS_SIDEBAR_MIN_WIDTH, Math.min(maximum, width));
}

export function readBotsSidebarWidth(userId: string | null | undefined): number {
  const key = botsSidebarWidthStorageKey(userId);
  if (!key) return BOTS_SIDEBAR_DEFAULT_WIDTH;
  const raw = readStoredString(key);
  // Number(null) and Number("") are 0, which would read as a saved width.
  if (raw === null || raw.trim() === "") return BOTS_SIDEBAR_DEFAULT_WIDTH;
  const saved = Number(raw);
  return Number.isFinite(saved) ? clampBotsSidebarWidth(saved) : BOTS_SIDEBAR_DEFAULT_WIDTH;
}

export function writeBotsSidebarWidth(userId: string | null | undefined, width: number): void {
  const key = botsSidebarWidthStorageKey(userId);
  if (!key || !Number.isFinite(width)) return;
  writeStoredString(key, String(clampBotsSidebarWidth(width)));
}
