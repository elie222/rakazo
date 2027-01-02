import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { MAX_SIGNED_IN_ACCOUNTS } from "@rakazo/contracts";
import { useNavigation } from "expo-router";
import { useRef, useState } from "react";
import { Alert } from "react-native";
import { currentApiBase } from "../../lib/api/api";
import { revokeServerSession, switchAccount } from "../../lib/api/api-server";
import { probeApiBase } from "../../lib/api/endpoint";
import { savedServers } from "../../lib/api/saved-servers";
import { serverHeaders } from "../../lib/api/server-headers";
import {
  accountTitle,
  accountToDropForNew,
  otherAccounts,
  serverMenuTarget,
} from "../../lib/api/server-menu";
import type { ParkedAccount, SignedInAccount } from "../../lib/api/server-sessions";
import { currentSessionAccount, parkedAccounts } from "../../lib/api/server-sessions";
import { currentSessionGeneration } from "../../lib/api/session";
import { replaceWithSignIn } from "../../lib/auth/auth-routing";
import { primeSavedChatsScope } from "../../lib/inbox/saved-chats";
import { organizationSwitchEpoch } from "../../lib/spaces/organizations";
import { confirmUnsentSendLoss } from "../../lib/thread/send/unsent-send-warning";

export function accountServer(target: ParkedAccount) {
  const { apiBase, headers } = target;
  return apiBase === currentApiBase()
    ? { apiBase, headers: serverHeaders(apiBase) }
    : (serverMenuTarget(apiBase, savedServers()) ?? { apiBase, headers });
}

function confirmDrop(account: ParkedAccount, t: ReturnType<typeof useLingui>["t"]) {
  const name = accountTitle(account);
  return new Promise<boolean>((resolve) => {
    Alert.alert(
      t`Sign out of ${name}?`,
      t`This device keeps up to ${ph({ max: MAX_SIGNED_IN_ACCOUNTS })} accounts signed in. Adding another signs out of the one used longest ago.`,
      [
        { text: t`Cancel`, style: "cancel", onPress: () => resolve(false) },
        { text: t`Sign out`, style: "destructive", onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

/**
 * Switching to another signed-in account or adding one.
 * `onSwitched` runs after a switch lands, for a screen that showed the previous account.
 */
export function useAccountSwitching(
  current: string,
  account: SignedInAccount | undefined,
  onSwitched?: () => void,
) {
  const { t } = useLingui();
  const navigation = useNavigation();
  const [switching, setSwitching] = useState(false);
  const busy = useRef(false);

  /** Runs one switch at a time, while this screen still shows the session it started from. */
  async function run(work: (stillCurrent: () => boolean) => Promise<void>) {
    const generation = currentSessionGeneration();
    const organizationEpoch = organizationSwitchEpoch();
    const stillCurrent = () =>
      navigation.isFocused() &&
      currentApiBase() === current &&
      currentSessionGeneration() === generation &&
      organizationSwitchEpoch() === organizationEpoch;
    busy.current = true;
    setSwitching(true);
    try {
      await work(stillCurrent);
    } finally {
      busy.current = false;
      setSwitching(false);
    }
  }

  const switchToAccount = (
    target: ParkedAccount,
    open?: () => void | Promise<void>,
    beforeSwitch?: () => Promise<void>,
    options?: { skipProbe?: boolean; primeSpaceId?: string },
  ) =>
    run(async (stillCurrent) => {
      const listed = () => stillCurrent() && parkedAccounts().includes(target);
      if (beforeSwitch) {
        await beforeSwitch();
        if (!listed()) return;
      }
      const sameServer = target.apiBase === current;
      const server = accountServer(target);
      if (!sameServer && !options?.skipProbe) {
        const probed = await probeApiBase(server.apiBase, fetch, server.headers);
        if (!listed()) return;
        if (!probed.ok) {
          Alert.alert(t`Could not switch accounts`, probed.error);
          return;
        }
      }
      if (!(await confirmUnsentSendLoss("account-switch")) || !listed()) return;
      const switched = await switchAccount(server, target.userId);
      if (switched.ok) {
        onSwitched?.();
        if (
          currentApiBase() === target.apiBase &&
          currentSessionAccount(target.apiBase)?.userId === target.userId
        ) {
          if (options?.primeSpaceId) {
            await primeSavedChatsScope({
              apiBase: target.apiBase,
              userId: target.userId,
              spaceId: options.primeSpaceId,
            });
          }
          await open?.();
        }
      } else if (navigation.isFocused()) Alert.alert(t`Could not switch accounts`, switched.error);
    });

  const addAccount = () =>
    run(async (stillCurrent) => {
      // Parked without its account, the session would be unlisted, with no way back to it.
      if (!account) {
        Alert.alert(t`Could not add an account`, t`Try again.`);
        return;
      }
      const dropping = accountToDropForNew(otherAccounts(current, account, parkedAccounts()));
      if (dropping && (!(await confirmDrop(dropping, t)) || !stillCurrent())) return;
      if (!(await confirmUnsentSendLoss("account-switch")) || !stillCurrent()) return;
      const parked = await switchAccount(
        { apiBase: current, headers: serverHeaders(current) },
        null,
      );
      if (!parked.ok) {
        if (navigation.isFocused()) Alert.alert(t`Could not add an account`, parked.error);
        return;
      }
      // Signed out only once nothing can stop the add; a failure leaves one account over the cap.
      if (dropping) {
        await revokeServerSession(dropping.apiBase, dropping.headers, dropping.userId);
      }
      replaceWithSignIn();
    });

  return {
    switching,
    run,
    /** Whether a menu action may start now: no switch running, and this session still shown. */
    canAct: () => !busy.current && navigation.isFocused() && currentApiBase() === current,
    switchToAccount,
    addAccount,
  };
}
