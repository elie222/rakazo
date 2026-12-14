import type { PrismaPushTokenStore, WorkActivities } from "@autobots/adapters";
import { removePiUserSessions } from "@autobots/adapters";
import type { AuthEnv } from "@autobots/auth";
import type { ThreadEvents } from "@autobots/db";
import { getLogger } from "@autobots/logging";
import { deleteAccountContent } from "../account/account-deletion.js";
import type { SpaceDeletionDeps } from "../spaces/space-deletion.js";
import type { DeviceStore } from "./user-devices.js";
import { endUserDeviceSession } from "./user-devices.js";

/** Cleanup after a change that already happened: a failure is logged, never thrown. */
async function logged(label: string, cleanup: Promise<void> | undefined) {
  await cleanup?.catch((error) => getLogger().error(label, error));
}

type AccountDeletionDeps = {
  spaceDeletion: SpaceDeletionDeps;
  events: ThreadEvents;
  pushTokens: PrismaPushTokenStore;
  workActivities: WorkActivities | undefined;
};

/** The same teardown for self-service and operator deletion. */
export function accountDeletionHooks(
  deps: AccountDeletionDeps,
): Required<Pick<AuthEnv, "beforeDeleteUser">> {
  const { spaceDeletion, pushTokens, workActivities } = deps;
  const { dataDir } = spaceDeletion;
  return {
    beforeDeleteUser: async (userId) => {
      // Calendar cleanup runs under the Space claims, before content teardown.
      await deleteAccountContent({ ...spaceDeletion, events: deps.events }, userId);
      await removePiUserSessions(dataDir, userId);
      await logged("push token removal failed", pushTokens.remove(userId));
      // Before the rows go with the account, so its phones' cards end too.
      await logged("live status card removal failed", workActivities?.endUser(userId));
    },
  };
}

/** What the auth library calls as accounts and sessions end. */
export function accountLifecycleHooks(
  deps: AccountDeletionDeps & { deviceSessions: DeviceStore },
): Pick<AuthEnv, "beforeDeleteUser" | "afterDeleteSession" | "afterReplaceSession"> {
  const { pushTokens, workActivities, deviceSessions } = deps;
  return {
    ...accountDeletionHooks(deps),
    // The session change already happened, so a registration cleanup failure must not fail sign-out.
    afterDeleteSession: async (session) => {
      await logged("push token removal failed", pushTokens.endSession(session.userId, session.id));
      await logged(
        "live status card removal failed",
        workActivities?.endSession(session.userId, session.id),
      );
      await logged("user device revocation failed", endUserDeviceSession(deviceSessions, session));
    },
    afterReplaceSession: async (previous, session) => {
      await logged(
        "push token session update failed",
        pushTokens.endSession(session.userId, previous.id, session.id),
      );
      await logged(
        "live status card session update failed",
        workActivities?.endSession(session.userId, previous.id, session.id),
      );
      await logged(
        "user device session update failed",
        endUserDeviceSession(deviceSessions, previous, session),
      );
    },
  };
}
