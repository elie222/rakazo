import type { RealtimeFanout } from "@rakazo/adapter-kit";
import { ObjectStorageUnavailableError } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { StorageFullError } from "@rakazo/core";
import { publishRosterChange } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { markExpectedFailure } from "@rakazo/logging/hono";
import type { Hono } from "hono";
import { cancelBody } from "../http/http-body.js";
import type { AccountImportDeps } from "./account-import.js";
import { importAccount } from "./account-import.js";
import { ACCOUNT_IMPORT_LIMITS, AccountImportError, tooLarge } from "./account-import-archive.js";

async function* boundedBody(body: ReadableStream<Uint8Array>, maxBytes: number) {
  const reader = body.getReader();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      size += value.byteLength;
      if (size > maxBytes) throw tooLarge();
      yield value;
    }
  } finally {
    cancelBody(reader);
  }
}

export function mountAccountImportRoute(
  app: Hono,
  deps: AccountImportDeps & { realtime: RealtimeFanout },
  authenticate: (request: Request) => Promise<Actor | null>,
) {
  app.post("/api/account/import", async (c) => {
    const request = c.req.raw;
    const actor = await authenticate(request);
    if (!actor) {
      cancelBody(request.body);
      return c.json({ error: "Unauthorized" }, 401);
    }
    // A non-simple content type keeps cross-site form posts from reaching the importer.
    const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/zip" || !request.body) {
      cancelBody(request.body);
      return c.json({ error: "Send the export as application/zip." }, 415);
    }
    const declared = Number(request.headers.get("content-length") ?? 0);
    if (declared > ACCOUNT_IMPORT_LIMITS.bodyBytes) {
      cancelBody(request.body);
      return c.json({ error: tooLarge().message }, 413);
    }
    try {
      const result = await importAccount(
        deps,
        actor,
        boundedBody(request.body, ACCOUNT_IMPORT_LIMITS.bodyBytes),
      );
      if (result.spaces.length) {
        void publishRosterChange(deps.realtime, { userIds: [actor.userId] });
      }
      return c.json(result);
    } catch (error) {
      if (error instanceof AccountImportError)
        return c.json({ error: error.message }, error.status);
      // The store already logged its outage as a warning; the person can try again.
      if (error instanceof ObjectStorageUnavailableError) {
        markExpectedFailure();
        return c.json({ error: error.message }, 503);
      }
      if (error instanceof StorageFullError) {
        markExpectedFailure();
        return c.json({ error: error.message }, 403);
      }
      getLogger().error("account import failed", error);
      return c.json({ error: "The import failed." }, 500);
    }
  });
}
