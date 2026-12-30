import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { assistantChatTools as PATHS } from "@rakazo/contracts/assistant-chat";
import { secretEquals } from "@rakazo/core/node/secret-equals";
import { openMuseLedger } from "./ledger.mjs";

const LOOPBACK = "127.0.0.1";
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const MAX_BODY_BYTES = 64 * 1024;
const MAX_TEXT_LENGTH = 8_000;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const OPERATION_META_KEY = "rakazo.dev/operation-id";
const CONFIRMATION_TIMEOUT_MS = 5_000;

const inputSchema = {
  type: "object",
  properties: { text: { type: "string", minLength: 1, maxLength: MAX_TEXT_LENGTH } },
  required: ["text"],
  additionalProperties: false,
};

const priorOperation = {
  completed: "This Muse operation was already delivered.",
  conflict: "This Muse operation ID belongs to different text.",
  denied: "This Muse delivery was declined.",
  dispatched:
    "Beeper accepted a send request. Check the Muse conversation for the message and reply.",
  uncertain: "The previous Muse delivery could not be verified. This operation is blocked.",
};

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function createRoutes(connections) {
  const routes = new Map();
  const tokens = new Set();
  const bindings = new Set();
  for (const [mode, name] of Object.entries(PATHS)) {
    const connection = connections?.[mode];
    if (connection === undefined) continue;
    if (
      typeof connection?.token !== "string" ||
      !TOKEN_PATTERN.test(connection.token) ||
      typeof connection.binding !== "string" ||
      connection.binding.trim().length === 0
    ) {
      throw new Error("Invalid Muse connection settings.");
    }
    const { token, binding } = connection;
    if (tokens.has(token) || bindings.has(binding)) {
      throw new Error("Muse connections require distinct bearer tokens and destinations.");
    }
    tokens.add(token);
    bindings.add(binding);
    routes.set(`/rakazo/assistant/${mode}`, {
      mode,
      binding,
      expected: `Bearer ${token}`,
      tool: { name, inputSchema },
    });
  }
  if (routes.size === 0) throw new Error("At least one Muse connection is required.");
  return routes;
}

function sendJson(response, status, body) {
  if (response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

function sendError(response, status, code, message, id = null) {
  sendJson(response, status, { jsonrpc: "2.0", id, error: { code, message } });
}

function validText(text) {
  return (
    typeof text === "string" &&
    text.length <= MAX_TEXT_LENGTH &&
    text.trim().length > 0 &&
    text.isWellFormed() &&
    !/\p{Cc}/u.test(text.replace(/[\t\r\n]/g, ""))
  );
}

async function readRequest(request, response) {
  let length = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) {
      response.setHeader("connection", "close");
      sendError(response, 413, -32600, "The MCP request is too large.");
      return;
    }
    chunks.push(chunk);
  }
  try {
    return {
      value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))),
    };
  } catch {
    sendError(response, 400, -32700, "Invalid JSON.");
  }
}

function toolError(text, delivery) {
  return {
    content: [{ type: "text", text }],
    isError: true,
    ...(delivery && { _meta: { "rakazo.dev/delivery": delivery } }),
  };
}

function priorOperationError(status) {
  const delivery = status === "completed" ? "dispatched" : status;
  return toolError(priorOperation[status], delivery);
}

async function waitForDelivery(delivery, signal) {
  const stop = Promise.withResolvers();
  const cancel = () => stop.reject(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    return await Promise.race([delivery, stop.promise]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export async function startMuseServer({
  port,
  connections,
  dataDir,
  approve,
  deliver,
  timeoutMs = 120_000,
}) {
  if (
    !Number.isSafeInteger(port) ||
    port < 0 ||
    port > 65_535 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2_147_483_647 ||
    typeof deliver !== "function"
  ) {
    throw new Error("Invalid Muse server settings.");
  }

  const routes = createRoutes(connections);
  const ledger = openMuseLedger(dataDir);
  const active = new Set();
  const approved = new Map();
  const shutdown = new AbortController();

  async function callTool(route, text, operationId, requestState, response) {
    const { mode, binding } = route;
    if (active.has(mode)) return toolError("This Muse conversation is busy.");
    if (response.destroyed || shutdown.signal.aborted) return;

    const request = { binding, operationId, text };
    const previous = ledger.status(request);
    if (previous) return priorOperationError(previous);
    const pending = approved.get(mode);
    if (requestState !== undefined) {
      if (
        !pending ||
        pending.state !== requestState ||
        pending.text !== text ||
        pending.operationId !== operationId
      ) {
        return toolError(
          "The Muse confirmation expired or changed.",
          pending ? undefined : "not-sent",
        );
      }
      approved.delete(mode);
    } else if (pending) {
      return toolError("This Muse conversation is busy.");
    }
    const disconnect = new AbortController();
    const deadline = pending?.deadline ?? AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([disconnect.signal, deadline, shutdown.signal]);
    response.once("close", () => {
      if (!response.writableFinished) disconnect.abort();
    });
    active.add(mode);

    let delivery = approve && !pending ? "not-sent" : "uncertain";
    async function requestApproval() {
      signal.throwIfAborted();
      const destination = await approve({ mode, text, signal });
      signal.throwIfAborted();
      const state = randomUUID();
      const expiry = AbortSignal.any([signal, AbortSignal.timeout(CONFIRMATION_TIMEOUT_MS)]);
      approved.set(mode, { state, text, operationId, destination, deadline });
      expiry.addEventListener(
        "abort",
        () => {
          if (approved.get(mode)?.state === state) approved.delete(mode);
        },
        { once: true },
      );
      return { resultType: "input_required", inputRequests: {}, requestState: state };
    }

    async function runDelivery() {
      try {
        if (delivery === "not-sent") return await requestApproval();
        signal.throwIfAborted();
        const operation = ledger.reserve(request);
        if (operation.status !== "reserved") return priorOperationError(operation.status);
        const onSent = async ({ pendingMessageId }) => {
          signal.throwIfAborted();
          if (
            typeof pendingMessageId !== "string" ||
            pendingMessageId.length > 1024 ||
            pendingMessageId.trim().length === 0 ||
            !pendingMessageId.isWellFormed()
          ) {
            throw new Error("Invalid pending Muse message ID.");
          }
          operation.markSent(pendingMessageId);
          delivery = "dispatched";
        };
        try {
          const reply = await deliver({
            mode,
            text,
            operationId,
            signal,
            onSent,
            destination: pending?.destination,
          });
          signal.throwIfAborted();
          if (typeof reply !== "string" || reply.trim().length === 0) {
            throw new Error("Missing Muse reply.");
          }
          operation.complete();
          return { content: [{ type: "text", text: reply }] };
        } catch (error) {
          if (
            !signal.aborted &&
            (error?.code === "MUSE_NOT_SENT" || error?.code === "MUSE_DESTINATION_CHANGED") &&
            operation.releaseUnsent()
          ) {
            delivery = "not-sent";
            if (approve && error.code === "MUSE_DESTINATION_CHANGED")
              return await requestApproval();
          }
          throw error;
        }
      } catch (error) {
        if (delivery === "not-sent" && !signal.aborted && error?.code === "MUSE_DELIVERY_DENIED") {
          delivery = "uncertain";
          return priorOperationError(ledger.recordDenial(request));
        }
        throw error;
      } finally {
        active.delete(mode);
      }
    }

    try {
      return await waitForDelivery(runDelivery(), signal);
    } catch {
      if (delivery === "not-sent")
        return toolError(
          "Nothing was sent. Check that Beeper and the selected chat are available.",
          "not-sent",
        );
      if (delivery === "dispatched") return priorOperationError("dispatched");
      return toolError(
        deadline.aborted
          ? "Muse delivery timed out. The outcome is unknown."
          : "Muse delivery could not be verified. The outcome is unknown.",
      );
    }
  }

  async function handleRequest(request, response) {
    const headers = request.headersDistinct;
    const host = headers.host?.[0];
    const expectedHost = actualPort === 80 ? LOOPBACK : `${LOOPBACK}:${actualPort}`;
    if (headers.host?.length !== 1 || host !== expectedHost) return response.writeHead(403).end();
    if (headers.origin && (headers.origin.length !== 1 || headers.origin[0] !== `http://${host}`)) {
      return response.writeHead(403).end();
    }

    const route = routes.get(request.url);
    if (!route) return response.writeHead(404).end();
    if (
      headers.authorization?.length !== 1 ||
      !secretEquals(headers.authorization[0], route.expected)
    ) {
      return response.writeHead(401, { "www-authenticate": "Bearer" }).end();
    }
    if (request.method !== "POST") return response.writeHead(405, { allow: "POST" }).end();
    if (
      request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json"
    ) {
      return sendError(response, 415, -32600, "Expected an application/json MCP request.");
    }
    const version = request.headers["mcp-protocol-version"];
    if (version !== undefined && !PROTOCOL_VERSIONS.includes(version)) {
      return sendError(response, 400, -32600, "Unsupported MCP protocol version.");
    }

    const body = await readRequest(request, response);
    if (!body || response.destroyed || shutdown.signal.aborted) return;
    const message = body.value;
    if (
      !isObject(message) ||
      message.jsonrpc !== "2.0" ||
      typeof message.method !== "string" ||
      (message.params !== undefined && !isObject(message.params)) ||
      (message.id !== undefined &&
        typeof message.id !== "string" &&
        !Number.isSafeInteger(message.id))
    ) {
      return sendError(response, 400, -32600, "Invalid MCP request.");
    }

    const { id, method, params } = message;
    if (id === undefined) return response.writeHead(202).end();
    const result = (value) => sendJson(response, 200, { jsonrpc: "2.0", id, result: value });
    const invalidParams = (reason) => sendError(response, 200, -32602, reason, id);

    switch (method) {
      case "initialize": {
        if (
          typeof params?.protocolVersion !== "string" ||
          !isObject(params.capabilities) ||
          typeof params.clientInfo?.name !== "string" ||
          typeof params.clientInfo.version !== "string"
        ) {
          return invalidParams("Invalid MCP initialization.");
        }
        return result({
          protocolVersion: PROTOCOL_VERSIONS.includes(params.protocolVersion)
            ? params.protocolVersion
            : PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: "rakazo-windows-muse", version: "1.0.0" },
        });
      }
      case "ping":
        return result({});
      case "tools/list":
        return result({ tools: [route.tool] });
      case "tools/call": {
        if (params?.name !== route.tool.name) return invalidParams("Unknown Muse tool.");
        const args = params.arguments;
        if (!isObject(args) || Object.keys(args).length !== 1 || !validText(args.text)) {
          return invalidParams(
            "Expected one nonempty plain text field of at most 8,000 characters.",
          );
        }
        const operationId = params._meta?.[OPERATION_META_KEY];
        if (typeof operationId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(operationId)) {
          return invalidParams("A valid Rakazo operation ID is required.");
        }
        const reply = await callTool(route, args.text, operationId, params.requestState, response);
        if (reply) return result(reply);
        return;
      }
      default:
        return sendError(response, 200, -32601, "MCP method not found.", id);
    }
  }

  let actualPort;
  const server = createServer(
    { requestTimeout: 10_000, headersTimeout: 10_000 },
    (request, response) => {
      response.setHeader("cache-control", "no-store");
      handleRequest(request, response).catch(() => {
        if (!response.headersSent)
          sendError(response, 500, -32603, "The Muse helper failed the request.");
        else response.destroy();
      });
    },
  );
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, LOOPBACK, () => {
        server.off("error", reject);
        resolve();
      });
    });
    actualPort = server.address().port;
  } catch (error) {
    ledger.close();
    throw error;
  }

  let closing;
  return {
    port: actualPort,
    close() {
      closing ??= new Promise((resolve, reject) => {
        shutdown.abort();
        server.close((error) => {
          try {
            ledger.close();
            if (error) reject(error);
            else resolve();
          } catch (failure) {
            reject(failure);
          }
        });
        server.closeAllConnections();
      });
      return closing;
    },
  };
}
