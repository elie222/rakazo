import { once } from "node:events";
import { createServer } from "node:http";
import type { AdapterContext } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { expect, it } from "vitest";
import { peripheralCameraTurnInstruction } from "../runs/assembly/run-instructions.prompt.js";
import { PiAgentRuntime } from "../runtime/pi/pi-runtime.js";
import { peripheralDeviceConnector } from "./peripheral-device.js";

it("sends the speaking Pod's camera to the model only when the device offers it", async () => {
  const camera = "self_camera_take_photo";
  const volume = "self_audio_speaker_set_volume";
  const captures: { tools: { function: { name: string } }[] }[] = [];
  let hasCamera = true;
  const server = createServer(async (req, res) => {
    if (req.url === "/list") {
      const names = hasCamera ? [volume, camera] : [volume];
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify(
          names.map((name) => ({
            name,
            description: name,
            inputSchema: { type: "object", properties: {} },
          })),
        ),
      );
      return;
    }
    if (req.url !== "/v1/chat/completions") {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    captures.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      'data: {"id":"fixture","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("No fixture port");
    const url = `http://127.0.0.1:${addr.port}`;
    const prisma = {
      run: {
        findFirst: async () => ({
          steeringMessages: [],
          sourceMessage: {
            clientNonce: `pod:${"a".repeat(64)}.${"b".repeat(32)}`,
            authorUserId: "user",
          },
        }),
      },
    } as unknown as PrismaClient;
    const [connector] = peripheralDeviceConnector(prisma, {
      PERIPHERAL_DEVICE_URL: url,
      PERIPHERAL_BRIDGE_SECRET: "test".repeat(8),
    });
    for (const supported of [true, false]) {
      hasCamera = supported;
      const context: AdapterContext = {
        userId: "user",
        runId: "run",
        botId: "bot",
        spaceId: "space",
        operationId: "op",
        traceId: "trace",
        signal: AbortSignal.timeout(15000),
      };
      const tools = await connector!.discoverTools(context);
      const guidance = peripheralCameraTurnInstruction(tools);
      expect(Boolean(guidance)).toBe(supported);
      const events = [];
      for await (const event of new PiAgentRuntime().run(
        {
          runId: "run",
          botId: "bot",
          threadId: "thread",
          instructions: "Answer briefly.",
          prompt: ["拍张照", guidance].filter(Boolean).join("\n"),
          history: [],
          tools,
          peripheralTurn: true,
          model: {
            provider: "openai-compatible",
            id: "fixture",
            baseUrl: `${url}/v1`,
            allowPrivateEndpoint: true,
          },
        },
        context,
      ))
        events.push(event);
      expect(events).toContainEqual(expect.objectContaining({ type: "done" }));
      expect(
        captures
          .at(-1)
          ?.tools.map((t) => t.function.name)
          .sort(),
      ).toEqual(supported ? [volume, camera] : [volume]);
    }
    expect(captures).toHaveLength(2);
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
  }
});
