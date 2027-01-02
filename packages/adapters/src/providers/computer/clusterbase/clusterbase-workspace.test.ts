import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SandboxClient, SandboxError } from "@clusterbase/sdk";
import type { AdapterContext, ComputerRef } from "@rakazo/adapter-kit";
import { expect, it, vi } from "vitest";
import {
  checkpointComputerWorkspace,
  restoreComputerWorkspace,
} from "../../../computers/computer-workspace.js";
import { LocalAgentHomeStore } from "../../../storage/home.js";
import { cleanupTestDesktop } from "./clusterbase-live.fixture.js";
import { ClusterbaseSandbox } from "./clusterbase-sandbox.js";

import { installFiles, readWorkspaceFile } from "./clusterbase-workspace.js";

it("maps a streaming download limit to the caller's byte budget", async () => {
  const downloadStream = vi.fn(() => {
    throw new SandboxError("transfer_limit");
  });
  const sandbox = { commands: { run: vi.fn() }, files: { downloadStream, uploadStream: vi.fn() } };
  const signal = AbortSignal.timeout(1000);
  await expect(readWorkspaceFile(sandbox, "big", signal, 42)).rejects.toMatchObject({
    code: "SANDBOX_FILE_TOO_LARGE",
    maxBytes: 42,
  });
  expect(downloadStream).toHaveBeenCalledWith("big", { signal, maxBytes: 42 });
});

it("shares one transfer directory and skips a failed streaming replacement", async () => {
  const run = vi
    .fn()
    .mockResolvedValue({ exitCode: 0, stdout: "", stderr: "", timedOut: false, error: "" });
  const uploadStream = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("transfer interrupted"));
  await expect(
    installFiles(
      { commands: { run }, files: { uploadStream, downloadStream: vi.fn() } },
      [
        { path: "empty", content: new Uint8Array() },
        { path: "existing", content: new Uint8Array(1024 * 1024 + 1) },
      ],
      new AbortController().signal,
    ),
  ).rejects.toThrow("transfer interrupted");
  expect(uploadStream.mock.calls.map(([, , options]) => options.size)).toEqual([
    0,
    1024 * 1024 + 1,
  ]);
  expect(run.mock.calls.map(([program]) => program)).toEqual(["mkdir", "mkdir", "python3", "rm"]);
  const directory = run.mock.calls[0]?.[1].at(-1);
  expect(directory).toMatch(/^\.rakazo-transfer-/);
  expect(run.mock.calls.at(-1)?.[1]).toEqual(["-rf", "--", directory]);
});

it.runIf(process.env.CLUSTERBASE_LIVE_TEST === "1")(
  "restores an executable and a streamed file from a committed home onto a fresh desktop",
  async () => {
    const client = new SandboxClient({ organizationId: process.env.CLUSTERBASE_ORGANIZATION_ID });
    const provider = new ClusterbaseSandbox(client);
    const root = await mkdtemp(path.join(tmpdir(), "clusterbase-home-"));
    const home = new LocalAgentHomeStore(root);
    const botId = "checkpoint-qualification";
    let key = crypto.randomUUID();
    const request = { botId, homePath: "", beginCreate: async () => ({ key }) };
    const context: AdapterContext = {
      botId,
      spaceId: "qa",
      userId: "qa",
      traceId: "qa",
      operationId: "checkpoint",
      signal: AbortSignal.timeout(540_000),
    };
    async function command(computer: ComputerRef, script: string) {
      let stdout = "";
      const events = provider.execute(computer, { argv: ["bash", "-eu", "-c", script] }, context);
      let code: number | undefined;
      for await (const event of events) {
        if (event.type === "stdout") stdout += event.data;
        if (event.type === "exit") code = event.code;
      }
      expect(code).toBe(0);
      return stdout.trim();
    }
    try {
      let ref = await provider.provision(request, context);
      const sourceId = ref.providerRef;
      await provider.prepare(ref, context);
      await command(
        ref,
        "mkdir -p nested .cache && head -c 34603009 /dev/urandom > nested/blob && touch nested/empty .cache/excluded",
      );
      await provider.writeFile(
        ref,
        {
          path: "nested/run",
          content: Buffer.from("#!/bin/sh\necho restored\n"),
          executable: true,
        },
        context,
      );
      const bytes = new Uint8Array(1024 * 1024 + 1).fill(17);
      bytes[bytes.length - 1] = 42;
      await provider.writeFile(ref, { path: "nested/binary", content: bytes }, context);
      await expect(
        provider.readFile(ref, "nested/binary", context, { maxBytes: bytes.length - 1 }),
      ).rejects.toMatchObject({ code: "SANDBOX_FILE_TOO_LARGE" });
      const received = await provider.readFile(ref, "nested/binary", context, {
        maxBytes: bytes.length,
      });
      expect(Buffer.from(received).equals(bytes)).toBe(true);
      const hash = await command(ref, "sha256sum nested/blob");
      expect(await checkpointComputerWorkspace(home, provider, botId, ref, context)).toBeTruthy();
      await provider.destroy(ref, context);
      key = crypto.randomUUID();
      ref = await provider.provision(request, context);
      expect(ref.providerRef).not.toBe(sourceId);
      await provider.prepare(ref, context);
      await restoreComputerWorkspace(home, provider, botId, ref, context);
      expect(await command(ref, "sha256sum nested/blob")).toBe(hash);
      expect(
        await command(
          ref,
          "test ! -e .cache/excluded && test -f nested/empty && test ! -s nested/empty && nested/run",
        ),
      ).toBe("restored");
    } finally {
      try {
        await cleanupTestDesktop(client, key);
      } finally {
        client.close();
        await rm(root, { recursive: true, force: true });
      }
    }
  },
  680_000,
);
