import { z } from "zod";
import { USER_COMPUTER_ACT_TOOL } from "../computers/host/user-computer-tools.js";

// What a run would round, clamp or fill in is shown as written instead.
const coordinate = z.number().int();
const at = { x: coordinate, y: coordinate };
const maybeAt = { x: coordinate.optional(), y: coordinate.optional() };
const element = z.number().optional();
const button = z.enum(["left", "right"]).optional();
const double = z.boolean().optional();
// No space or quote, so a key name cannot write a line of its own.
const key = z.string().regex(/^[^\s"]+$/);
const keyPress = { kind: z.literal("key"), key, modifiers: z.array(key).optional() };
const scroll = {
  kind: z.literal("scroll"),
  direction: z.enum(["up", "down", "left", "right"]),
  amount: z.number().int().min(1).max(20).optional(),
  ...maybeAt,
};
const wait = z.strictObject({
  kind: z.literal("wait"),
  ms: z.number().int().min(0).max(5_000).optional(),
});
type Target = { x?: number; y?: number; element?: number };
const paired = ({ x, y }: Target) => (x === undefined) === (y === undefined);
// The user's computer ignores a point beside an element.
const oneTarget = (target: Target) =>
  paired(target) && (target.element === undefined || target.x === undefined);

const botAction = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("click"), ...at, button, double }),
  z.strictObject({ kind: z.literal("move"), ...at }),
  z.strictObject({ kind: z.literal(["down", "up"]), ...at, button }),
  z.strictObject({ kind: z.literal("type"), text: z.string() }),
  z.strictObject(keyPress),
  z.strictObject(scroll).refine(paired),
  z.strictObject({
    kind: z.literal("focus"),
    application: z.string().regex(/\S/),
    uri: z.string().optional(),
  }),
  wait,
]);

const userAction = z.discriminatedUnion("kind", [
  z
    .strictObject({ kind: z.literal("click"), element, ...maybeAt, button, double })
    // A Mac double-clicks without the button.
    .refine((click) => oneTarget(click) && !(click.double && click.button === "right")),
  z.strictObject({ kind: z.literal("type"), text: z.string(), element }),
  z.strictObject({ kind: z.literal("set"), element: z.number(), value: z.string() }),
  z.strictObject({ ...keyPress, element }),
  z.strictObject({ ...scroll, element }).refine(oneTarget),
  z.strictObject({ kind: z.literal("menu"), path: z.array(z.string()).min(1) }),
  wait,
]);

function stepWords(action: z.infer<typeof botAction> | z.infer<typeof userAction>): string {
  const target = action as Target;
  const point = target.x === undefined ? "" : ` at ${target.x}, ${target.y}`;
  const numbered = target.element === undefined ? "" : ` element ${target.element}`;
  switch (action.kind) {
    case "click": {
      const right = action.button === "right";
      const click = action.double
        ? right
          ? "Double right-click"
          : "Double-click"
        : right
          ? "Right-click"
          : "Click";
      return `${click}${numbered}${point}`;
    }
    case "move":
      return `Move to ${action.x}, ${action.y}`;
    case "down":
    case "up":
      return `${action.button === "right" ? "Right mouse" : "Mouse"} ${action.kind}${point}`;
    case "type":
      return `Type ${JSON.stringify(action.text)}${numbered && ` into${numbered}`}`;
    case "set":
      return `Set${numbered} to ${JSON.stringify(action.value)}`;
    case "key": {
      const keys = [...(action.modifiers ?? []), action.key].join("+");
      return `Press ${keys}${numbered && ` on${numbered}`}`;
    }
    case "scroll": {
      const amount = action.amount === undefined ? "" : ` ${action.amount}`;
      return `Scroll ${action.direction}${amount}${numbered && ` on${numbered}`}${point}`;
    }
    case "menu":
      return `Choose menu ${action.path.map((label) => JSON.stringify(label)).join(" > ")}`;
    case "wait":
      return action.ms === undefined ? "Wait" : `Wait ${action.ms} ms`;
    case "focus": {
      const uri = action.uri === undefined ? "" : ` with ${JSON.stringify(action.uri)}`;
      return `Open or focus ${JSON.stringify(action.application)}${uri}`;
    }
  }
}

/**
 * A desktop call's actions as numbered steps for its approval card; undefined for another tool or
 * without a list to number. Takes the redacted actions. One that is not fully understood shows as
 * written, so nothing that runs is left out or reworded.
 */
export function computerActionSteps(toolName: string, actions: unknown): string | undefined {
  const schema =
    toolName === "computer_act"
      ? botAction
      : toolName === USER_COMPUTER_ACT_TOOL
        ? userAction
        : undefined;
  if (!schema || !Array.isArray(actions) || actions.length === 0) return undefined;
  return actions
    .map((item, index) => {
      const action = schema.safeParse(item).data;
      return `${index + 1}. ${action ? stepWords(action) : JSON.stringify(item)}`;
    })
    .join("\n");
}
