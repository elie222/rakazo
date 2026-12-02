// @vitest-environment jsdom
import { REPLY_QUOTE_COMMENT_MAX_LENGTH } from "@rakazo/contracts";
import { lightTokens } from "@rakazo/ui-tokens";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { imageArtifactUri } from "../../lib/artifacts/artifact-open";
import { ReplyLine } from "../thread/reply-line";
import { TimeSeparator } from "../thread/time-separator";
import { ComposerReplyPreview } from "./composer-reply-preview";

vi.mock("../../lib/artifacts/artifact-open", () => ({ imageArtifactUri: vi.fn() }));
vi.mock("../../lib/appearance/appearance", () => ({ mobileTokens: () => lightTokens }));
vi.mock("../native/native-symbol", () => ({
  NativeSymbol: ({ ios, color, size }: { ios: string; color: string; size: number }) =>
    createElement("i", { "data-symbol": ios, "data-color": color, "data-size": size }),
}));
type EditorProps = {
  value?: string;
  maxLength?: number;
  placeholder?: string;
  onChangeText?: (value: string) => void;
  onBlur?: () => void;
  onSubmitEditing?: () => void;
};
const editors = vi.hoisted(() => [] as EditorProps[]);
vi.mock("react-native", () => ({
  TextInput: (props: EditorProps) => {
    editors.push(props);
    return createElement("input", { readOnly: true, value: props.value });
  },
  View: ({ children }: { children?: ReactNode }) => createElement("div", {}, children),
  Image: ({ source, resizeMode }: { source: { uri: string }; resizeMode: string }) =>
    createElement("img", { src: source.uri, "data-resize": resizeMode }),
  Pressable: ({
    children,
    onPress,
    accessibilityRole,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityRole?: string;
  }) =>
    createElement(
      "button",
      { type: "button", onClick: onPress, role: accessibilityRole },
      children,
    ),
  Text: ({
    children,
    onPress,
    accessibilityRole,
    selectable,
    numberOfLines,
    style,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityRole?: string;
    selectable?: boolean;
    numberOfLines?: number;
    style?: { color?: string };
  }) =>
    createElement(
      "span",
      {
        onClick: onPress,
        role: accessibilityRole,
        "data-selectable": selectable,
        "data-number-of-lines": numberOfLines,
        "data-color": style?.color,
      },
      children,
    ),
}));
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  editors.length = 0;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
it("reads a nonselectable date heading", () => {
  act(() => root.render(<TimeSeparator createdAt={new Date(2026, 9, 8, 14, 20).toISOString()} />));
  expect(container.textContent).toContain("2:20 PM");
  expect(container.firstElementChild?.getAttribute("role")).toBe("header");
  expect(container.firstElementChild?.getAttribute("data-selectable")).toBe("false");
  // A timestamp separator is tertiary text.
  expect(container.firstElementChild?.getAttribute("data-color")).toBe(lightTokens.faintForeground);
});
it("navigates to the authoritative reply target and hides subsequent lines", () => {
  const onJump = vi.fn();
  act(() =>
    root.render(
      <ReplyLine
        targetId="parent"
        preview={{ role: "bot", text: "First\nSecond" }}
        author="Helper"
        onJump={onJump}
      />,
    ),
  );
  expect(container.textContent).toBe("Helper: First");
  expect(container.textContent).not.toContain("↩");
  const symbol = container.querySelector("i")!;
  expect(symbol.getAttribute("data-symbol")).toBe("arrowshape.turn.up.left");
  expect(symbol.getAttribute("data-color")).toBe(lightTokens.mutedForeground);
  expect(symbol.getAttribute("data-size")).toBe("12");
  expect(container.firstElementChild?.getAttribute("role")).toBe("button");
  act(() => (container.firstElementChild as HTMLElement).click());
  expect(onJump).toHaveBeenCalledWith("parent");
});
it("exposes deleted targets as static text", () => {
  const onJump = vi.fn();
  act(() =>
    root.render(<ReplyLine quote="Old text" preview={null} author="Helper" onJump={onJump} />),
  );
  expect(container.textContent).toBe("Original message unavailable");
  expect(container.querySelector("i")).toBeNull();
  expect(container.firstElementChild?.getAttribute("role")).toBe("text");
  act(() => (container.firstElementChild as HTMLElement).click());
  expect(onJump).not.toHaveBeenCalled();
});

it("keeps the composer reply author on one line without shortening its text", () => {
  const author = "The Coordinating Teammate for Product Research and Daily Release Planning";
  const quote = "Selected excerpt";
  act(() =>
    root.render(<ComposerReplyPreview author={author} quote={quote} text="Full original reply" />),
  );
  const lines = [...container.querySelectorAll("span")];
  expect(
    lines.map((line) => [line.textContent, line.getAttribute("data-number-of-lines")]),
  ).toEqual([
    [author, "1"],
    [quote, "1"],
  ]);
});

const photo = { kind: "image" as const, artifactId: "photo", mimeType: "image/png", name: "" };
it.each([
  [photo, "", "Photo", true],
  [photo, "Caption", "Caption", true],
  [
    { ...photo, kind: "file" as const, name: "notes.txt", mimeType: "text/plain" },
    "",
    "notes.txt",
    false,
  ],
])(
  "renders attachment labels and thumbnails in the quote and composer",
  async (attachment, text, label, image) => {
    vi.mocked(imageArtifactUri).mockResolvedValue("file:///photo.png");
    await act(async () =>
      root.render(
        <ReplyLine
          targetId="parent"
          author="You"
          preview={{ role: "user", text, attachment }}
          threadTarget={{ groupId: "group" }}
        />,
      ),
    );
    expect(container.textContent).toBe(`You: ${label}`);
    expect(container.querySelector("img")?.getAttribute("src") ?? null).toBe(
      image ? "file:///photo.png" : null,
    );
    await act(async () =>
      root.render(
        <ComposerReplyPreview
          author="You"
          text={text}
          attachment={attachment}
          threadTarget={{ botId: "bot" }}
        />,
      ),
    );
    expect(container.textContent).toBe(`You${label}`);
    expect(container.querySelector("img")?.getAttribute("data-resize") ?? null).toBe(
      image ? "cover" : null,
    );
    if (image)
      expect(imageArtifactUri).toHaveBeenCalledWith({ botId: "bot" }, "photo", "image/png");
  },
);
it("fails softly when a reply image cannot be fetched", async () => {
  vi.mocked(imageArtifactUri).mockRejectedValue(new Error("unavailable"));
  await act(async () =>
    root.render(
      <ReplyLine
        targetId="parent"
        author="You"
        preview={{ role: "user", text: "", attachment: photo }}
        threadTarget={{ botId: "bot" }}
      />,
    ),
  );
  expect(container.textContent).toBe("You: Photo");
  expect(container.querySelector("img")).toBeNull();
});
it("shows no quote on a message sent from an open page, but keeps one picked in the chat", () => {
  const card = { role: "bot" as const, text: "Q3 plan", page: true as const };
  act(() => root.render(<ReplyLine targetId="card" preview={card} author="Helper" />));
  expect(container.textContent).toBe("");
  act(() =>
    root.render(<ReplyLine targetId="card" quote="Q3 plan" preview={card} author="Helper" />),
  );
  expect(container.textContent).toBe("Helper: Q3 plan");
});

it("shows the comment on a quote as a dimmer second line under the excerpt", () => {
  act(() =>
    root.render(
      <ComposerReplyPreview
        author="Helper"
        quote="Selected excerpt"
        comment="Only this part"
        text="Full original reply"
      />,
    ),
  );
  const lines = [...container.querySelectorAll("span")];
  expect(
    lines.map((line) => [line.textContent, line.getAttribute("data-number-of-lines")]),
  ).toEqual([
    ["Helper", "1"],
    ["Selected excerpt", "1"],
    ["Only this part", "1"],
  ]);
  expect(lines[1]!.getAttribute("data-color")).toBe(lightTokens.foreground);
  expect(lines[2]!.getAttribute("data-color")).toBe(lightTokens.mutedForeground);
  expect(container.querySelector('i[data-symbol="text.quote"]')).not.toBeNull();
});

it("edits the comment by tapping the quote, capped here", () => {
  const onEditComment = vi.fn();
  act(() =>
    root.render(
      <ComposerReplyPreview
        author="Helper"
        quote="Selected excerpt"
        comment="Only this part"
        text="Full original reply"
        onEditComment={onEditComment}
      />,
    ),
  );
  expect(editors).toHaveLength(0);
  act(() => container.querySelector<HTMLButtonElement>("button")!.click());
  const editor = () => editors.at(-1)!;
  expect(editor().value).toBe("Only this part");
  expect(editor().maxLength).toBe(REPLY_QUOTE_COMMENT_MAX_LENGTH);
  act(() => editor().onChangeText?.("Another part"));
  act(() => editor().onSubmitEditing?.());
  // The keyboard's Done also blurs the field; closing it hands nothing over again.
  act(() => editor().onBlur?.());
  expect(onEditComment).toHaveBeenCalledTimes(1);
  expect(onEditComment).toHaveBeenCalledWith("Another part");
  // Back to the line, no field.
  const before = editors.length;
  act(() => root.render(<div />));
  expect(editors.length).toBe(before);
});

it("hands the comment over as it is typed, so Send without closing the field sends it", () => {
  const onEditComment = vi.fn();
  act(() =>
    root.render(
      <ComposerReplyPreview
        author="Helper"
        quote="Selected excerpt"
        comment="Only this part"
        text="Full original reply"
        onEditComment={onEditComment}
      />,
    ),
  );
  act(() => container.querySelector<HTMLButtonElement>("button")!.click());
  act(() => editors.at(-1)!.onChangeText?.("Another part"));
  expect(onEditComment).toHaveBeenLastCalledWith("Another part");
});

it("does not offer a comment on a plain reply", () => {
  act(() =>
    root.render(
      <ComposerReplyPreview author="Helper" text="Full original reply" onEditComment={vi.fn()} />,
    ),
  );
  expect(container.querySelector("button")).toBeNull();
});

it("shows each further quote with its own comment under it", () => {
  const onJump = vi.fn();
  act(() =>
    root.render(
      <ReplyLine
        targetId="parent"
        quote="First"
        comment="One"
        extraQuotes={[
          { messageId: "m2", role: "bot", text: "Second", comment: "Two" },
          { messageId: "m3", role: "user", text: "Third" },
        ]}
        preview={{ role: "bot", text: "First" }}
        author="Helper"
        onJump={onJump}
      />,
    ),
  );
  expect([...container.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
    "Helper: First",
    "Second",
    "Third",
  ]);
  expect(container.textContent).toBe("Helper: FirstOneSecondTwoThird");
  act(() => container.querySelectorAll("button")[1]!.click());
  expect(onJump).toHaveBeenCalledWith("m2");
});

it("keeps the further quotes when the first quoted message was deleted", () => {
  const onJump = vi.fn();
  // Deleting the source clears the link and its preview; the saved quotes stay on the reply.
  act(() =>
    root.render(
      <ReplyLine
        quote="First"
        comment="One"
        extraQuotes={[{ messageId: "m2", role: "bot", text: "Second", comment: "Two" }]}
        preview={null}
        author="Helper"
        onJump={onJump}
      />,
    ),
  );
  expect(container.textContent).toBe("Original message unavailableOneSecondTwo");
  expect(
    [...container.querySelectorAll('[role="button"]')].map((line) => line.textContent),
  ).toEqual(["Second"]);
  act(() => (container.querySelector('[role="button"]') as HTMLElement).click());
  expect(onJump).toHaveBeenCalledWith("m2");
});
