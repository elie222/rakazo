import type { ContextMenuParams } from "electron";
import { afterEach, expect, it, vi } from "vitest";
import { contextMenuTemplate } from "./context-menu.js";

const state = vi.hoisted(() => ({
  translate: (message: string) => message,
  clipboard: { writeText: vi.fn() },
}));
vi.mock("electron", () => ({ clipboard: state.clipboard }));
vi.mock("../i18n.js", () => ({ t: (message: string) => state.translate(message) }));
afterEach(() => {
  state.clipboard.writeText.mockClear();
  state.translate = (message) => message;
});

const editFlags: ContextMenuParams["editFlags"] = {
  canUndo: false,
  canRedo: false,
  canCut: true,
  canCopy: true,
  canPaste: true,
  canDelete: false,
  canSelectAll: true,
  canEditRichly: false,
};
const contents = { replaceMisspelling: vi.fn() };

function menu(
  params: Omit<Parameters<typeof contextMenuTemplate>[0], "dictionarySuggestions">,
  dictionarySuggestions: string[] = [],
) {
  return contextMenuTemplate({ ...params, dictionarySuggestions }, contents);
}

it("offers Copy for selected text without Cut or Paste", () => {
  expect(menu({ selectionText: "text", isEditable: false, linkURL: "", editFlags })).toEqual([
    { role: "copy", label: "Copy", enabled: true },
    { type: "separator" },
    { role: "selectAll", label: "Select All", enabled: true },
  ]);
});

it("offers only Select All on unselected non-editable content", () => {
  expect(menu({ selectionText: "", isEditable: false, linkURL: "", editFlags })).toEqual([
    { role: "selectAll", label: "Select All", enabled: true },
  ]);
});

it.each([true, false])("uses edit flags for all editable actions (%s)", (enabled) => {
  expect(
    menu({
      selectionText: "",
      linkURL: "",
      isEditable: true,
      editFlags: {
        ...editFlags,
        canCut: enabled,
        canCopy: enabled,
        canPaste: enabled,
        canSelectAll: enabled,
      },
    }),
  ).toEqual([
    { role: "cut", label: "Cut", enabled },
    { role: "copy", label: "Copy", enabled },
    { role: "paste", label: "Paste", enabled },
    { type: "separator" },
    { role: "selectAll", label: "Select All", enabled },
  ]);
});

it("uses the active app language for edit labels while retaining native roles", () => {
  const params = { selectionText: "", isEditable: true, linkURL: "", editFlags };
  expect(menu(params).map((item) => item.label)).toEqual([
    "Cut",
    "Copy",
    "Paste",
    undefined,
    "Select All",
  ]);
  const labels: Record<string, string> = {
    Cut: "Couper",
    Copy: "Copier",
    Paste: "Coller",
    "Select All": "Tout sélectionner",
  };
  state.translate = (message) => labels[message] ?? message;
  expect(menu(params)).toEqual([
    { role: "cut", label: "Couper", enabled: true },
    { role: "copy", label: "Copier", enabled: true },
    { role: "paste", label: "Coller", enabled: true },
    { type: "separator" },
    { role: "selectAll", label: "Tout sélectionner", enabled: true },
  ]);
});

const noSelection = { selectionText: "", isEditable: false, linkURL: "", editFlags };

it("offers Copy Link Address for a link and writes its URL to the clipboard", () => {
  const template = menu({ ...noSelection, linkURL: "https://example.com/docs" });
  expect(template.map((item) => item.label)).toEqual([
    "Copy Link Address",
    undefined,
    "Select All",
  ]);
  template[0]?.click?.({} as never, undefined, {} as never);
  expect(state.clipboard.writeText).toHaveBeenCalledWith("https://example.com/docs");
});

it("omits Copy Link Address off a link", () => {
  expect(menu(noSelection).map((item) => item.label)).toEqual(["Select All"]);
});

it("lists spelling suggestions first and replaces the word with the one clicked", () => {
  const template = menu({ ...noSelection, isEditable: true }, ["receive", "relieve"]);
  expect(template.map((item) => item.label)).toEqual([
    "receive",
    "relieve",
    undefined,
    "Cut",
    "Copy",
    "Paste",
    undefined,
    "Select All",
  ]);
  template[1]?.click?.({} as never, undefined, {} as never);
  expect(contents.replaceMisspelling).toHaveBeenCalledExactlyOnceWith("relieve");
});
