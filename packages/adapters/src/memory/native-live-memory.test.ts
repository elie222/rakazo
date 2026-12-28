import { expect, it } from "vitest";
import { nativeLiveMemory } from "./native-live-memory.js";

const visible = "Atlas Paper uses the west dock.";
const hidden = "Atlas Orchard ships via River Freight.";
const documents = [
  { scope: "bot" as const, path: "MEMORY.md", revision: 1, content: [visible, hidden].join("\n") },
];
const result = { id: "a", name: "read_order", failed: false, text: () => "Atlas Orchard" };
const shippingPrompt = "Ship order #123 and stage its carrier.";

it("adds an omitted note once, after the tool disambiguates the customer", () => {
  const secrets: string[] = [];
  const live = nativeLiveMemory(
    documents,
    visible,
    secrets,
    new AbortController().signal,
    shippingPrompt,
  )!;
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
  const live = nativeLiveMemory(
    documents,
    visible,
    [],
    new AbortController().signal,
    shippingPrompt,
  )!;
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
  const cancelled = nativeLiveMemory(documents, visible, [], abort.signal, shippingPrompt)!;
  const closed = nativeLiveMemory(documents, visible, [], abort.signal, shippingPrompt)!;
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
    shippingPrompt,
  )!;
  // Neither half of the name is unique. Their combined score alone is insufficient.
  live.afterTools([{ ...result, text: () => "Oak Media" }]);
  expect(live.take()).toBeUndefined();
  live.afterTools([{ ...result, text: () => "Atlas Media freight" }]);
  expect(live.take()).toBeUndefined();
  live.afterTools([result]);
  expect(live.take()).toContain("Atlas Orchard");
});

it("rejects entity-only matches on unrelated tasks and wrong-entity matches on shared topics", () => {
  const bank = [
    "- Vale Works has a standing agreement for catalog inserts: always use JADE as the print queue.",
    "- Seabird has a standing agreement for podcast trailers: always use VIOLET as the delivery folder.",
    "- Acme Corp invoices over $1000 require CFO approval.",
    "- Acme Corp office is located at 123 Main St.",
    "- Always use WAV format for audio masters.",
  ].join("\n");
  const docs = [{ ...documents[0]!, content: bank }];

  // Known customer, unrelated task (booking a room): do not inject print agreement.
  const booking = nativeLiveMemory(
    docs,
    "",
    [],
    new AbortController().signal,
    "Book a meeting room for record 3116.",
  )!;
  booking.afterTools([
    {
      id: "b",
      name: "read_booking",
      failed: false,
      text: () => JSON.stringify({ customer: "Vale Works", category: "scheduling" }),
    },
  ]);
  expect(booking.take()).toBeUndefined();

  // Different customer sharing a topic: do not inject Seabird's agreement for Evergreen.
  const wrongCustomer = nativeLiveMemory(
    docs,
    "",
    [],
    new AbortController().signal,
    "Prep recording handoff 448 and pick the delivery folder.",
  )!;
  wrongCustomer.afterTools([
    {
      id: "c",
      name: "open_brief",
      failed: false,
      text: () => JSON.stringify({ customer: "Evergreen", category: "podcast trailers" }),
    },
  ]);
  expect(wrongCustomer.take()).toBeUndefined();

  // General directive note without a customer restriction still surfaces on a matching topic.
  const generalRule = nativeLiveMemory(
    docs,
    "",
    [],
    new AbortController().signal,
    "Prep recording handoff 449.",
  )!;
  generalRule.afterTools([
    {
      id: "g",
      name: "open_brief",
      failed: false,
      text: () => JSON.stringify({ customer: "Evergreen", category: "audio masters" }),
    },
  ]);
  expect(generalRule.take()).toContain("Always use WAV format");

  // Multiple notes for the same entity: prompt disambiguates the invoice rule over the address.
  const invoice = nativeLiveMemory(
    docs,
    "",
    [],
    new AbortController().signal,
    "Process invoice #482.",
  )!;
  invoice.afterTools([
    {
      id: "d",
      name: "get_invoice",
      failed: false,
      text: () => JSON.stringify({ vendor: "Acme Corp", amount: 5000 }),
    },
  ]);
  expect(invoice.take()).toContain("CFO approval");
});
