import type { MeetingAction } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { readSpacePolicy } from "@rakazo/db";

const WORKSPACE_CALENDAR = "workspace_calendar";

/** The tools each meeting action offers. Nothing else reaches a run started by meeting speech. */
const MEETING_ACTION_TOOLS: Record<MeetingAction, readonly string[]> = {
  read_calendar: [WORKSPACE_CALENDAR],
  create_calendar_event: [WORKSPACE_CALENDAR],
  web_search: ["web_search", "web_fetch"],
  recall_memory: ["recall_memory", "read_memory_archive"],
  send_email: ["send_email"],
};

/** How the spoken-reply model is told what the bot may do for the meeting. */
export const MEETING_ACTION_DESCRIPTIONS: Record<MeetingAction, string> = {
  read_calendar: "read the user's calendar",
  create_calendar_event: "add an event to the user's calendar",
  web_search: "search the web",
  recall_memory: "recall what the bot remembers",
  send_email: "send an email, after the user approves it in the chat",
};

export function meetingActionTools(actions: readonly MeetingAction[]): Set<string> {
  return new Set(actions.flatMap((action) => MEETING_ACTION_TOOLS[action]));
}

/**
 * Why a run started by meeting speech may not make this call, or undefined when it may.
 * The calendar tool reads and writes, so each of its actions needs its own permission.
 */
export function meetingCallRefusal(
  actions: readonly MeetingAction[],
  name: string,
  args: Record<string, unknown>,
): string | undefined {
  if (!meetingActionTools(actions).has(name)) {
    return `${name} is not allowed for meeting requests in this Space.`;
  }
  if (name !== WORKSPACE_CALENDAR) return undefined;
  const action = typeof args.action === "string" ? args.action : "range";
  const needed: MeetingAction | undefined =
    action === "range"
      ? "read_calendar"
      : action === "create"
        ? "create_calendar_event"
        : undefined;
  if (needed && actions.includes(needed)) return undefined;
  return `Calendar ${action} is not allowed for meeting requests in this Space.`;
}

/**
 * A run started by meeting speech keeps only the built-ins of the actions the Space's owner
 * allows for meetings now, and no connector. Any other run keeps its tools.
 */
export async function meetingRunTools<
  Tool extends { name: string },
  Selected extends {
    tools: Tool[];
    strategicBuiltins: Tool[];
    connectorTools: Map<string, Tool>;
    taskCatalogInstruction?: string;
  },
>(
  prisma: PrismaClient,
  run: { meetingSessionId: string | null; spaceId: string },
  selected: Selected,
): Promise<Selected & { meetingActions?: MeetingAction[] }> {
  if (!run.meetingSessionId) return selected;
  const { meetingActions } = await readSpacePolicy(prisma, run.spaceId);
  const allowed = meetingActionTools(meetingActions);
  const tools = selected.strategicBuiltins.filter((tool) => allowed.has(tool.name));
  return {
    ...selected,
    tools,
    strategicBuiltins: tools,
    connectorTools: new Map(),
    taskCatalogInstruction: undefined,
    meetingActions,
  };
}
