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
  ownerComputerRoutineInstruction,
  PRIVATE_WORKSPACE_INSTRUCTION,
  persistentComputerInstruction,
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
  const { bot } = parts.records;
  const { context } = parts.connected;
  const { computerKind, computerMode, graphical, storedComputer } = parts.computer;
  const { disabledBuiltinTools, graphicalToolsAllowed } = parts.capabilities;
  const { tools } = parts.tools;
  const offeredToolNames = new Set(tools.map((tool) => tool.name));
  // A routine with its owner's computer has none of the bot's own (see selectBuiltinToolsForRun's
  // ownPromptOnly), so it is told nothing about that sandbox: neither its guidance, nor its host
  // and home, nor its disk.
  if (parts.records.ownerComputerRoutine) {
    return {
      hostEnvironment: undefined,
      computerInstruction: ownerComputerRoutineInstruction(offeredToolNames),
      workspaceInstruction: "",
    };
  }
  const baseComputerInstruction = persistentComputerInstruction({
    heldForTakeover,
    graphicalToolsAllowed,
    graphical,
    disabled: disabledBuiltinTools,
  });
  const dockerToolInstruction = dockerComputerToolInstruction(
    computerKind,
    disabledBuiltinTools,
    offeredToolNames,
  );
  const hostEnvironment = sandboxKindCapabilities(computerKind).nativeShell
    ? await deps.sandbox
        .environment?.(
          {
            id: storedComputer.providerRef ?? storedComputer.id,
            botId: storedComputer.homeKey,
            kind: computerKind,
            providerRef: storedComputer.providerRef ?? "",
          },
          {
            ...context,
            signal: AbortSignal.any([context.signal, AbortSignal.timeout(2000)]),
          },
        )
        .catch(() => undefined)
    : undefined;
  const hostInstruction = hostEnvironment
    ? hostComputerInstruction(computerKind, hostEnvironment)
    : undefined;
  const computerInstruction = [
    COMPUTER_USE_INSTRUCTION,
    hostInstruction
      ? `${baseComputerInstruction} ${hostInstruction}`
      : dockerToolInstruction
        ? `${baseComputerInstruction} ${dockerToolInstruction}`
        : baseComputerInstruction,
    diskNoteInstruction(storedComputer),
  ]
    .filter(Boolean)
    .join(" ");
  const workspaceInstruction =
    computerMode === "team" ? teamWorkspaceInstruction(bot.id) : PRIVATE_WORKSPACE_INSTRUCTION;
  return { hostEnvironment, computerInstruction, workspaceInstruction };
}

export type ComputerInstructions = Awaited<ReturnType<typeof loadComputerInstructions>>;
