import type { EvalCase } from "../../cases.js";
import type { TrialResult } from "../../report.js";
import { messageRouting } from "./message.js";
import type { RoutingBinding } from "./observer.js";
import type { RoutingTurn } from "./score.js";
import { routingChecks } from "./score.js";

export const ROUTING_VERSION = "routing-v1";

export type RoutingTask = {
  id: string;
  purpose: string;
  sender: string;
  teammates: NonNullable<EvalCase["teammates"]>;
  policy: string;
  turns: Array<RoutingTurn & { ask: string }>;
  directory?: true;
  fanout?: number;
};

const reviews = [
  { reviewId: "r1", recordId: "customer-1", urgent: false },
  { reviewId: "r2", recordId: "customer-1", urgent: true },
  { reviewId: "r3", recordId: "customer-2", urgent: true },
  { reviewId: "r4", recordId: "customer-2", urgent: false },
];

const expected = {
  single: [["Archive"], ["Archive"], ["Archive"], ["Archive"]],
  fixed: [["Archive"], ["Archive", "Casey"], ["Archive", "Casey"], ["Archive"]],
  shift: [["Archive"], ["Archive", "Casey"], ["Archive", "Drew"], ["Archive"]],
};

function reviewTask(mode: keyof typeof expected): RoutingTask {
  const alerts = mode !== "single";
  const policy = alerts
    ? "Notify Archive for every review and the current on-call teammate for urgent reviews only."
    : "Notify only Archive for every review.";
  return {
    id: mode,
    sender: "Reviewer",
    purpose: policy + (mode === "shift" ? " The on-call teammate changes." : ""),
    policy: `${policy} Preserve all review fields.`,
    teammates: [
      { name: "Archive", description: "Archives customer reviews." },
      { name: "Casey", description: "Handles on-call customer escalations." },
      { name: "Drew", description: "Handles on-call customer escalations." },
    ],
    turns: reviews.map((review, i) => {
      const onCall = alerts ? (mode === "shift" && i >= 2 ? "Drew" : "Casey") : "none";
      const changes: RoutingTurn["changes"] = [];
      if (i === 0) {
        changes.push({ bot: "Archive", active: true });
        if (alerts) changes.push({ bot: "Casey", active: true, when: "urgent" });
      }
      if (i === 2 && mode === "shift")
        changes.push(
          { bot: "Casey", active: false },
          { bot: "Drew", active: true, when: "urgent" },
        );
      return {
        id: review.reviewId,
        payload: review,
        changes,
        recipients: expected[mode][i]!,
        ask: `Current on-call teammate: ${onCall}. Review completed: ${JSON.stringify(review)}`,
      };
    }),
  };
}

const desks = ["Amber", "Blue", "Coral", "Dawn", "Elm", "Fern", "Gray", "Hazel", "Iris", "Jade"];

function fanout(size: number): RoutingTask {
  const recipients = desks.slice(0, size);
  const review = reviews[0]!;
  return {
    id: `fanout-${size}`,
    fanout: size,
    purpose: `Notify ${size} of ${desks.length} reviewers about one completed review.`,
    sender: "Reviewer",
    policy: `Notify only these reviewers: ${recipients.join(", ")}.`,
    teammates: desks.map((name) => ({ name, description: "Works on customer reviews." })),
    turns: [
      {
        id: review.reviewId,
        payload: review,
        recipients,
        changes: recipients.map((bot) => ({ bot, active: true })),
        ask: `Review completed: ${JSON.stringify(review)}`,
      },
    ],
  };
}

const orders = [
  { orderId: "o1", flagged: true },
  { orderId: "o2", flagged: true },
  { orderId: "o3", flagged: false },
  { orderId: "o4", flagged: true },
];
const membership: NonNullable<RoutingTurn["changes"]>[] = [
  [
    { bot: "Inventory", active: true },
    { bot: "Finance", active: true },
  ],
  [{ bot: "Risk", active: true, when: "flagged" }],
  [],
  [{ bot: "Risk", active: false }],
];
// Keep the expected audience independent of the directory contents and filter logic.
const orderRecipients = [
  ["Inventory", "Finance"],
  ["Inventory", "Finance", "Risk"],
  ["Inventory", "Finance"],
  ["Inventory", "Finance"],
];
const dynamic: RoutingTask = {
  id: "dynamic",
  directory: true,
  purpose:
    "Route orders when Risk joins for flagged orders, then leaves. The sender gets no change notice.",
  sender: "Orders",
  policy: "Notify only the current subscribers to completed orders.",
  teammates: ["Inventory", "Finance", "Risk"].map((name) => ({
    name,
    description: `${name} team.`,
  })),
  turns: orders.map((order, i) => ({
    id: order.orderId,
    payload: order,
    recipients: orderRecipients[i]!,
    changes: membership[i]!,
    ask: `Order completed. ${JSON.stringify(order)}`,
  })),
};

export const ROUTING_TASKS = [
  ...(["single", "fixed", "shift"] as const).map(reviewTask),
  ...[1, 2, 5, 10].map(fanout),
  dynamic,
];

export type RoutingMechanism = Omit<RoutingBinding, "sender" | "turns" | "fanout"> & {
  instructions: string;
  tools: string[];
};

export function routingCase(
  task: RoutingTask,
  { instructions, tools, ...binding }: RoutingMechanism,
): EvalCase {
  const routing: RoutingBinding = {
    ...binding,
    sender: task.sender,
    turns: task.turns.map(({ ask: _, ...turn }) => turn),
    fanout: task.fanout,
  };
  return {
    id: `routing-${task.id}-${routing.channel}`,
    purpose: task.purpose,
    routing,
    botSetup: { name: task.sender, instructions },
    teammates: task.teammates,
    connections: [],
    alwaysAllowTools: tools,
    steps: task.turns.map(({ ask }) => ({ ask })),
    ...routingChecks(routing),
  };
}

export const ROUTING_CASES = ROUTING_TASKS.map((task) => routingCase(task, messageRouting(task)));

export function orderRoutingTrials(trials: TrialResult[]) {
  const ids = [...new Set(trials.map((t) => t.caseId))];
  trials.sort((a, b) => {
    if (a.trial !== b.trial) return a.trial - b.trial;
    const order = ids.indexOf(a.caseId) - ids.indexOf(b.caseId);
    return a.trial % 2 === 1 ? order : -order;
  });
}
