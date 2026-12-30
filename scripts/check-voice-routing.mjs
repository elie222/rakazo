// Run with Node 24 and Caddy on PATH. Optionally pass a production replica fragment.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import http from "node:http";
import { createServer } from "node:net";

async function bind(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `127.0.0.1:${server.address().port}`;
}

async function check(file, pool) {
  const source = readFileSync(file, "utf8");
  const snippet = source.includes("(api_with_replica)") ? "api_with_replica" : "api";
  // Use local sockets instead of Docker DNS. Preserve the real selection policy.
  const proxy = source
    .split(`(${snippet}) {`)[1]
    .split("\n}")[0]
    .replace("REPLICA_UPSTREAMS", pool)
    .replace(/reverse_proxy \{\s*dynamic a api 3100 \{[^}]+\}/, `reverse_proxy ${pool} {`);
  const listener = createServer();
  const addr = await bind(listener);
  listener.close();
  const caddy = spawn("caddy", ["run", "--config", "-", "--adapter", "caddyfile"], {
    stdio: ["pipe", "ignore", "pipe"],
  });
  const done = once(caddy, "exit");
  try {
    const ready = new Promise((resolve, reject) => {
      caddy.stderr.setEncoding("utf8");
      let log = "";
      caddy.stderr.on("data", (chunk) => {
        log += chunk;
        if (log.includes("serving initial configuration")) resolve();
      });
      done.then(() => reject(new Error(log)), reject);
    });
    caddy.stdin.end(`{
 admin off
 persist_config off
}
(deploy_retry) {
 lb_try_duration 1s
}
http://${addr} {${proxy}
}`);
    await ready;
    async function owner(id, resume) {
      const ws = new WebSocket(`ws://${addr}/api/voice/live?botId=b&callId=${id}&resume=${resume}`);
      try {
        return (await once(ws, "message", { signal: AbortSignal.timeout(3000) }))[0].data;
      } finally {
        ws.close();
      }
    }
    const owners = new Set();
    for (let i = 0; i < 60; i++) {
      const original = await owner(i, "offer");
      owners.add(original);
      assert.equal(await owner(i, "return"), original, "Reconnect switched replicas");
    }
    assert.equal(owners.size, 3);
    console.log(file, "60 reconnects across three replicas passed");
  } finally {
    caddy.kill();
    await done;
  }
}

const replicas = [0, 1, 2].map((id) => {
  const server = http.createServer((_, res) => res.end("ready"));
  server.on("upgrade", (req, socket) => {
    const key = createHash("sha1")
      .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    // Reply with one WebSocket text frame containing the replica number, then drop the link.
    socket.on("error", () => socket.destroy());
    socket.end(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\n\r\n\x81\x01${id}`,
      "latin1",
    );
  });
  return server;
});
try {
  const pool = (await Promise.all(replicas.map(bind))).join(" ");
  for (const file of [
    "infra/compose/Caddyfile.prod",
    "infra/compose/Caddyfile.cloudflare.example",
    ...process.argv.slice(2),
  ])
    await check(file, pool);
} finally {
  for (const server of replicas) server.close();
}
