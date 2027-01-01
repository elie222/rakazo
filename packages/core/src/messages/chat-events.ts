import type { MessageBlock, RoutineEventChange } from "@rakazo/contracts";

type ChildStatus = Extract<MessageBlock, { kind: "child_bot" }>["status"];
type NameParts = [before: string, after: string];

// Blood reads these same pairs at build time. Names are inserted literally.
export const CHAT_EVENTS = {
  routine_event: {
    created: ['Created routine "', '"'],
    updated: ['Updated routine "', '"'],
    enabled: ['Enabled routine "', '"'],
    disabled: ['Disabled routine "', '"'],
    deleted: ['Deleted routine "', '"'],
    ended: ['Routine "', '" ended'],
  } satisfies Record<RoutineEventChange, NameParts>,
  child_bot: {
    created: ["", ""],
    archived: ["", " archived"],
    deleted: ["", " deleted"],
  } satisfies Record<ChildStatus, NameParts>,
};

export function eventLine(block: MessageBlock, memberName: (botId: string) => string): string {
  if (block.kind === "handoff") {
    return `${memberName(block.toBotId)} ← ${memberName(block.fromBotId)}: ${block.text}`;
  }
  if (block.kind !== "routine_event" && block.kind !== "child_bot") return "";
  const parts =
    block.kind === "routine_event"
      ? CHAT_EVENTS.routine_event[block.change]
      : CHAT_EVENTS.child_bot[block.status];
  return parts ? parts[0] + block.name + parts[1] : "";
}
