import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { Middleware } from "./preview-middleware.js";

export function createHostedVoicePreview(settings: { origin: string; apiOrigin: string }): {
  middleware: Middleware;
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void;
};
