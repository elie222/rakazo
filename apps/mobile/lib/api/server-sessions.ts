import * as SecureStore from "expo-secure-store";

/**
 * The session of a server this device is signed in to but not using, set aside by a server switch
 * so switching back needs no sign-in. The server in use keeps its session in the usual keys.
 */
export type ServerSession = {
  token: string;
  spaceId: string;
  organizationSpaces: Record<string, string>;
};

/** One SecureStore entry per server; its key spells out the origin in characters a key allows. */
function storageKey(apiBase: string): string {
  return `rakazo.server_session.${Array.from(apiBase, (char) => char.codePointAt(0)?.toString(16)).join("_")}`;
}

function parseServerSession(apiBase: string, stored: string | null): ServerSession | null {
  if (!stored) return null;
  try {
    const value = JSON.parse(stored) as Record<string, unknown>;
    if (value.apiBase !== apiBase || typeof value.token !== "string" || !value.token) return null;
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
      spaceId: typeof value.spaceId === "string" ? value.spaceId : "",
      organizationSpaces,
    };
  } catch {
    return null;
  }
}

/** The session kept for `apiBase`; not ok when the store could not be read. */
export async function loadServerSession(
  apiBase: string,
): Promise<{ ok: true; value: ServerSession | null } | { ok: false }> {
  try {
    return {
      ok: true,
      value: parseServerSession(apiBase, await SecureStore.getItemAsync(storageKey(apiBase))),
    };
  } catch {
    return { ok: false };
  }
}

export async function saveServerSession(apiBase: string, session: ServerSession): Promise<boolean> {
  try {
    await SecureStore.setItemAsync(storageKey(apiBase), JSON.stringify({ apiBase, ...session }));
    return true;
  } catch {
    return false;
  }
}

export async function forgetServerSession(apiBase: string): Promise<boolean> {
  try {
    await SecureStore.deleteItemAsync(storageKey(apiBase));
    return true;
  } catch {
    try {
      await SecureStore.setItemAsync(storageKey(apiBase), "");
      return true;
    } catch {
      return false;
    }
  }
}
