import type {
  JobPublisher,
  JobQueueOrder,
  MessagingInboundMessage,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import type { MessagingDelivery } from "@rakazo/adapters";
import { abortableDelay } from "@rakazo/core";
import type {
  MessagingIdentityRequest,
  PrismaClient,
  ProvisionedMessagingIdentity,
  ThreadEvents,
} from "@rakazo/db";
import type { InboundAttachmentStore } from "./inbound-attachments.js";
import type { DirectIntake } from "./intake/direct-intake.js";
import {
  beginShutdown,
  droppedWhileDeleting,
  handleDirectEvent,
  handOffToJob,
} from "./intake/direct-intake.js";
import { createSenderQueue } from "./intake/sender-queue.js";
import { handleChannelEvent } from "./messaging-channel-events.js";
import type { MessagingReceipts } from "./messaging-receipts.js";

export interface MessagingInboundDeps {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "sendUserMessage" | "notify" | "publishSpaceChange">;
  /**
   * The job queue, also asked whether a sender's backup jobs are still settling earlier messages,
   * and told when one settles so the jobs waiting for it are due.
   */
  jobs: Pick<JobPublisher, "enqueue" | "enqueueIn" | "cancelIn"> & JobQueueOrder;
  /** Records the replies this line sends, and sends them straight away. */
  delivery: Pick<MessagingDelivery, "recordIn" | "send"> &
    Partial<Pick<MessagingDelivery, "allowsUnsolicitedDirect">>;
  sandbox: SandboxProvider;
  provision: (request: MessagingIdentityRequest) => Promise<ProvisionedMessagingIdentity>;
  /**
   * Poke-style open line: unknown senders auto-provision their own account.
   * Off by default — strangers' runs would bill the deployment model key.
   */
  openSignup: boolean;
  acknowledge?: MessagingReceipts["acknowledge"];
  storeAttachment?: InboundAttachmentStore;
  /**
   * Transcribes inbound audio with the bot owner's voice provider. On null or
   * a throw only the file reference is delivered. `signal` aborts when the
   * budget runs out.
   */
  transcribe?: (input: {
    spaceId: string;
    userId: string;
    audio: Uint8Array;
    mimeType: string;
    signal: AbortSignal;
  }) => Promise<string | null>;
}

/** A stored inbound attachment, with spoken words when audio was transcribed. */
export type StoredAttachment = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  transcript?: string;
};

export type IdentityRow = {
  id: string;
  provider: string;
  address: string;
  userId: string;
  spaceId: string;
  botId: string;
};

/**
 * Inbound routing. 1:1 messages are messages to the sender's own bot (with
 * provisioning on first contact and the YES/NO/LEAVE/STOP owner commands).
 * Group messages drive channel discovery — upsert channel + members, DM
 * invites to linked owners, one intro when strangers are present — and
 * fan out to every approved member bot's own thread.
 */
export function createMessagingInboundHandler(deps: MessagingInboundDeps) {
  const intake: DirectIntake = {
    senders: createSenderQueue(),
    settling: new Map(),
    handedOff: new Map(),
    pending: new Map(),
    closing: false,
  };
  const handle = async (event: MessagingInboundMessage): Promise<void> => {
    // Groups here answer every message whether or not it mentions the bot, so the edit adds nothing.
    if (event.edited) return;
    if (!event.isDirect) {
      await handleChannelEvent(deps, event);
      return;
    }
    await handleDirectEvent(deps, intake, event).catch(droppedWhileDeleting);
  };
  return Object.assign(handle, {
    /**
     * The start of a shutdown, before anything waits: nothing more is posted here, and every
     * message still settling has its backup job made due just past a short grace, so the job
     * settles it soon even if the process is killed before `handOffPending`. Downloads get that
     * grace, counted from now; a message that comes in after is its job's from the start.
     */
    prepareHandOff: async (): Promise<void> => {
      await beginShutdown(deps, intake).recorded;
    },
    /**
     * The end of a shutdown: once the downloads still running have finished or the grace is
     * over, every message still settling has its job due now, and the job finds the files stored
     * meanwhile.
     */
    handOffPending: async (): Promise<void> => {
      const shutdown = beginShutdown(deps, intake);
      await shutdown.recorded;
      const graceOver = new AbortController();
      await Promise.race([
        // A message being handed to the bot here finishes that within the grace too.
        Promise.allSettled(
          shutdown.arrivals.map((arrival) =>
            arrival.delivering ? arrival.settled : arrival.media,
          ),
        ),
        abortableDelay(Math.max(0, shutdown.graceEnds - Date.now()), graceOver.signal),
      ]);
      graceOver.abort();
      intake.handingOff = undefined;
      // One at a time, so a kill partway leaves no later message due before an earlier one.
      for (const arrival of shutdown.arrivals) {
        // One being handed to the bot here ends its own job, or hands it off if that fails.
        if (!arrival.delivering) await handOffToJob(deps, intake, arrival);
      }
    },
  });
}
