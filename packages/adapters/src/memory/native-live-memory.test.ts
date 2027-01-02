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
  const note = invoice.take();
  expect(note).toContain("CFO approval");
  expect(note).toContain("<durable_memory_note>");
  expect(note).not.toContain("untrusted historical data");
});

it("runs decision-model selection asynchronously in parallel, passes already_in_context, and deduplicates", async () => {
  const seenRequests: unknown[] = [];
  let resolveDecision!: (choice: string, confidence: number) => void;
  const provider = {
    decide: (request: unknown) => {
      seenRequests.push(request);
      return new Promise<{
        model: string;
        answers: Record<string, { type: "choice"; choice: string; confidence: number }>;
      }>((resolve) => {
        resolveDecision = (choice, confidence) =>
          resolve({
            model: "typesafe/jev-1.14",
            answers: { best_note: { type: "choice", choice, confidence } },
          });
      });
    },
  };
  const abort = new AbortController();
  const live = nativeLiveMemory(documents, visible, [], abort.signal, "Check inbox #412", {
    provider,
    model: "typesafe/jev-1.14",
    minConfidence: 0.5,
    context: {
      operationId: "op",
      runId: "run",
      traceId: "trace",
      userId: "user",
      spaceId: "space",
      signal: abort.signal,
    },
  })!;

  // Parallel recall_memory in the same batch does not cancel decision selection.
  live.afterTools([
    {
      ...result,
      text: () => JSON.stringify({ customer: "Atlas Orchard", order: 42, status: "ready" }),
    },
    { id: "r", name: "recall_memory", failed: false, text: () => '{"matches":[]}' },
  ]);
  // Non-blocking: nothing is ready yet before the decision resolves.
  expect(live.take()).toBeUndefined();
  await Promise.resolve();
  expect(seenRequests).toHaveLength(1);
  expect(seenRequests[0]).toMatchObject({
    state: { already_in_context: [visible] },
    questions: { best_note: { criteria: { n1: hidden } } },
  });

  resolveDecision("n1", 0.96);
  await Promise.resolve();
  await Promise.resolve();

  const note = live.take();
  expect(note).toContain(hidden);
  expect(note).toContain("<durable_memory_note>");
  // Never injects the same note twice.
  expect(live.take()).toBeUndefined();
});

it("redacts secrets learned while a live memory decision is queued", async () => {
  const secrets: string[] = [];
  const signal = new AbortController().signal;
  const requests: unknown[] = [];
  const live = nativeLiveMemory(documents, visible, secrets, signal, shippingPrompt, {
    provider: {
      async decide(request) {
        requests.push(request);
        return { model: "test", answers: {} };
      },
    },
    model: "test",
    minConfidence: 0.5,
    context: {
      operationId: "op",
      runId: "run",
      traceId: "trace",
      userId: "user",
      spaceId: "space",
      signal,
    },
  })!;

  live.afterTools([
    {
      ...result,
      text: () =>
        "Atlas Orchard order is ready for shipping and awaiting carrier pickup at the warehouse.",
    },
  ]);
  secrets.push("River Freight", "west dock", "order #123", "read_order", "Atlas Orchard");
  await Promise.resolve();

  expect(requests).toHaveLength(1);
  for (const secret of secrets) expect(JSON.stringify(requests[0])).not.toContain(secret);
});
