import { expect, it } from "vitest";
import { writePortableFilesInBatches } from "./portable-file-batches.js";

it.each(["before import", "during a skipped file", "during a full batch", "during the last batch"])(
  "stops reading and rejects when cancelled %s",
  async (when) => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const reads: string[] = [];
    async function* files() {
      for (const path of ["a.log", "b", "c", "d"]) {
        reads.push(path);
        if (when === "during a skipped file") controller.abort(reason);
        yield { path, content: new Uint8Array(1) };
      }
    }
    if (when === "before import") controller.abort(reason);
    await expect(
      writePortableFilesInBatches(
        files(),
        when === "during the last batch" ? 4 : 1,
        async () => controller.abort(reason),
        controller.signal,
      ),
    ).rejects.toBe(reason);
    const expected = {
      "before import": [],
      "during a skipped file": ["a.log"],
      "during a full batch": ["a.log", "b", "c"],
      "during the last batch": ["a.log", "b", "c", "d"],
    };
    expect(reads).toEqual(expected[when as keyof typeof expected]);
  },
);
