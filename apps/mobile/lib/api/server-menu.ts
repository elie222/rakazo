import type { MenuAction } from "@expo/ui/community/menu";
import { ph, t } from "@lingui/core/macro";
import { MAX_SIGNED_IN_ACCOUNTS } from "@rakazo/contracts";
import { defaultApiBase, displaySavedServer, usesCustomApiBase } from "./endpoint";
import type { SavedServer } from "./saved-servers";
import type { ParkedAccount, SignedInAccount } from "./server-sessions";

export const SERVER_ACTION_PREFIX = "server:";
export const ADD_SERVER = "add-server";
export const ADD_ACCOUNT = "add-account";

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

/** An account by its email, and by its server too when that is not the default one. */
export function accountTitle(account: { apiBase: string; email: string }): string {
  return account.apiBase === defaultServer.apiBase
    ? account.email
    : t`${ph({ email: account.email })} on ${ph({ server: displaySavedServer(account.apiBase) })}`;
}

export function addAccountAction(title: string): MenuAction {
  return { id: ADD_ACCOUNT, title, image: "person.badge.plus" };
}

export function showsServerRow(current: string, entries: readonly SavedServer[]): boolean {
  return usesCustomApiBase(current) || entries.some((entry) => entry.apiBase !== current);
}

/** Servers to switch between from the Account screen, plus adding another server. */
export function serverMenuActions(
  current: string,
  entries: readonly SavedServer[],
  titles: { addServer: string },
): MenuAction[] {
  return [
    {
      id: "servers",
      title: "",
      displayInline: true,
      subactions: entries.map((entry) => ({
        id: `${SERVER_ACTION_PREFIX}${entry.apiBase}`,
        title: displaySavedServer(entry.apiBase),
        state: entry.apiBase === current ? ("on" as const) : ("off" as const),
      })),
    },
    { id: ADD_SERVER, title: titles.addServer, image: "plus" },
  ];
}

type InboxAccount = Pick<ParkedAccount, "apiBase" | "email">;

export function inboxAccountTitle(account: InboxAccount, accounts: readonly InboxAccount[]) {
  const server =
    account.apiBase === defaultServer.apiBase ? "Rakazo" : displaySavedServer(account.apiBase);
  const email =
    account.email &&
    accounts.some((other) => other.apiBase === account.apiBase && other.email !== account.email)
      ? account.email
      : undefined;
  return { server, email };
}
