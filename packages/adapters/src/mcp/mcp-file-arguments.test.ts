import { expect, it, vi } from "vitest";
import { changedFilePaths, pinFileArguments } from "./mcp-file-arguments.js";

const read = vi.fn(async (path: string) => ({
  name: path,
  mimeType: "application/pdf",
  content: new TextEncoder().encode("report"),
}));

it("drops an empty list, so a call without a file stays as it was", async () => {
  await expect(
    pinFileArguments({ content: "report.pdf", rakazo_file_arguments: [] }, read, String, 10),
  ).resolves.toEqual({ content: "report.pdf" });
  expect(read).not.toHaveBeenCalled();
});

it("never takes a file's size or hash from the bot", async () => {
  const forged = { argument: "content", size: 1, sha256: "forged" };
  await expect(
    pinFileArguments({ content: "report.pdf", rakazo_file_arguments: [forged] }, read, String, 10),
  ).resolves.toEqual({
    content: "report.pdf",
    rakazo_file_arguments: [
      {
        argument: "content",
        size: 6,
        sha256: "845e91831319e89c4d656bdb80c278ac09a7230d61e5dfd2e1b1fbb436ac8917",
      },
    ],
  });
});

it.each([
  [{ content: "a", rakazo_file_arguments: ["content"] }, "must be a list of"],
  [{ rakazo_file_arguments: [{ argument: "content" }] }, "Set content to the path of a file"],
  [
    { a: "a", b: "b", rakazo_file_arguments: [{ argument: "a" }, { argument: "b" }] },
    "The files are larger than 10 B together",
  ],
])("refuses a list it cannot send: %j", async (args, message) => {
  await expect(pinFileArguments(args, read, String, 10)).rejects.toThrow(message);
});

it("compares a file with the last call that sent it, not an older one", () => {
  const call = (sha256: string) => ({
    content: "report.pdf",
    rakazo_file_arguments: [{ argument: "content", size: 1, sha256 }],
  });
  expect(changedFilePaths(call("new"), [call("old")])).toEqual(["report.pdf"]);
  expect(changedFilePaths(call("new"), [call("new"), call("old")])).toEqual([]);
  expect(changedFilePaths(call("new"), [{ content: "report.pdf" }])).toEqual([]);
});
