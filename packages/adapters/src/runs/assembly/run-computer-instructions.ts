import { deadlineSignal } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { diskNoteInstruction } from "../../computers/computer-disk.js";
import { sandboxKindCapabilities } from "../../computers/sandbox/sandbox-kind-capabilities.js";
import { teamWorkspaceInstruction } from "../../computers/screens/computer-support.prompt.js";
import type { RunHold } from "../lifecycle/run-attempt.js";
import type {
  PreparedRunComputer,
  RunCapabilities,
  SelectedRunTools,
} from "./run-assembly-capabilities.js";
import type { ConnectedRun, RunRecords } from "./run-assembly-records.js";
import {
  COMPUTER_USE_INSTRUCTION,
  dockerComputerToolInstruction,
  hostComputerInstruction,
  PRIVATE_WORKSPACE_INSTRUCTION,
  persistentComputerInstruction,
  RESUMABLE_SERVICES_INSTRUCTION,
} from "./run-instructions.prompt.js";

export async function loadComputerInstructions(
  hold: RunHold,
  parts: {
    records: RunRecords;
    connected: ConnectedRun;
    computer: PreparedRunComputer;
    capabilities: RunCapabilities;
    tools: SelectedRunTools;
  },
) {
  const { deps } = hold;
  const { heldForTakeover } = hold.takeover;
  const { bot, shellProxyInstruction } = parts.records;
  const { context } = parts.connected;
  const { computerAvailable, computerKind, computerMode, graphical, storedComputer } =
    parts.computer;
  if (!computerAvailable)
    return { hostEnvironment: undefined, computerInstruction: "", workspaceInstruction: "" };
  const { disabledBuiltinTools, graphicalToolsAllowed } = parts.capabilities;
  const { tools } = parts.tools;
  const baseComputerInstruction = persistentComputerInstruction({
    heldForTakeover,
    graphicalToolsAllowed,
    graphical,
    disabled: disabledBuiltinTools,
  });
  const offeredToolNames = new Set(tools.map((tool) => tool.name));
  const dockerToolInstruction = dockerComputerToolInstruction(
    computerKind,
    disabledBuiltinTools,
    offeredToolNames,
  );
  const hostEnvironment = sandboxKindCapabilities(computerKind).nativeShell
    ? await bestEffort(
        "read host computer environment",
        deps.sandbox.environment?.(
          {
            id: storedComputer.providerRef ?? storedComputer.id,
            botId: storedComputer.homeKey,
            kind: computerKind,
            providerRef: storedComputer.providerRef ?? "",
          },
          { ...context, signal: deadlineSignal(2000, context.signal) },
        ),
      )
    : undefined;
  const hostInstruction = hostEnvironment
    ? hostComputerInstruction(computerKind, hostEnvironment)
    : undefined;
  // Shared platform computer guidance only; per-host/per-computer/per-bot details go in
  // workspaceInstruction so the leading system prefix stays cacheable across users.
  const computerInstruction = [
    COMPUTER_USE_INSTRUCTION,
    !hostInstruction && dockerToolInstruction
      ? `${baseComputerInstruction} ${dockerToolInstruction}`
      : baseComputerInstruction,
    sandboxKindCapabilities(computerKind).systemdOnResume &&
      offeredToolNames.has("shell") &&
      RESUMABLE_SERVICES_INSTRUCTION,
  ]
    .filter(Boolean)
    .join(" ");
  const workspaceInstruction = [
    computerMode === "team" ? teamWorkspaceInstruction(bot.id) : PRIVATE_WORKSPACE_INSTRUCTION,
    hostInstruction,
    !sandboxKindCapabilities(computerKind).nativeShell && shellProxyInstruction,
    diskNoteInstruction(storedComputer),
  ]
    .filter(Boolean)
    .join(" ");
  return { hostEnvironment, computerInstruction, workspaceInstruction };
}

export type ComputerInstructions = Awaited<ReturnType<typeof loadComputerInstructions>>;
