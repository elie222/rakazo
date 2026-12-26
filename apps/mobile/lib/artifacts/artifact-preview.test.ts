import type { File } from "expo-file-system";
import { expect, it, vi } from "vitest";
import { computePreview } from "./artifact-preview";

vi.mock("expo-file-system", () => ({ FileMode: { ReadOnly: "r" } }));

const MIB = 1024 * 1024;

/** A file that fails the test when more than `maxRead` bytes of it are loaded. */
function fileOf(content: string, maxRead: number) {
  const bytes = new TextEncoder().encode(content);
  const load = (length: number) => {
    expect(length).toBeLessThanOrEqual(maxRead);
    return bytes.slice(0, length);
  };
  const close = vi.fn();
  const file = {
    size: bytes.length,
    text: async () => new TextDecoder().decode(load(bytes.length)),
    open: () => ({ readBytes: async (length: number) => load(length), close }),
  } as unknown as File;
  return { file, close };
}

it.each([
  ["text/plain", "text"],
  ["text/markdown", "markdown"],
])("shows the start of a large %s file without loading the rest", async (mimeType, kind) => {
  // Three bytes a character, so the read ends in the middle of one.
  const { file, close } = fileOf("語".repeat(2 * MIB), MIB);
  expect(await computePreview(mimeType, file)).toEqual({
    kind,
    text: `${"語".repeat(100_000)}\n…`,
  });
  expect(close).toHaveBeenCalledOnce();
});

it.each([
  ["text/csv", "text/csv"],
  ["text/csv; charset=utf-8", "text/csv"],
  ["text/tab-separated-values", "text/tab-separated-values"],
  ["TEXT/TAB-SEPARATED-VALUES; charset=utf-8", "text/tab-separated-values"],
])("opens %s as a table and says when it holds only the start", async (mimeType, normalized) => {
  const whole = fileOf("a\n1", MIB);
  expect(await computePreview(mimeType, whole.file)).toEqual({
    kind: "table",
    mimeType: normalized,
    text: "a\n1",
    cut: false,
  });
  const large = fileOf("a".repeat(2 * MIB), MIB);
  expect(await computePreview(mimeType, large.file)).toMatchObject({
    text: "a".repeat(100_000),
    cut: true,
  });
});

it("shows all of a text file that fits, however many bytes its characters take", async () => {
  const text = "語".repeat(100_000);
  const { file } = fileOf(text, MIB);
  expect(await computePreview("text/markdown", file)).toEqual({ kind: "markdown", text });
});

it("leaves out an emoji the limit would split", async () => {
  const start = "a".repeat(99_999);
  const { file } = fileOf(`${start}😀`, MIB);
  expect(await computePreview("text/markdown", file)).toEqual({
    kind: "markdown",
    text: `${start}\n…`,
  });
});

it("previews a whole HTML page, but does not load one too large to show", async () => {
  const page = fileOf("a".repeat(10 * MIB), 10 * MIB);
  expect(await computePreview("text/html", page.file)).toMatchObject({ kind: "html" });
  const large = fileOf("a".repeat(10 * MIB + 1), 0);
  expect(await computePreview("text/html", large.file)).toEqual({ kind: "too-large" });
});
