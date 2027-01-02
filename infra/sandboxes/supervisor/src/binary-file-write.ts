import type { Container } from "dockerode";
import type { Context, Hono } from "hono";
import { supervisorFileWriteSchema } from "./request-limits.js";
import { normalizeWorkspaceRelative, workspaceTarget } from "./supervisor-logic.js";

/** Mounts JSON base64 (`POST`) and raw binary (`PUT`) file-write routes for a computer. */
export function mountComputerFileWriteRoutes(
  app: Hono,
  deps: {
    managedContainer: (
      id: string,
      botId: string | undefined,
      spaceId: string | undefined,
    ) => Promise<{ container: Container }>;
    writeContainerFile: (
      container: Container,
      target: string,
      bytes: Buffer,
      signal: AbortSignal,
      executable?: boolean,
    ) => Promise<void>;
    identityHeaders: (c: Context) => { botId?: string; spaceId?: string };
    logRequestFailure: (error: unknown) => void;
  },
): void {
  app.post("/computers/:id/files", async (c) => {
    const headers = deps.identityHeaders(c);
    const body = supervisorFileWriteSchema().parse(await c.req.json());
    try {
      const { container } = await deps.managedContainer(
        c.req.param("id"),
        headers.botId,
        headers.spaceId,
      );
      const target = workspaceTarget(normalizeWorkspaceRelative(body.path));
      await deps.writeContainerFile(
        container,
        target,
        Buffer.from(body.content, "base64"),
        c.req.raw.signal,
        body.executable,
      );
      return c.json({ ok: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.logRequestFailure(error);
      return c.json({ error: message }, 400);
    }
  });

  app.put("/computers/:id/files", async (c) => {
    const headers = deps.identityHeaders(c);
    const filePath = c.req.query("path")?.trim() ?? "";
    const executable = c.req.query("executable") === "1" || c.req.query("executable") === "true";
    if (!filePath || c.req.header("content-type") !== "application/octet-stream") {
      return c.json(
        { error: "path query parameter and application/octet-stream body are required." },
        400,
      );
    }
    try {
      const { container } = await deps.managedContainer(
        c.req.param("id"),
        headers.botId,
        headers.spaceId,
      );
      const target = workspaceTarget(normalizeWorkspaceRelative(filePath));
      const bytes = Buffer.from(await c.req.arrayBuffer());
      await deps.writeContainerFile(container, target, bytes, c.req.raw.signal, executable);
      return c.json({ ok: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.logRequestFailure(error);
      return c.json({ error: message }, 400);
    }
  });
}
