import { createHash } from "node:crypto";
import { SandboxUnresponsiveError } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";

export class InterruptedBoatDownload extends SandboxUnresponsiveError {
  constructor(readonly timeout: AbortSignal) {
    super("Boat file download failed");
  }
}

// The tar reader may already have delivered files. Replay the same temporary archive once,
// verifying the compressed prefix without buffering it or delivering those files again.
export async function* archiveDownload(
  body: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
  reopen: (signal: AbortSignal) => Promise<Response>,
) {
  const prefix = createHash("sha256");
  let received = 0;
  try {
    for await (const chunk of body) {
      prefix.update(chunk);
      received += chunk.byteLength;
      yield chunk;
    }
    return;
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof InterruptedBoatDownload) || error.timeout.aborted) throw error;
    const retrySignal = AbortSignal.any([signal, error.timeout]);
    const replay = createHash("sha256");
    let remaining = received;
    try {
      const response = await reopen(retrySignal);
      if (!response.body) throw error;
      for await (const chunk of response.body) {
        if (!remaining) {
          yield chunk;
          continue;
        }
        const take = Math.min(remaining, chunk.byteLength);
        replay.update(chunk.subarray(0, take));
        remaining -= take;
        if (remaining) continue;
        if (!replay.digest().equals(prefix.digest())) throw error;
        if (take < chunk.byteLength) yield chunk.subarray(take);
      }
      if (remaining) throw error;
    } catch (failure) {
      signal.throwIfAborted();
      if (error.timeout.aborted) throw new SandboxUnresponsiveError("Boat file download timed out");
      throw failure;
    } finally {
      getLogger().info("computer.workspace_archive_retry", {
        provider: "boat",
        repeatedBytes: received - remaining,
      });
    }
  }
}
