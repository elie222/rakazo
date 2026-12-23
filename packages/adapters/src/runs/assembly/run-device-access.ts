import { APP_USAGE_TODAY, disabledBuiltinToolSet } from "@rakazo/contracts";
import { bestEffort, getLogger } from "@rakazo/logging";
import { USER_CLOUD_AGENT_KEY_PREFIX } from "../../cloud-agents/cloud-agent-factory.js";
import { cloudAgentAccess } from "../../cloud-agents/cloud-agent-service.js";
import { grantedPhones } from "../../devices/registry/paired-phones.js";
import { PHONE_APP_USAGE_TOOL } from "../../devices/tools/phone-app-usage.tool-definition.js";
import { routineComputerFingerprint } from "../../routines/routine-owner-computer.js";
import type { RunHold } from "../lifecycle/run-attempt.js";
import type { UserComputerState } from "../tools/run-tools-user-computer.js";
import {
  hasScreenControl,
  USER_COMPUTER_SHELL_TOOL,
  userComputerOwner,
} from "../tools/run-tools-user-computer.js";
import type { ConnectedRun, RunRecords } from "./run-assembly-records.js";
// Pairing and grants depend on the authorized run records, not the chosen model.
// Each device tool still checks live access when called.
export async function loadDeviceAccess(
  hold: RunHold,
  records: RunRecords,
  connected: ConnectedRun,
) {
  const { deps, run } = hold;
  const { bot, conversationRun, origin, sourceMessage, nonOwnerChatRun } = records;
  const disabledBuiltinTools = disabledBuiltinToolSet(bot.disabledBuiltinTools);
  const userComputerOwnerId = userComputerOwner({
    trigger: conversationRun.trigger,
    sourceRole: (origin?.sourceMessage ?? sourceMessage)?.role,
    messagingChannelRun: nonOwnerChatRun,
    runUserId: run.userId,
    botUserId: bot.userId,
    // Keep the approved run isolated from new skill text even when that match
    // turns the device switch off. The settings view checks the same fingerprint.
    ownerComputerRoutine:
      records.ownerComputerRoutine &&
      routineComputerFingerprint(records.task.prompt, records.agentSkills) !== null,
  });
  let userComputer: UserComputerState;
  let userComputerShell = false;
  let userComputerScreen = false;
  let userComputerConnected: boolean | undefined;
  // Offer tools by pairing and grants, so connection changes leave the prompt prefix stable.
  // Each call checks the live connection again.
  const [computers, phones, agents] = await Promise.all([
    userComputerOwnerId && deps.userDevices && !disabledBuiltinTools.has(USER_COMPUTER_SHELL_TOOL)
      ? bestEffort("list the user's paired computers", deps.userDevices.list(userComputerOwnerId))
      : undefined,
    userComputerOwnerId && !disabledBuiltinTools.has(PHONE_APP_USAGE_TOOL)
      ? bestEffort(
          "list the user's granted phones",
          grantedPhones(deps.prisma, userComputerOwnerId, APP_USAGE_TODAY),
        )
      : undefined,
    connected.cloudAgentPromise,
  ]);
  if (computers?.length) {
    userComputerShell = computers.some((computer) => !computer.screenOnly);
    userComputerScreen = computers.some((computer) => hasScreenControl(computer.platform));
    if (userComputerShell || userComputerScreen) {
      userComputer = "paired";
      userComputerConnected = computers.some((computer) => computer.connected);
    }
  } else if (computers) userComputer = "unpaired";
  const phoneAppUsage = Boolean(phones?.length);
  const access = cloudAgentAccess(agents);
  // Revocation blocks new instructions, but existing owned agents still need cleanup.
  const cloudAgentCleanupEnabled = Boolean(
    !access.cloudAgent &&
      deps.userCloudAgents &&
      (await deps.prisma.cloudAgent
        .findFirst({
          where: {
            spaceId: run.spaceId,
            userId: run.userId,
            providerKey: { startsWith: USER_CLOUD_AGENT_KEY_PREFIX },
          },
          select: { id: true },
        })
        .catch((error: unknown) => {
          getLogger().warn("cloud_agent.cleanup_lookup_failed", { error });
          return null;
        })),
  );
  return {
    userComputerOwnerId,
    userComputer,
    userComputerShell,
    userComputerScreen,
    userComputerConnected,
    phoneAppUsage,
    ...access,
    cloudAgentCleanupEnabled,
  };
}
