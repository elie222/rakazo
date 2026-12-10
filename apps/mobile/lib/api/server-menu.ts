import type { MenuAction } from "@expo/ui/community/menu";
import { ph, t } from "@lingui/core/macro";
import { MAX_SIGNED_IN_ACCOUNTS } from "@rakazo/contracts";
import { defaultApiBase, displaySavedServer, usesCustomApiBase } from "./endpoint";
import type { SavedServer } from "./saved-servers";
import type { ParkedAccount, SignedInAccount } from "./server-sessions";

export const SERVER_ACTION_PREFIX = "server:";
export const ACCOUNT_ACTION_PREFIX = "account:";
export const ADD_SERVER = "add-server";
export const ADD_ACCOUNT = "add-account";
export const REMOVE_SERVER_PREFIX = "remove-server:";

const defaultServer: SavedServer = { apiBase: defaultApiBase(), headers: {} };

export function serverMenuTarget(apiBase: string, saved: readonly SavedServer[]) {
  return apiBase === defaultServer.apiBase
    ? defaultServer
    : saved.find((entry) => entry.apiBase === apiBase);
}

export function serverMenuEntries(
  current: string,
  saved: readonly SavedServer[],
  currentHeaders: Record<string, string> = {},
): SavedServer[] {
  const known = saved.find((entry) => entry.apiBase === current);
  return [
    known ?? { apiBase: current, headers: currentHeaders },
    ...saved.filter(
      (entry) => entry.apiBase !== current && entry.apiBase !== defaultServer.apiBase,
    ),
    ...(current === defaultServer.apiBase ? [] : [defaultServer]),
  ];
}

/** Parked accounts besides the one in use; a stale copy of the account in use is not another. */
export function otherAccounts(
  current: string,
  account: SignedInAccount | undefined,
  parked: readonly ParkedAccount[],
): ParkedAccount[] {
  return parked.filter((entry) => entry.apiBase !== current || entry.userId !== account?.userId);
}

/** The account signed out to make room for another, or none while there is room. */
export function accountToDropForNew(others: readonly ParkedAccount[]): ParkedAccount | undefined {
  return others.length + 1 >= MAX_SIGNED_IN_ACCOUNTS ? others.at(-1) : undefined;
}

export function accountActionId(account: Pick<ParkedAccount, "apiBase" | "userId">): string {
  return `${ACCOUNT_ACTION_PREFIX}${JSON.stringify([account.apiBase, account.userId])}`;
}

export function accountFromAction(
  action: string,
  parked: readonly ParkedAccount[],
): ParkedAccount | undefined {
  try {
    const [apiBase, userId] = JSON.parse(action.slice(ACCOUNT_ACTION_PREFIX.length)) as unknown[];
    return parked.find((entry) => entry.apiBase === apiBase && entry.userId === userId);
  } catch {
    return undefined;
  }
}

/** An account by its email, and by its server too when that is not the default one. */
export function accountTitle(account: { apiBase: string; email: string }): string {
  return account.apiBase === defaultServer.apiBase
    ? account.email
    : t`${ph({ email: account.email })} on ${ph({ server: displaySavedServer(account.apiBase) })}`;
}

/** The other signed-in accounts, each switching to itself. */
export function accountSwitchActions(others: readonly ParkedAccount[]): MenuAction[] {
  return others.map((account) => ({
    id: accountActionId(account),
    title: accountTitle(account),
    state: "off" as const,
  }));
}

export function addAccountAction(title: string): MenuAction {
  return { id: ADD_ACCOUNT, title, image: "person.badge.plus" };
}

export function showsServerTitle(current: string, entries: readonly SavedServer[]): boolean {
  return usesCustomApiBase(current) || entries.some((entry) => entry.apiBase !== current);
}

/**
 * The place switches go: with other accounts signed in, the account in use and each other account,
 * then servers no listed account is on; with none, servers as before.
 */
export function serverMenuActions(
  current: string,
  entries: readonly SavedServer[],
  organizationActions: MenuAction[],
  titles: { addServer: string; addAccount: string; removeServer: string },
  accounts: {
    current: SignedInAccount | undefined;
    others: readonly ParkedAccount[];
    hasPerServerSession?: (apiBase: string) => boolean;
  } = {
    current: undefined,
    others: [],
  },
): MenuAction[] {
  const { others } = accounts;
  const currentAsAccount = others.length > 0 && accounts.current !== undefined;
  const listedAccounts: MenuAction[] =
    others.length > 0
      ? [
          ...(accounts.current
            ? [
                {
                  id: `${SERVER_ACTION_PREFIX}${current}`,
                  title: accountTitle({ apiBase: current, email: accounts.current.email }),
                  state: "on" as const,
                },
              ]
            : []),
          ...accountSwitchActions(others),
        ]
      : [];
  const servers = entries
    .filter(
      (entry) =>
        !(entry.apiBase === current && currentAsAccount) &&
        // A session kept per server beside parked accounts is reached only through its server row.
        (!others.some((account) => account.apiBase === entry.apiBase) ||
          accounts.hasPerServerSession?.(entry.apiBase)),
    )
    .map((entry) => ({
      id: `${SERVER_ACTION_PREFIX}${entry.apiBase}`,
      title: displaySavedServer(entry.apiBase),
      state: entry.apiBase === current ? ("on" as const) : ("off" as const),
    }));
  // A native menu row has no long press of its own, so saved servers are removed from a submenu.
  // The server in use stays, like under Recent servers; the default server is never saved.
  const removable: MenuAction[] = entries
    .filter((entry) => entry.apiBase !== current && entry.apiBase !== defaultServer.apiBase)
    .map((entry) => ({
      id: `${REMOVE_SERVER_PREFIX}${entry.apiBase}`,
      title: displaySavedServer(entry.apiBase),
      attributes: { destructive: true },
    }));
  return [
    { id: "servers", title: "", displayInline: true, subactions: [...listedAccounts, ...servers] },
    ...(organizationActions.length > 0
      ? [{ id: "organizations", title: "", displayInline: true, subactions: organizationActions }]
      : []),
    addAccountAction(titles.addAccount),
    { id: ADD_SERVER, title: titles.addServer, image: "plus" },
    ...(removable.length > 0
      ? [
          {
            id: "remove-servers",
            title: titles.removeServer,
            image: "trash" as const,
            subactions: removable,
          },
        ]
      : []),
  ];
}
