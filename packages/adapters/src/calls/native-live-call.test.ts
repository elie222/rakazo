import { once } from "node:events";
import { deferred } from "@rakazo/core/test-async";
import { expect, it, onTestFinished } from "vitest";
import { WebSocketServer } from "ws";
import { nativeLiveCall } from "./native-live-call.js";

const start = { type: "start", botId: "bot", spaceId: "space", token: "fixture-bearer" };

it("rejects unsafe destinations without disclosing the session", () => {
  for (const origin of [
    "http://example.test",
    "https://name@example.test",
    "https://example.test/?token=invalid",
  ]) {
    const lines: string[] = [];
    const call = nativeLiveCall(
      (line) => !!lines.push(line),
      () => {},
    );
    call.push(`${JSON.stringify({ ...start, origin })}\n`);
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { type: "closed", error: "Call disconnected." },
    ]);
  }
});

async function connectCall(callId?: string) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const lines: string[] = [];
  const finished = deferred();
  const call = nativeLiveCall((line) => !!lines.push(line), finished.resolve);
  onTestFinished(() => {
    call.end();
    for (const socket of server.clients) socket.terminate();
    server.close();
  });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback port");
  const connected = once(server, "connection");
  const frame = JSON.stringify({ ...start, callId, origin: `http://127.0.0.1:${address.port}` });
  call.push(frame.slice(0, 5));
  call.push(`${frame.slice(5)}\n`);
  const [socket, request] = await connected;
  return { socket, request, lines, finished };
}

it("keeps call credentials private and segments playback without repeating the pause", async () => {
  const callId = "19da15c3-19a1-4261-9240-811253e155d4";
  const { socket, request, lines, finished } = await connectCall(callId);
  expect(request.headers.authorization).toBe("Bearer fixture-bearer");
  expect(request.url).not.toContain(start.token);
  expect(new URL(request.url, "http://localhost").searchParams.get("callId")).toBe(callId);
  socket.send("null");
  socket.send(
    JSON.stringify({
      type: "ready",
      callId,
      provider: "test",
      resume: { token: "fixture-resume", holdMs: 2000 },
    }),
  );
  socket.send(
    JSON.stringify({
      type: "audio",
      payload: Buffer.alloc(24006).toString("base64"),
      pauseMs: 300,
    }),
  );
  socket.send(JSON.stringify({ type: "audio", payload: "invalid!" }));
  await finished.promise;
  expect(lines.join("")).not.toContain("fixture-");
  const events = lines.map((line) => JSON.parse(line));
  expect(events.map((e) => e.type)).toEqual(["ready", "audio", "audio", "audio", "closed"]);
  expect(
    events.slice(1, 4).map((e) => [Buffer.from(e.payload, "base64").length, e.pauseMs]),
  ).toEqual([
    [12000, 300],
    [12000, 0],
    [6, 0],
  ]);
  expect(events.at(-1).error).toBeTruthy();
});

it("rejects a ready message for a different call before forwarding it", async () => {
  const { socket, request, lines, finished } = await connectCall();
  expect(new URL(request.url, "http://localhost").searchParams.get("callId")).toBeTruthy();
  socket.send(JSON.stringify({ type: "ready", callId: "other", provider: "test" }));
  await finished.promise;
  expect(lines.map((line) => JSON.parse(line))).toEqual([
    { type: "closed", error: "Call disconnected." },
  ]);
});
