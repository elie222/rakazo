import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import type { ChatSendDbMode, ChatSendDbTraceResult } from "@rakazo/api/test-chat-db-trace";
import { formatChatSendDbTrace, traceChatSendDb } from "@rakazo/api/test-chat-db-trace";
import type { DisposablePostgres } from "../cli/postgres.js";
import { disposableDatabaseEnv, startPostgres } from "../cli/postgres.js";

function parseArgs(argv: string[]) {
  let mode: ChatSendDbMode | "both" = "both";
  let messageCount = 50;
  let dbDelayMs = 0;
  let captureStackFrames = false;
  let jsonPath: string | undefined;

  for (const arg of argv) {
    if (arg.startsWith("--mode=")) {
      const val = arg.slice("--mode=".length);
      if (val === "credits" || val === "personal" || val === "both") mode = val;
      else throw new Error(`Invalid --mode=${val} (expected credits, personal, or both)`);
    } else if (arg.startsWith("--messages=")) {
      messageCount = Number(arg.slice("--messages=".length));
    } else if (arg.startsWith("--db-delay-ms=")) {
      dbDelayMs = Number(arg.slice("--db-delay-ms=".length));
    } else if (arg === "--trace") {
      captureStackFrames = true;
    } else if (arg.startsWith("--json=")) {
      jsonPath = arg.slice("--json=".length);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: pnpm perf:chat-db [options]",
          "",
          "Options:",
          "  --mode=credits|personal|both  Which funding mode to trace (default: both)",
          "  --messages=N                  Thread history length (default: 50)",
          "  --db-delay-ms=N               Simulated per-query DB latency in ms (default: 0)",
          "  --trace                       Capture stack frames for duplicates and IN (NULL)",
          "  --json=PATH                   Write full JSON trace report to PATH",
          "",
          "Uses DATABASE_URL if set to a local Postgres; otherwise starts a disposable Postgres.",
        ].join("\n"),
      );
      process.exit(0);
    }
  }
  return { mode, messageCount, dbDelayMs, captureStackFrames, jsonPath };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let postgres: DisposablePostgres | undefined;
  let databaseUrl = process.env.DATABASE_URL?.trim();

  if (!databaseUrl) {
    console.error("Starting disposable local Postgres...");
    postgres = await startPostgres();
    databaseUrl = postgres.getConnectionUri();
    console.error("Running Prisma migrations...");
    execFileSync("pnpm", ["--filter", "@rakazo/db", "exec", "prisma", "migrate", "deploy"], {
      env: { ...process.env, ...disposableDatabaseEnv(databaseUrl) },
      stdio: "inherit",
    });
  }

  try {
    const modes: ChatSendDbMode[] = opts.mode === "both" ? ["credits", "personal"] : [opts.mode];
    const results: ChatSendDbTraceResult[] = [];
    for (const mode of modes) {
      const result = await traceChatSendDb({
        databaseUrl,
        mode,
        messageCount: opts.messageCount,
        dbDelayMs: opts.dbDelayMs,
        captureStackFrames: opts.captureStackFrames,
      });
      results.push(result);
      console.log(formatChatSendDbTrace(result));
      if (modes.length > 1) console.log("");
    }
    if (opts.jsonPath) {
      writeFileSync(opts.jsonPath, `${JSON.stringify(results, null, 2)}\n`);
      console.error(`Wrote JSON trace to ${opts.jsonPath}`);
    }
  } finally {
    if (postgres) await postgres.stop();
  }
}

await main();
