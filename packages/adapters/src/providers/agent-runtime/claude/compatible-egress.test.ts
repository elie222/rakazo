import { expect, it, vi } from "vitest";
import { createCompatibleTextEgress } from "./compatible-egress.js";

const path = "/api/anthropic/v1/messages?beta=true";
const body = { model: "fixture-model", stream: true, messages: [] };
const request = { method: "POST", path, body };
const selection = {
  modelId: body.model,
  token: "fixture-provider-only",
  signal: new AbortController().signal,
};

it("refuses wrong routes, model and tools without consuming the allowed call", async () => {
  const send = vi.fn<typeof fetch>(async () => new Response("ok"));
  const forward = createCompatibleTextEgress(selection, send);
  for (const invalid of [
    { ...request, method: "GET" },
    { ...request, path: "https://fixture.invalid/v1/messages" },
    { ...request, path: `${path}&extra=1` },
    { ...request, body: { ...body, model: "fixture-alternate" } },
    { ...request, body: { ...body, stream: false } },
    { ...request, body: { ...body, mcp_servers: [{}] } },
    { ...request, body: { ...body, tool_choice: { type: "any" } } },
    { ...request, body: { ...body, tools: [{ name: "not-allowed" }] } },
  ]) {
    await expect(forward(invalid)).rejects.toThrow("refused the request");
  }
  expect(send).not.toHaveBeenCalled();
  const result = await Promise.allSettled([forward(request), forward(request)]);
  expect(result.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
  expect(send).toHaveBeenCalledExactlyOnceWith(
    "https://api.z.ai/api/anthropic/v1/messages?beta=true",
    expect.objectContaining({
      redirect: "manual",
      headers: expect.objectContaining({ authorization: "Bearer fixture-provider-only" }),
    }),
  );
});

it("does not follow a redirect or release the budget on a refused response", async () => {
  const send = vi.fn<typeof fetch>(async () => Response.redirect("https://fixture.invalid/", 307));
  const forward = createCompatibleTextEgress(selection, send);
  await expect(forward(request)).rejects.toThrow("refused the response");
  await expect(forward(request)).rejects.toThrow("refused the request");
  expect(send).toHaveBeenCalledTimes(1);
});

it("never sends after abort and spends the budget on an ambiguous failure", async () => {
  const send = vi.fn<typeof fetch>(async () => {
    throw new Error("fixture disconnect");
  });
  const forward = createCompatibleTextEgress(selection, send);
  await expect(forward(request)).rejects.toThrow("did not complete");
  await expect(forward(request)).rejects.toThrow("refused the request");
  await expect(
    createCompatibleTextEgress({ ...selection, signal: AbortSignal.abort() }, send)(request),
  ).rejects.toThrow("refused the request");
  expect(send).toHaveBeenCalledTimes(1);
});
