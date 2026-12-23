import { AgentImportArchiveError } from "@rakazo/core";
import * as DocumentPicker from "expo-document-picker";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isSettingsLink } from "../settings/settings-sheet";
import { pickGrokBotExportFiles } from "./grok-bot-import";

const mockFile = {
  size: 0,
  bytes: vi.fn<() => Promise<Uint8Array>>(),
  text: vi.fn<() => Promise<string>>(),
  delete: vi.fn(),
};

vi.mock("expo-document-picker", () => ({ getDocumentAsync: vi.fn() }));
vi.mock("expo-file-system", () => ({
  File: vi.fn(function File() {
    return mockFile;
  }),
}));

/** Builds a minimal stored (method 0) ZIP archive for offline tests without extra deps. */
function buildStoredZip(files: Record<string, string>): Uint8Array {
  const encoder = new TextEncoder();
  const crc32 = (bytes: Uint8Array) => {
    let crc = 0xffffffff;
    for (const b of bytes) {
      crc ^= b;
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBytes = encoder.encode(name);
    const data = encoder.encode(text);
    const crc = crc32(data);
    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    locals.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);
    offset += local.length;
  }
  const cdSize = centrals.reduce((sum, c) => sum + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, centrals.length, true);
  ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + cdSize + eocd.length);
  let pos = 0;
  for (const part of [...locals, ...centrals, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("mobile Grok Bot ZIP import", () => {
  it("registers /agent-import as an in-sheet settings screen", () => {
    expect(isSettingsLink("/agent-import")).toBe(true);
  });

  it("reads a .zip with bots, explicit groups, and safe workspace files while excluding credentials and deleting the cache copy", async () => {
    const archive = buildStoredZip({
      "grok-bot-export-ada.json": JSON.stringify({
        format: "grok-bot-export",
        version: 1,
        bots: [{ export_id: "ada-1", name: "Ada", instructions: "Ops." }],
        groups: [{ export_id: "g-1", name: "Ops Team", members: ["ada-1", "ben-2"] }],
      }),
      "grok-bot-export-ben.json": JSON.stringify({
        format: "grok-bot-export",
        version: 1,
        bots: [{ export_id: "ben-2", name: "Ben", instructions: "Design." }],
      }),
      "workspace/ada-1/notes.md": "Runbook notes\n",
      "workspace/ada-1/.env": "OPENAI_API_KEY=sk-proj-fakekey1234567890abcdef\n",
    });

    mockFile.size = archive.byteLength;
    mockFile.bytes.mockResolvedValue(archive);
    vi.mocked(DocumentPicker.getDocumentAsync).mockResolvedValue({
      canceled: false,
      assets: [{ uri: "file:///cache/export.zip", name: "export.zip", size: archive.byteLength }],
    } as DocumentPicker.DocumentPickerResult);

    const bundle = await pickGrokBotExportFiles();
    expect(bundle).not.toBeNull();
    expect(bundle?.bots.map((bot) => bot.name)).toEqual(["Ada", "Ben"]);
    expect(bundle?.groups).toEqual([
      { exportId: "g-1", name: "Ops Team", members: ["ada-1", "ben-2"] },
    ]);
    expect(bundle?.bots[0]?.workspaceFiles).toEqual([
      { path: "notes.md", content: "Runbook notes\n" },
    ]);
    expect(mockFile.delete).toHaveBeenCalledTimes(1);
  });

  it("refuses an oversized .zip before reading its bytes and still deletes the cache copy", async () => {
    mockFile.size = 300 * 1024 * 1024;
    vi.mocked(DocumentPicker.getDocumentAsync).mockResolvedValue({
      canceled: false,
      assets: [{ uri: "file:///cache/huge.zip", name: "huge.zip", size: mockFile.size }],
    } as DocumentPicker.DocumentPickerResult);

    await expect(pickGrokBotExportFiles()).rejects.toThrow(AgentImportArchiveError);
    expect(mockFile.bytes).not.toHaveBeenCalled();
    expect(mockFile.delete).toHaveBeenCalledTimes(1);
  });
});
