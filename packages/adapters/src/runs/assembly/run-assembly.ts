import { withReadCache } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { resolveRunMediaSources } from "../../media/media-sources.js";
import { hostedMediaWithinAllowance } from "../../media/media-usage.js";
import { isMeetingChat, recentChatMeetings } from "../../meetings/meeting-chat.js";
import { recentMeetingContext } from "../../meetings/meeting-chat.prompt.js";
import { READ_MEETING_TRANSCRIPT } from "../../meetings/meeting-chat.tool-definition.js";
import type { RunExecutorServices, RunHold } from "../lifecycle/run-attempt.js";
import { mayOpenModelStream, requeueComputerRun } from "../lifecycle/run-lifecycle.js";
import { takeoverCheckpointOf } from "../turn/takeover-resume.js";
import type { AssemblyTiming } from "./assembly-timing.js";
import { assemblyTiming } from "./assembly-timing.js";
import {
  prepareRunComputer,
  resolveRunCapabilities,
  selectRunTools,
  startTurnModel,
} from "./run-assembly-capabilities.js";
import { buildTurnPrompt, createRunContext, loadPromptHistory } from "./run-assembly-context.js";
import { loadTurnContext, readThreadHistory } from "./run-assembly-history.js";
import type { ConnectedRun } from "./run-assembly-records.js";
import {
  connectRun,
  loadRunRecords,
  loadSavedTurn,
  preloadRunMetadata,
} from "./run-assembly-records.js";
import { loadComputerInstructions } from "./run-computer-instructions.js";
import { loadDeviceAccess } from "./run-device-access.js";
import { loadModelFallbacks } from "./run-model-fallbacks.js";

/** Undefined when setup ended the run or handed it back, so there is no turn to run. */
export async function assembleRunTurn(services: RunExecutorServices, hold: RunHold) {
  const startedAt = Date.now();
  const timing = assemblyTiming();
  let outcome = "failed";
  try {
    const result = await withReadCache(() => assemble(services, hold, timing));
    outcome = result ? "ready" : "stopped";
    return result;
  } finally {
    getLogger().info("run.assembly_timing", {
      "run.id": hold.runId,
      "run.attempt_id": hold.attempt.id,
      "run.assembly_outcome": outcome,
      "run.assembly_start_unix_ms": startedAt,
      ...timing.finish(),
    });
  }
}

async function assemble(services: RunExecutorServices, hold: RunHold, timing: AssemblyTiming) {
  const saved = await loadSavedTurn(services, hold);
  timing.stage("records");
  const records = await loadRunRecords(services, hold, { saved, timing });
  // These reads depend only on the authorized records. Start them alongside
  // connector setup. Observe early failures even if setup stops before the join.
  const meetingChat = isMeetingChat(hold.run, records.thread, records.sourceMessage);
  const preloadedMetadata = preloadRunMetadata(hold, records);
  void bestEffort("preload run metadata", preloadedMetadata);
  const auxiliary = Promise.all([
    meetingChat
      ? timing.measure("meetings", () =>
          bestEffort(
            "load recent meetings for direct chat",
            recentChatMeetings(hold.deps.prisma, hold.run),
          ).then((rows) => rows ?? []),
        )
      : Promise.resolve([]),
    hold.deps.artifacts
      ? timing.measure("media", () =>
          hostedMediaWithinAllowance(hold.deps.prisma, services.mediaGeneration).then(
            (mediaGeneration) =>
              resolveRunMediaSources({ ...hold.deps, mediaGeneration }, hold.run),
          ),
        )
      : Promise.resolve({}),
  ]);
  void bestEffort("prepare meeting and media context", auxiliary);
  timing.stage("connect_history");
  const history = timing.measure("history", () => readThreadHistory(hold, { records }));
  void bestEffort("prepare thread history", history);
  const connected = await timing.measure("connect", () =>
    connectRun(services, hold, { records, timing }),
  );
  const deviceAccess = loadDeviceAccess(hold, records, connected);
  void bestEffort("prepare device access", deviceAccess);
  // Model setup only needs records and run.started; start it before awaiting history so
  // model checks overlap with history loading and decryption.
  const modelPromise = timing.measure("model_start", () =>
    startTurnModel(hold, { saved, records }),
  );
  void bestEffort(
    "start turn model",
    modelPromise.then((started) => started?.recordModelWrite),
  );
  const thread = await history;
  timing.stage("turn_context");
  const turnContext = await loadTurnContext(hold, { records, connected, thread, timing });
  timing.stage("model");
  const model = await modelPromise;
  if (!model) return;
  timing.stage("computer");
  const computer = await prepareRunComputer(hold, { records, connected, turnContext, model });
  // Recent turn images and checkpoint answers depend only on history, model, and computer vision;
  // start loading them now so object-storage reads overlap with capability and tool setup.
  const promptHistory = loadPromptHistory(hold, {
    timing,
    saved,
    records,
    connected,
    thread,
    turnContext,
    model,
    computer,
  });
  void bestEffort("load prompt history", promptHistory);
  timing.stage("capabilities_media");
  const preloaded = await preloadedMetadata;
  const [capabilities, [meetings, media]] = await Promise.all([
    timing.measure("capability_resolution", () =>
      resolveRunCapabilities(services, hold, {
        saved,
        records,
        deviceAccess,
        thread,
        model,
        computer,
        preloaded,
      }),
    ),
    auxiliary,
  ]);
  timing.stage("tools");
  const fallbacksPromise = timing.measure("fallbacks", () =>
    loadModelFallbacks(hold, { records, model, capabilities }),
  );
  void bestEffort("load model fallbacks", fallbacksPromise);
  const tools = await selectRunTools(services, hold, {
    media,
    saved,
    records,
    connected,
    turnContext,
    capabilities,
    meetingTranscriptsAvailable: meetings.some(({ status }) => status === "ready"),
    preloaded,
  });
  timing.stage("computer_instructions");
  const computerInstructions = await loadComputerInstructions(hold, {
    records,
    connected,
    computer,
    capabilities,
    tools,
  });
  timing.stage("context");
  const ctx = await createRunContext(services, hold, {
    saved,
    records,
    connected,
    thread,
    turnContext,
    model,
    computer,
    capabilities,
    tools,
    computerInstructions,
    meetingChat,
    media,
  });
  timing.stage("prompt_fallbacks");
  const [prompt, fallbacks] = await Promise.all([
    timing.measure("prompt_build", () =>
      buildTurnPrompt(hold, {
        timing,
        saved,
        records,
        connected,
        thread,
        turnContext,
        model,
        computer,
        capabilities,
        tools,
        ctx,
        preloaded,
        promptHistory,
        meetingContext: recentMeetingContext(
          meetings,
          tools.tools.some(({ name }) => name === READ_MEETING_TRANSCRIPT),
        ),
      }),
    ),
    fallbacksPromise,
    model.recordModelWrite,
  ]);
  timing.stage("lease_check");
  if (!(await turnMayStillStart(hold, { connected }))) return;
  return {
    saved,
    records,
    connected,
    thread,
    turnContext,
    model,
    computer,
    capabilities,
    tools,
    computerInstructions,
    ctx,
    prompt,
    fallbacks,
  };
}

export type AssembledTurn = NonNullable<Awaited<ReturnType<typeof assembleRunTurn>>>;

/** False when the run was released from a takeover, stopped or reclaimed while it was set up. */
async function turnMayStillStart(
  hold: RunHold,
  parts: { connected: ConnectedRun },
): Promise<boolean> {
  const { deps, runId, workerId, fence, lease } = hold;
  const { heldForTakeover } = hold.takeover;
  const { runAbortController } = parts.connected;
  if (heldForTakeover) {
    const releasedCheckpoint = takeoverCheckpointOf(
      (
        await deps.prisma.run.findUnique({
          where: { id: runId },
          select: { checkpoint: true },
        })
      )?.checkpoint,
    );
    if (releasedCheckpoint) {
      await requeueComputerRun(deps, runId, workerId, fence, releasedCheckpoint, false);
      return false;
    }
  }

  // Stop during setup must not still open the model. A reclaimed lease can
  // leave status "running" under a new owner, and the stream loop only
  // notices cancellation after the provider request has started.
  const beforeModel = await deps.prisma.run.findUnique({
    where: { id: runId },
    select: { status: true, leaseOwner: true, leaseFence: true },
  });
  if (
    !mayOpenModelStream(
      beforeModel,
      workerId,
      fence,
      !lease.valid || Boolean(runAbortController?.signal.aborted),
    )
  ) {
    return false;
  }
  return true;
}
