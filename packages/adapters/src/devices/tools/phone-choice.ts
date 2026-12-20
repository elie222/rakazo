import { createHash } from "node:crypto";
import type { PairedDeviceDirectory } from "@rakazo/contracts";
import { pairedPhoneLabel, visiblePhoneLabel } from "@rakazo/core";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import type { PhoneChoice } from "@rakazo/db";
import type { RunContext } from "../../runs/assembly/run-context.js";
import { PHONE_APP_USAGE_TOOL } from "./phone-app-usage.tool-definition.js";

// Compare within one run without saving device IDs or a directory in either checkpoint.
function fingerprint(runId: string, field: "pairing" | "reference" | "request", value: string) {
  return createHash("sha256")
    .update(JSON.stringify([runId, field, value]))
    .digest("hex");
}

function reference(runId: string, label: string) {
  return fingerprint(runId, "reference", visiblePhoneLabel(label));
}

function labels({
  deviceId,
  name,
  references: { aliases },
}: PairedDeviceDirectory["devices"][number]) {
  return [name, ...aliases, ...aliases.map((alias) => pairedPhoneLabel({ deviceId, name, alias }))];
}

export function rememberPhoneReferences(ctx: RunContext, directory: PairedDeviceDirectory) {
  ctx.state.phoneReferences ??= new Map();
  const seen = ctx.state.phoneReferences;
  for (const device of directory.devices) {
    if (device.kind !== "phone") continue;
    const tag = fingerprint(ctx.runId, "pairing", device.deviceId);
    for (const label of labels(device)) {
      const key = reference(ctx.runId, label);
      seen.set(key, seen.has(key) && seen.get(key) !== tag ? null : tag);
    }
  }
}

// Android compares individual characters ignoring case. Whole-string casing can
// expand one character into several or change how the final letter is folded.
export function appFilter(app: string | undefined) {
  if (app === undefined) return undefined;
  return Array.from(app, (letter) => {
    const upper = letter.toUpperCase();
    return (upper.length === letter.length ? upper : letter).toLowerCase().slice(0, letter.length);
  }).join("");
}

// Use the same argument equivalence as effect replay, without the target it binds.
type PhoneRequest = { name: string; arguments: Record<string, unknown> };
export function phoneRequestKey(runId: string, request: PhoneRequest) {
  const { name, arguments: args } = request;
  const input =
    name === PHONE_APP_USAGE_TOOL && typeof args.app === "string"
      ? { ...args, app: appFilter(args.app) }
      : args;
  return fingerprint(runId, "request", stableJsonValue([name, input]));
}

// Fix the other side of a comparison when the question is asked. An option
// the user did not pick cannot become a second target of that same question.
export function phoneOptions(
  ctx: RunContext,
  options: { label: string }[],
  request?: string,
  compareWith?: string[],
) {
  const lookup = (label: string) =>
    ctx.state.phoneReferences?.get(reference(ctx.runId, label)) ?? null;
  const alternatives = new Set(options.map(({ label }) => lookup(label)));
  const others = new Set<string>();
  for (const label of compareWith ?? []) {
    const tag = lookup(label);
    if (tag && !alternatives.has(tag)) others.add(tag);
  }
  return (label: string) => ({
    pairing: lookup(label),
    ...(request ? { request } : {}),
    ...(others.size ? { compareWith: [...others] } : {}),
  });
}

export function chosenPhones(
  runId: string,
  directory: PairedDeviceDirectory,
  choice: Pick<PhoneChoice, "pairing" | "compareWith">,
) {
  let deviceId: string | null = null;
  const others = new Set(choice.compareWith);
  const compareWith: string[] = [];
  for (const phone of directory.devices) {
    if (phone.kind !== "phone") continue;
    const tag = fingerprint(runId, "pairing", phone.deviceId);
    if (tag === choice.pairing) deviceId = phone.deviceId;
    else if (others.has(tag)) compareWith.push(phone.deviceId);
  }
  return { deviceId, ...(others.size ? { compareWith } : {}) };
}

// An unscoped answer applies only to an as-yet unbound request, regardless
// of whether it came before or after the explicitly scoped questions.
export function phoneChoiceForRequest(choice: PhoneChoice, request: string) {
  if (choice.request === request) return choice;
  return (
    choice.previous?.find((item) => item.request === request) ??
    (choice.request ? choice.previous?.find((item) => !item.request) : choice)
  );
}
