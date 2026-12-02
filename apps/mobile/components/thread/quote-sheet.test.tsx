// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MobileMessage } from "../../lib/api/mobile-types";

type FieldProps = {
  accessibilityLabel?: string;
  value?: string;
  maxLength?: number;
  onChangeText?: (value: string) => void;
  onSelectionChange?: (event: {
    nativeEvent: { selection: { start: number; end: number } };
  }) => void;
};
const fields = vi.hoisted(() => [] as FieldProps[]);

vi.mock("react-native", () => ({
  Modal: ({ children }: { children?: unknown }) => <div>{children as never}</div>,
  ScrollView: ({ children }: { children?: unknown }) => <div>{children as never}</div>,
  TextInput: (props: FieldProps) => {
    fields.push(props);
    return <input readOnly value={props.value} />;
  },
  View: "div",
}));
vi.mock("../../lib/layout/side-insets", () => ({ useSheetPadding: () => ({}) }));
vi.mock("../../lib/native/native", () => ({
  useMobileTokens: () => ({ background: "#000", foreground: "#fff", mutedForeground: "#999" }),
}));
vi.mock("../native/sheet-bar", () => ({
  SheetBar: ({ leading, trailing }: { leading?: unknown; trailing?: unknown }) => (
    <div>
      {leading as never}
      {trailing as never}
    </div>
  ),
  SheetBarClose: () => null,
  SheetBarConfirm: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button type="button" aria-label={label} onClick={onPress} />
  ),
}));

const { QuoteSheet } = await import("./quote-sheet");

const message = {
  id: "m1",
  role: "bot",
  blocks: [{ kind: "text", text: "Ship it on Friday" }],
} as unknown as MobileMessage;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const onQuote = vi.fn();

/** The latest props of the field with this label, or of the first selectable text. */
function field(label?: string) {
  const latest = fields.filter((props) =>
    label ? props.accessibilityLabel === label : !props.accessibilityLabel,
  );
  return latest.at(-1)!;
}
const commentField = () => field("Add an optional comment…");
function selectWord() {
  act(() => field().onSelectionChange?.({ nativeEvent: { selection: { start: 0, end: 4 } } }));
}
const quote = () => container.querySelector<HTMLButtonElement>('button[aria-label="Quote"]')!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fields.length = 0;
  onQuote.mockClear();
  container = document.createElement("div");
  root = createRoot(container);
  act(() => root.render(<QuoteSheet message={message} onCancel={() => {}} onQuote={onQuote} />));
});
afterEach(() => act(() => root.unmount()));

it("quotes the selection with no comment when the field is skipped", () => {
  selectWord();
  act(() => quote().click());
  expect(onQuote).toHaveBeenCalledWith("Ship", "");
});

it("hands the typed comment along with the excerpt", () => {
  selectWord();
  act(() => commentField().onChangeText?.("  by then  "));
  act(() => quote().click());
  expect(onQuote).toHaveBeenCalledWith("Ship", "  by then  ");
});
