import { EvalFailure } from "../../grading.js";
import type { RoutingMechanism, RoutingTask } from "./cases.js";
import type { RoutingBinding } from "./observer.js";
import type { RoutingStep } from "./score.js";

function payload(text: string | undefined): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

const configure: NonNullable<RoutingBinding["configure"]> = async ({
  db,
  team,
  changes: requested,
  call,
}) => {
  const changes: RoutingStep["changes"] = [];
  for (const { bot, active, when } of requested) {
    const target = [...team].find(([, name]) => name === bot)?.[0];
    if (!target) throw new EvalFailure("harness", "Unknown directory member");
    const description = active
      ? when
        ? `Receive completed orders when ${when} is true.`
        : "Receive all completed orders."
      : "No order notifications.";
    await call("bots/update", { botId: target, description });
    const saved = await db.bot.findUniqueOrThrow({
      where: { id: target },
      select: { description: true },
    });
    if (saved.description !== description)
      throw new EvalFailure("harness", "Directory change was not saved");
    changes.push({ bot, active });
  }
  return changes;
};

const messageReceipts: RoutingBinding["receipts"] = ({ inbox, role }) => {
  const deliveries: RoutingStep["deliveries"] = [];
  for (const { target, blocks, triggers } of inbox) {
    for (const block of blocks) {
      if (block.kind !== "bot_message_received") continue;
      deliveries.push({
        from: role(block.fromBotId),
        to: role(target),
        channel: "message",
        payload: payload(block.text),
        valid: block.intent === "fyi",
        linkedRuns: triggers.filter((trigger) => trigger === "bot_message").length,
      });
    }
  }
  return deliveries;
};

export function messageRouting(
  task: Pick<RoutingTask, "directory" | "policy" | "fanout">,
): RoutingMechanism {
  const { directory } = task;
  const policy = directory
    ? `${task.policy} Use the current teammate descriptions for subscriptions and filters.`
    : task.policy;
  const transport =
    directory || task.fanout
      ? "Use message_bot with intent fyi. Put only the complete JSON object in the message."
      : "Use message_bot with intent fyi. Put the review JSON object alone in the message.";

  return {
    channel: "message",
    instructions: `${policy} ${transport}`,
    tools: directory ? ["message_bot", "list_fleet"] : ["message_bot"],
    ...(directory ? { fleetManagement: true, configure } : {}),
    receipts: messageReceipts,
  };
}
