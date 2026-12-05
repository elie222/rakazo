import { describe, expect, it } from "vitest";
import { chatExportFileName } from "./chat-export-file";

describe("chatExportFileName", () => {
  it("keeps the server's name and replaces one that could leave the export folder", () => {
    expect(chatExportFileName("team-chat.md")).toBe("team-chat.md");
    for (const name of ["../x.md", "a/b.md", "a\\b.md", "..", ".hidden.md", ""]) {
      expect(chatExportFileName(name)).toBe("chat.md");
    }
  });
});
