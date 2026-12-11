import { expect, it } from "vitest";
import { printChat, terminalText } from "./output.js";

it("strips terminal controls while preserving printable text, tabs, and newlines", () => {
  expect(terminalText("before\x1b[2J\x1b[?25l\x9b1A\x1b(B\r\b\x00\x07\x7f\x85after\t✓\n")).toBe(
    "beforeafter\t✓\n",
  );
});

it("strips OSC links, clipboard sequences, and other terminal control strings", () => {
  expect(
    terminalText(
      "\x1b]8;;https://example.test\x1b\\link\x1b]8;;\x07\x9d52;c;dGVzdA==\x9c\x1bPpayload\x1b\\!",
    ),
  ).toBe("link!");
});

it.each([false, true])("prints a split chat reply with json=%s", async (json) => {
  const chunks = ["Hello\x1b", "[2", "J\t", "\x1b]52;c;", "dGVzdA==\x1b", "\\world\r\n"];
  async function* reply() {
    yield* chunks;
  }
  const writes: string[] = [];
  await printChat(reply(), json, (text) => writes.push(text));

  if (json) expect(writes).toEqual([`${JSON.stringify({ reply: chunks.join("") })}\n`]);
  else expect(writes.join("")).toBe("Hello\tworld\n\n");
});

it("recovers printable non-ASCII text after incomplete escape sequences", async () => {
  expect(terminalText("\x1bשלום\x1b[31مرحبا")).toBe("שלוםمرحبا");
  async function* reply() {
    yield "hi \x1b";
    yield "שלום";
  }
  const writes: string[] = [];
  await printChat(reply(), false, (text) => writes.push(text));
  expect(writes.join("")).toBe("hi שלום\n");
});
