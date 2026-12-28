// One protected ask per process. Only the parent knows the account or how to send the answer.
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { MessageBlock } from "@rakazo/contracts";
import { isSecretAskBlock } from "../src/asks/ask-kind.js";
import {
  secretAnswer,
  secretDestination,
  secretFields,
  secretSubmitLabel,
} from "../src/asks/protected-input.js";

import { privatePipe } from "../src/node/node-process.js";

const limit = 64 * 1024;
const failed = { type: "failed" };
let child: ChildProcess | undefined;
let done = false;

function finish(result?: unknown) {
  if (done) return;
  done = true;
  child?.kill();
  process.stdin.destroy();
  if (!result) process.exit(0);
  const line = `${JSON.stringify(result)}\n`;
  process.stdout.end(Buffer.byteLength(line) <= limit ? line : '{"type":"failed"}\n');
}

function fail() {
  finish(failed);
}

function cancel() {
  finish();
}

// Both pipes carry exactly one bounded UTF-8 line. The parent keeps its writer open to cancel.
function readLine(stream: NodeJS.ReadableStream, receive: (value: unknown) => void) {
  const buffer = Buffer.alloc(limit);
  let size = 0;
  let complete = false;
  stream.on("error", fail);
  stream.on("data", (chunk: Buffer) => {
    if (done) return;
    if (complete || size + chunk.length > limit) return fail();
    size += chunk.copy(buffer, size);
    const end = chunk.indexOf(10);
    if (end < 0) return;
    if (end !== chunk.length - 1) return fail();
    complete = true;
    try {
      const line = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
      receive(JSON.parse(line));
    } catch {
      fail();
    } finally {
      buffer.fill(0);
    }
  });
}

type Ask = Extract<MessageBlock, { kind: "ask" }>;

// The bot can write the chat text and detail. Only the structured request identifies the destination.
function heading(block: Ask) {
  if (block.oneTimeCode) return "One-time code";
  switch (block.credential?.auth.type) {
    case "login":
      return "Login";
    case "card":
      return "Payment card";
    case "contact":
      return "Contact details";
    default:
      return secretFields(block)[0]?.label;
  }
}

function canonicalOrigin(value: string) {
  const origin = new URL(value).origin;
  return (
    (origin.startsWith("https://") || origin.startsWith("http://")) &&
    (value === origin || value === `${origin}/`)
  );
}

function ask(request: unknown) {
  if (
    !request ||
    typeof request !== "object" ||
    !("block" in request) ||
    Object.keys(request).length !== 1
  )
    return fail();
  const block = MessageBlock.parse(request.block);
  if (
    block.kind !== "ask" ||
    !isSecretAskBlock(block) ||
    block.status === "answered" ||
    block.answer !== undefined ||
    block.dismissed ||
    block.expired ||
    !block.text.trim() ||
    (block.oneTimeCode && block.credential) ||
    (block.credential?.origin && !canonicalOrigin(block.credential.origin)) ||
    (block.replaces &&
      (block.credential?.auth.type !== "login" || !canonicalOrigin(block.replaces.origin))) ||
    block.loginFields?.some((label) => /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(label))
  )
    return fail();
  const fields = secretFields(block);
  const line = `${JSON.stringify({
    title: heading(block),
    destination: secretDestination({ ...block, detail: undefined }, true),
    submit: secretSubmitLabel(block),
    fields,
  })}\n`;
  if (fields.length > 9 || Buffer.byteLength(line) > limit) return fail();

  const helper = spawn(join(__dirname, "..", "MacOS", "rakazo-protected-input"), [], {
    env: {},
    stdio: ["pipe", "pipe", "ignore"],
  });
  child = helper;
  helper.on("error", fail);
  helper.stdin.on("error", fail);
  let result: unknown;
  readLine(helper.stdout, (reply) => {
    if (!reply || typeof reply !== "object" || !("type" in reply)) return fail();
    if (reply.type === "cancel") {
      result = { type: "cancel" };
    } else if (reply.type === "dismiss") {
      result = { type: "answer", payload: secretAnswer(block, true, []) };
    } else {
      if (reply.type !== "submit" || !("values" in reply) || !Array.isArray(reply.values))
        return fail();
      const values = reply.values;
      if (
        values.length !== fields.length ||
        values.some(
          (value, index) =>
            typeof value !== "string" ||
            (fields[index]?.kind === "toggle" && value !== "true" && value !== "false"),
        )
      )
        return fail();
      result = { type: "answer", payload: secretAnswer(block, false, values) };
    }
  });
  helper.once("close", (code) => finish(code === 0 && result ? result : failed));
  helper.stdin.write(line);
}

if (process.argv.length !== 2 || !privatePipe(0, process.stdin) || !privatePipe(1, process.stdout))
  process.exit(1);
process.once("SIGTERM", cancel);
process.once("SIGINT", cancel);
process.stdout.on("error", () => process.exit(1));
process.stdin.once("end", cancel);
readLine(process.stdin, ask);
