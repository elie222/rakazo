import { parseServerHeaders } from "@rakazo/contracts";
import * as SecureStore from "expo-secure-store";
import { currentSessionGeneration } from "./session";

/**
 * The session of an account this device is signed in to but not using, set aside by a server or
 * account switch so switching back needs no sign-in. The session in use keeps the usual keys.
 * A session parked without a known account (`userId` "") is the one kept per server before
 * accounts were tracked; it is still adopted when its server is entered.
 */
export type ServerSession = {
  token: string;
  /** The phone and any pending pairing key stay with this exact login in SecureStore. */
  phone?: string;
  /** Present only if the login was restored but its phone could not be written. */
  phoneNamespace?: string;
  spaceId: string;
  organizationSpaces: Record<string, string>;
};

/** Who a session belongs to, as the server last reported it. */
export type SignedInAccount = { userId: string; email: string };

/**
 * An account parked on this device, listed so it can be switched back to, with the headers its
 * server needs: the saved-server list may no longer hold that server.
 */
export type ParkedAccount = SignedInAccount & {
  apiBase: string;
  headers: Record<string, string>;
  leftAt: number;
};

const PARKED_ACCOUNTS_KEY = "rakazo.parked_accounts";

function hex(value: string): string {
  return Array.from(value, (char) => char.codePointAt(0)?.toString(16)).join("_");
}

/** One SecureStore entry per server and account; its key spells both out in characters a key allows. */
function storageKey(apiBase: string, userId: string): string {
  const server = `rakazo.server_session.${hex(apiBase)}`;
  return userId ? `${server}.${hex(userId)}` : server;
}

function parseServerSession(
  apiBase: string,
  userId: string,
  stored: string | null,
): ServerSession | null {
  if (!stored) return null;
  try {
    const value = JSON.parse(stored) as Record<string, unknown>;
    if (value.apiBase !== apiBase || typeof value.token !== "string" || !value.token) return null;
    if ((value.userId ?? "") !== userId) return null;
    const organizationSpaces =
      value.organizationSpaces && typeof value.organizationSpaces === "object"
        ? Object.fromEntries(
            Object.entries(value.organizationSpaces).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          )
        : {};
    return {
      token: value.token,
      ...(typeof value.phone === "string" && { phone: value.phone }),
      ...(typeof value.phoneNamespace === "string" && { phoneNamespace: value.phoneNamespace }),
      spaceId: typeof value.spaceId === "string" ? value.spaceId : "",
      organizationSpaces,
    };
  } catch {
    return null;
  }
}

/** The session kept for `apiBase` and `userId`; not ok when the store could not be read. */
export async function loadServerSession(
  apiBase: string,
  userId = "",
): Promise<{ ok: true; value: ServerSession | null } | { ok: false }> {
  try {
    return {
      ok: true,
      value: parseServerSession(
        apiBase,
        userId,
        await SecureStore.getItemAsync(storageKey(apiBase, userId)),
      ),
    };
  } catch {
    return { ok: false };
  }
}

/**
 * Keeps a session; an account's session is listed before it is stored, so none is kept unlisted.
 * A failed store leaves it listed: an earlier session may still be stored there, and an account
 * listed without one is unlisted when it is entered or signed out of.
 */
export function saveServerSession(
  apiBase: string,
  headers: Record<string, string>,
  session: ServerSession,
  account?: SignedInAccount,
): Promise<boolean> {
  const userId = account?.userId ?? "";
  return enqueue(async () => {
    const listed =
      !account ||
      (await writeParkedAccounts((current) => [
        { ...account, apiBase, headers, leftAt: Date.now() },
        ...current.filter((entry) => entry.apiBase !== apiBase || entry.userId !== userId),
      ]));
    if (!listed) return false;
    try {
      await SecureStore.setItemAsync(
        storageKey(apiBase, userId),
        JSON.stringify({ apiBase, ...(userId ? { userId } : {}), ...session }),
      );
      return true;
    } catch {
      return false;
    }
  });
}

/** Removes a kept session; an account stays listed until its session is gone. */
export function forgetServerSession(apiBase: string, userId = ""): Promise<boolean> {
  const key = storageKey(apiBase, userId);
  return enqueue(async () => {
    try {
      await SecureStore.deleteItemAsync(key);
    } catch {
      try {
        await SecureStore.setItemAsync(key, "");
      } catch {
        return false;
      }
    }
    return (
      !userId ||
      writeParkedAccounts((current) =>
        current.filter((entry) => entry.apiBase !== apiBase || entry.userId !== userId),
      )
    );
  });
}

let parked: ParkedAccount[] = [];
/** False until the list has been read, and while it could not be: an unread list is not an empty one. */
let readable = false;
let writes: Promise<unknown> = Promise.resolve();
const listeners = new Set<() => void>();

/** Accounts parked on this device, most recently left first; empty until `loadParkedAccounts`. */
export function parkedAccounts(): ParkedAccount[] {
  return parked;
}

/** Fires when the parked accounts or the account of the session in use change. */
export function subscribeParkedAccounts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function parseParkedAccounts(stored: string | null): ParkedAccount[] {
  if (!stored) return [];
  try {
    const value: unknown = JSON.parse(stored);
    if (!Array.isArray(value)) return [];
    return value
      .filter(
        (item): item is ParkedAccount =>
          Boolean(item) &&
          typeof item.apiBase === "string" &&
          typeof item.userId === "string" &&
          Boolean(item.userId) &&
          typeof item.email === "string" &&
          typeof item.leftAt === "number",
      )
      .map(({ apiBase, userId, email, headers, leftAt }) => ({
        apiBase,
        userId,
        email,
        headers: parseServerHeaders(headers) ?? {},
        leftAt,
      }))
      .sort((left, right) => right.leftAt - left.leftAt);
  } catch {
    return [];
  }
}

async function readParkedAccounts(): Promise<void> {
  try {
    parked = parseParkedAccounts(await SecureStore.getItemAsync(PARKED_ACCOUNTS_KEY));
    readable = true;
  } catch {
    // Nothing is listed, and nothing is written over what could not be read.
    readable = false;
    parked = [];
  }
  for (const listener of listeners) listener();
}

/**
 * Runs one task at a time: a read never publishes a list older than a write that landed, and a
 * session and its list entry change together.
 */
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const result = writes.then(task);
  writes = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export function loadParkedAccounts(): Promise<void> {
  return enqueue(readParkedAccounts);
}

async function readableParkedAccounts(): Promise<ParkedAccount[] | undefined> {
  if (!readable) await readParkedAccounts();
  return readable ? parked : undefined;
}

/** Unlike the menu, a restore needs to distinguish an unread list from an empty one. */
export function parkedAccountsForRestore(): Promise<ParkedAccount[] | undefined> {
  return enqueue(readableParkedAccounts);
}

/** Changes the list; only from a task `enqueue` runs. */
async function writeParkedAccounts(
  update: (current: ParkedAccount[]) => ParkedAccount[],
): Promise<boolean> {
  const current = await readableParkedAccounts();
  if (!current) return false;
  const next = update(current);
  try {
    if (next.length === 0) await SecureStore.deleteItemAsync(PARKED_ACCOUNTS_KEY);
    else await SecureStore.setItemAsync(PARKED_ACCOUNTS_KEY, JSON.stringify(next));
  } catch {
    return false;
  }
  parked = next;
  for (const listener of listeners) listener();
  return true;
}

/** The account the session in use belongs to, as its last `me` answer reported it. */
let sessionAccount: { generation: number; apiBase: string; account: SignedInAccount } | undefined;

export function noteSessionAccount(
  generation: number,
  apiBase: string,
  reported: { userId?: unknown; email?: unknown },
): void {
  const { userId, email } = reported;
  if (generation !== currentSessionGeneration()) return;
  if (typeof userId !== "string" || !userId || typeof email !== "string") return;
  const known = currentSessionAccount(apiBase);
  if (known?.userId === userId && known.email === email) return;
  sessionAccount = { generation, apiBase, account: { userId, email } };
  for (const listener of listeners) listener();
}

/** The account of the session in use on `apiBase`, when this session has reported it. */
export function currentSessionAccount(apiBase: string): SignedInAccount | undefined {
  return sessionAccount?.generation === currentSessionGeneration() &&
    sessionAccount.apiBase === apiBase
    ? sessionAccount.account
    : undefined;
}

type AccountCacheInvalidator = {
  forgetAccount: (apiBase: string, userId: string) => void;
  forgetServer: (apiBase: string) => void;
  clearAll: () => void;
};

const accountCacheInvalidators = new Set<AccountCacheInvalidator>();

/** Registers a per-account cache wipe fired on sign-out, rejection, or parked-session revocation. */
export function registerAccountCacheInvalidator(invalidator: AccountCacheInvalidator): () => void {
  accountCacheInvalidators.add(invalidator);
  return () => {
    accountCacheInvalidators.delete(invalidator);
  };
}

export function invalidateAccountCache(apiBase: string, userId = ""): void {
  for (const invalidator of accountCacheInvalidators) {
    if (userId) invalidator.forgetAccount(apiBase, userId);
    else invalidator.forgetServer(apiBase);
  }
}

export function invalidateAllAccountCaches(): void {
  for (const invalidator of accountCacheInvalidators) invalidator.clearAll();
}
