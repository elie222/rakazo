import { expect, it } from "vitest";
import { nativeLiveMemory } from "./native-live-memory.js";

const visible = "Atlas Paper uses the west dock.";
const hidden = "Atlas Orchard ships via River Freight.";
const documents = [
  { scope: "bot" as const, path: "MEMORY.md", revision: 1, content: [visible, hidden].join("\n") },
];
const result = { id: "a", name: "read_order", failed: false, text: () => "Atlas Orchard" };

it("adds an omitted note once, after the tool disambiguates the customer", () => {
  const secrets: string[] = [];
  const live = nativeLiveMemory(documents, visible, secrets, new AbortController().signal)!;
  for (const text of ["Atlas", "Atlas Paper", "Atlas Paper Orchard"]) {
    live.afterTools([{ ...result, text: () => text }]);
    expect(live.take()).toBeUndefined();
  }
  live.afterTools([result]);
  secrets.push("River Freight");
  const note = live.take();
  expect(note).toContain("Atlas Orchard");
  expect(note).not.toContain("River Freight");
  expect(note).not.toContain(visible);
  live.afterTools([result]);
  expect(live.take()).toBeUndefined();
});

it("ignores sensitive and failed outputs and retires the snapshot on memory edits", () => {
  const live = nativeLiveMemory(documents, visible, [], new AbortController().signal)!;
  const text = () => {
    throw new Error("must not read this result");
  };
  live.afterTools([
    { ...result, failed: true, text },
    { ...result, name: "list_secrets", text },
  ]);
  expect(live.take()).toBeUndefined();
  live.afterTools([result, { ...result, name: "remember", text }]);
  live.afterTools([result]);
  expect(live.take()).toBeUndefined();
});

it("cannot deliver an old note after cancellation or a closed turn", () => {
  const abort = new AbortController();
  const cancelled = nativeLiveMemory(documents, visible, [], abort.signal)!;
  const closed = nativeLiveMemory(documents, visible, [], abort.signal)!;
  cancelled.afterTools([result]);
  closed.afterTools([result]);
  closed.close();
  expect(closed.take()).toBeUndefined();
  abort.abort();
  expect(cancelled.take()).toBeUndefined();
});

it("rejects a weak match or a narrow lead over another customer", () => {
  const customers = ["Oak Media", "River Media", "River Press", "Oak Press", "Atlas Orchard"];
  const content = customers.map((name) => `${name} ships freight`).join("\n");
  const live = nativeLiveMemory(
    [{ ...documents[0]!, content }],
    "",
    [],
    new AbortController().signal,
  )!;
  // Neither half of the name is unique. Their combined score alone is insufficient.
  live.afterTools([{ ...result, text: () => "Oak Media" }]);
  expect(live.take()).toBeUndefined();
  live.afterTools([{ ...result, text: () => "Atlas Media freight" }]);
  expect(live.take()).toBeUndefined();
  live.afterTools([result]);
  expect(live.take()).toContain("Atlas Orchard");
});
