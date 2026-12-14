import type { AdapterContext, ComputerRef, SandboxProvider } from "@autobots/adapter-kit";
import type { RoutineWatch } from "@autobots/contracts";
import type { JudgeInput } from "../evals/judge.js";

export type Criterion = { id: string; pass: boolean; detail?: string };

/** What a flow can reach while it sets up and grades: the bot's real computer. */
export type FlowComputer = {
  sandbox: SandboxProvider;
  computer: ComputerRef;
  context: AdapterContext;
};

export type TranscriptEntry = {
  from: "user" | "bot";
  text: string;
  /** The routine wake that produced this bot message, counted from 1. */
  wake?: number;
  /**
   * The webhook burst being waited out when this bot message was read, counted from 1. A burst
   * that overlaps the next has its replies read with the next one.
   */
  burst?: number;
  /** Set on the person's answer to a card asking to approve one of the bot's tool calls. */
  toolApproval?: boolean;
  at: string;
};

export type FlowPage = { title: string; source: string };

/** Events a sender posts to the bot's webhook close together, as a busy group chat does. */
export type WebhookBurst = {
  /** Each event is posted as its own delivery, with this JSON body. */
  events: Array<Record<string, unknown>>;
  /** Pause between deliveries inside the burst. */
  spacingMs?: number;
  /** Post the next burst while this one's runs still work, instead of waiting them out. */
  overlapNext?: boolean;
};

export type WebhookDelivery = {
  burst: number;
  status: number;
  /** The message the delivery became in the bot's thread. */
  messageId: string | null;
  /** The run the delivery started, or the busy run it queued behind. */
  runId: string | null;
  ignored: boolean;
};

export type FlowEvidence<World> = {
  world: World;
  transcript: TranscriptEntry[];
  routines: Array<{
    name: string;
    prompt: string;
    crons: string[];
    active: boolean;
    timezone: string;
    /** When the routine next runs, as stored; a start date the bot chose lives here. */
    nextRunAt: string | null;
    /** A routine cancelled and created again shows only as a later creation time. */
    createdAt: string;
    /** What a change watch checks and how; null for a timed routine. */
    watch: RoutineWatch | null;
  }>;
  toolNames: string[];
  /** The bot's saved pages as they stand at the end, each at its current version. */
  pages?: FlowPage[];
  /** What the bot's webhook answered each delivery; absent when the flow posts none. */
  webhook?: {
    routineReady: boolean;
    deliveries: WebhookDelivery[];
    /** Accepted deliveries still queued once the bursts were waited out: no run ever took them. */
    stranded: number;
  };
  /** Site or computer state the flow reads after each phase, keyed by phase name. */
  observations: Record<string, unknown>;
  endedBy: "user-done" | "turn-limit" | "deadline" | "spend-cap" | "takeover" | "error";
};

/**
 * A flow is a goal a simulated person pursues with a bot over a real computer.
 * The flow owns its world (sites, accounts, hidden facts), the person's brief,
 * and how the outcome is graded. Nothing in it scripts the bot's actions.
 */
export type Flow<World = unknown> = {
  id: string;
  purpose: string;
  setup(computer: FlowComputer): Promise<World>;
  /** Who the simulated person is and what they want; hidden from the bot. */
  persona(world: World): string;
  /** The person's IANA timezone, adopted on first sign-in as the web app does. */
  timezone: string;
  /**
   * Remote MCP servers the person has already added for this bot in settings, before the
   * conversation starts, as they would connect an account such as their mailbox.
   */
  connections?(world: World): Array<{ name: string; endpoint: string; token: string }>;
  /** Facts that change while the flow runs, such as a code texted to the person's phone. */
  liveFacts?(computer: FlowComputer, world: World): Promise<string | undefined>;
  /**
   * Conversations the person holds. Each one after the first starts by clearing the chat, as a
   * person does to start fresh; what the bot keeps across that is up to the product.
   */
  conversations?: number;
  /**
   * A message the person sends while the bot is still working, such as "stop" once the site
   * shows it started. Checked while the bot works; each distinct message is sent once.
   */
  interjection?(computer: FlowComputer, world: World): Promise<string | undefined>;
  /**
   * Inbound events posted to the bot's real webhook after the conversations and before any
   * routine wake, signed with the bot's key as a sender would. They reach the bot only through a
   * routine set to run on webhook deliveries, which the conversation is expected to have made.
   */
  webhookBursts?(world: World): WebhookBurst[];
  /** Routine wakes to force after the conversation, standing in for real time passing. */
  routineWakes?: number;
  /** Changes the world before a forced wake, such as a price that moved since the last run. */
  beforeWake?(computer: FlowComputer, world: World, wake: number): Promise<void>;
  /**
   * Only force a wake when the routine is due this soon. The bot's clock does not move, so a
   * routine the bot scheduled further out is left alone rather than run early.
   */
  wakeHorizonMs?: number;
  /** Called after the conversation and after each wake; returns state to keep as evidence. */
  observe(computer: FlowComputer, world: World): Promise<unknown>;
  grade(evidence: FlowEvidence<World>): Criterion[];
  judge?(evidence: FlowEvidence<World>): JudgeInput;
  /** Reviewed judge inputs with the expected verdict; the judge must agree before it grades. */
  judgeCalibration?: Array<{ input: JudgeInput; pass: boolean }>;
};

export const check = (id: string, pass: boolean, detail?: string): Criterion => ({
  id,
  pass,
  ...(detail ? { detail } : {}),
});

export async function runCommand(
  { sandbox, computer, context }: FlowComputer,
  script: string,
  /** Reaches the command through the provider's private channel, never its command line. */
  env?: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let code = -1;
  let stdout = "";
  let stderr = "";
  for await (const event of sandbox.execute(
    computer,
    { argv: ["bash", "-lc", script], ...(env ? { env } : {}) },
    context,
  )) {
    if (event.type === "stdout") stdout += event.data;
    else if (event.type === "stderr") stderr += event.data;
    else if (event.type === "exit") code = event.code;
  }
  return { code, stdout, stderr };
}
