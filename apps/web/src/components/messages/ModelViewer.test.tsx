// @vitest-environment jsdom
import type { ImageMarkupSource } from "@rakazo/chat-ui/image-markup";
import { deferred } from "@rakazo/core/test-async";
import { act } from "react";
import { Box3, Vector3 } from "three";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createQueryRoot as createRoot } from "../../lib/query/query-root.test-support";

const openModelView = vi.hoisted(() => vi.fn());
// Drawing needs a graphics card, which tests do not have.
vi.mock("./model-view", () => ({ openModelView }));

import { ModelViewer, placeNote } from "./ModelViewer";
import { ModelTooLargeError } from "./model-file";

let redraw = () => {};
const view = {
  canvas: document.createElement("canvas"),
  bounds: new Box3(new Vector3(0, 0, 0), new Vector3(10, 10, 34)),
  format: (value: number) => value.toFixed(2),
  setCut: vi.fn(() => redraw()),
  hit: vi.fn(),
  follow: vi.fn((_point: Vector3, moved: (x: number, y: number, cutAway: boolean) => void) => {
    redraw = () => moved(1, 1, false);
    redraw();
    return () => {};
  }),
  picture: vi.fn(async () => new Blob(["picture"])),
  dispose: vi.fn(),
};
const upload = vi.fn();
const remove = vi.fn();
const send = vi.fn();
const onSent = vi.fn();
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (request: Request | string, init?: RequestInit) => {
    if (typeof request === "string") {
      const { clientNonce } = Object.fromEntries(
        new URL(request, "https://app.example").searchParams,
      );
      await upload(clientNonce, new Headers(init?.headers).get("x-rakazo-file-name"));
      const sent = upload.mock.calls.map(([nonce]) => nonce);
      const first = sent.indexOf(clientNonce);
      return Response.json({ id: `picture-${first + 1}`, replayed: first < sent.length - 1 });
    }
    const { json } = await request.json();
    if (request.url.endsWith("/artifacts/remove")) {
      remove(json.artifactId);
      return Response.json({ json: { ok: true } });
    }
    const failure = send(json);
    if (failure) return Response.json({ json: failure }, { status: failure.status });
    return Response.json({ json: { taskId: "task" } });
  });
  openModelView.mockResolvedValue(view);
  view.hit.mockReset().mockImplementation(() => new Vector3(1, 2, 17));
  container = document.createElement("div");
  document.body.append(container, view.canvas);
  root = createRoot(container);
});
afterEach(() => {
  redraw = () => {};
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
  send.mockReset();
  vi.unstubAllGlobals();
});
const enter = () =>
  act(async () => {
    view.canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
  });

const source = {
  target: { groupId: "group" },
  artifactId: "model",
  threadId: "thread",
  messageId: "message",
};
const bytes = new Uint8Array([1]);
const show = (props: { source?: ImageMarkupSource }) =>
  act(async () =>
    root.render(<ModelViewer bytes={bytes} mimeType="model/stl" onSent={onSent} {...props} />),
  );
const press = (label: string) =>
  act(async () => container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!.click());
const clickModel = (movedBy = 0) =>
  act(async () => {
    view.canvas.dispatchEvent(new MouseEvent("pointerdown", { clientX: 5, clientY: 5 }));
    view.canvas.dispatchEvent(new MouseEvent("click", { clientX: 5 + movedBy, clientY: 5 }));
  });
const note = () => container.querySelector<HTMLInputElement>('[aria-label="Note"]');
const write = (value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(note(), value);
    note()!.dispatchEvent(new Event("input", { bubbles: true }));
  });

const lost = { defined: false, code: "INTERNAL_SERVER_ERROR", status: 500, message: "" };
it("sends the pin with its place and cut, and a failed send again with the same picture", async () => {
  await show({ source });
  await press("Cross-section");
  expect(view.setCut).toHaveBeenLastCalledWith({ axis: 2, at: 17, above: false });
  await clickModel(20);
  expect(note()).toBeNull();
  await clickModel();
  await write("Ask @all here");
  await clickModel();
  expect(note()!.value).toBe("Ask @all here");
  send.mockReturnValueOnce(lost);
  await press("Send");
  expect(onSent).not.toHaveBeenCalled();
  expect(container.querySelector('[role="alert"]')!.textContent).toBe("Could not send");
  await press("Send");

  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({
      groupId: "group",
      artifactIds: ["model", "picture-1"],
      replyToMessageId: "message",
      text: "1. Ask @\u200ball here (pin at X 1.00, Y 2.00, Z 17.00; cut Z ≤ 17.00)",
    }),
  );
  expect(send.mock.calls[0]![0].clientNonce).toBe(send.mock.calls[1]![0].clientNonce);
  expect(remove).not.toHaveBeenCalled();
  expect(onSent).toHaveBeenCalledOnce();
});

it.each([
  { change: "a turned view", make: () => act(async () => redraw()) },
  { change: "a moved cut", make: () => press("Cross-section") },
  { change: "a moved pin", make: () => clickModel() },
  { change: "a new note", make: () => write("Thinner here") },
])("stores a new picture for a send tried again with $change", async ({ make }) => {
  await show({ source });
  await clickModel();
  await write("Thicker here");
  send.mockReturnValueOnce(lost);
  await press("Send");
  await make();
  await press("Send");
  const [first, second] = upload.mock.calls;
  expect(second![0]).not.toBe(first![0]);
  expect(second![1]).not.toBe(first![1]);
});

it.each([
  { change: "a turned view", make: () => act(async () => redraw()) },
  { change: "a moved cut", make: () => press("Cross-section") },
])("sends a new message when tried again with $change", async ({ make }) => {
  await show({ source });
  await clickModel();
  await write("Thicker here");
  send.mockReturnValueOnce(lost);
  await press("Send");
  await make();
  await press("Send");
  const [first, second] = send.mock.calls;
  expect(second![0].clientNonce).not.toBe(first![0].clientNonce);
  expect(second![0].artifactIds).toEqual(["model", "picture-2"]);
});

const sendAsFile = () =>
  [...container.querySelectorAll("button")].find((one) => one.textContent === "Send as file");
it("offers to send the pin as a file only when the model cannot read pictures", async () => {
  await show({ source });
  await clickModel();
  await write("Thicker here");
  send.mockReturnValueOnce(lost);
  await press("Send");
  expect(sendAsFile()).toBeUndefined();
  send.mockReturnValueOnce({
    defined: false,
    code: "CONFLICT",
    status: 409,
    message: "Image input is not configured for this model.",
    data: { reason: "model_image_input_unsupported" },
  });
  await press("Send");
  expect(container.textContent).toContain("Image input is not configured for this model.");
  await act(async () => sendAsFile()!.click());
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ imageHandling: "file", artifactIds: ["model", "picture-1"] }),
  );
  expect(onSent).toHaveBeenCalledOnce();
});

it("hides the pin while the cut takes its spot away, and brings the note back", async () => {
  await show({ source });
  await clickModel();
  await write("Thicker here");
  const [, moved] = view.follow.mock.lastCall!;
  await act(async () => moved(1, 1, true));
  expect(note()!.closest("[hidden]")).not.toBeNull();
  await act(async () => moved(1, 1, false));
  expect(note()!.closest("[hidden]")).toBeNull();
  expect(note()!.value).toBe("Thicker here");
});

it.each([
  { which: "removes a new picture", tries: 0, removed: 1 },
  { which: "keeps a picture an earlier try may have posted", tries: 1, removed: 0 },
])("$which when the viewer closes before the message goes out", async ({ tries, removed }) => {
  await show({ source });
  await clickModel();
  await write("Thicker here");
  if (tries) {
    send.mockReturnValueOnce(lost);
    await press("Send");
  }
  const storing = deferred<void>();
  upload.mockReturnValueOnce(storing.promise);
  await press("Send");
  await act(async () => root.render(null));
  await act(async () => storing.resolve());
  expect(send).toHaveBeenCalledTimes(tries);
  expect(remove).toHaveBeenCalledTimes(removed);
});

it.each([
  { where: "below its pin", pin: [100, 100], width: 1200, left: 100, top: 116 },
  { where: "above a pin at the bottom", pin: [100, 590], width: 1200, left: 100, top: 526 },
  { where: "beside the cut panel", pin: [1000, 500], width: 1200, left: 604, top: 516 },
  { where: "above the cut panel on a phone", pin: [300, 500], width: 390, left: 94, top: 372 },
])("puts the note $where", ({ pin, width, left, top }) => {
  const frame = { clientWidth: width, clientHeight: 600 };
  const box = { offsetWidth: 288, offsetHeight: 48 };
  const controls = { offsetLeft: width - 300, offsetTop: 428, parentElement: frame };
  expect(
    placeNote({ x: pin[0]!, y: pin[1]! }, box as HTMLElement, controls as unknown as HTMLElement),
  ).toEqual({ left, top });
});

it("pins the middle with Enter, but leaves a pin with a written note where it is", async () => {
  await show({ source });
  await enter();
  expect(view.hit).toHaveBeenCalledOnce();
  await write("Thicker here");
  await enter();
  expect(view.hit).toHaveBeenCalledOnce();
});

it("puts an unused pin away with a click beside the model, but never a written note", async () => {
  await show({ source });
  await clickModel();
  view.hit.mockReturnValue(null);
  await enter();
  expect(note()).not.toBeNull();
  await clickModel();
  expect(note()).toBeNull();
  view.hit.mockReturnValue(new Vector3(1, 2, 17));
  await clickModel();
  await write("Thicker here");
  view.hit.mockReturnValue(null);
  await clickModel();
  expect(note()!.value).toBe("Thicker here");
});

it("leaves the note for the model with Escape, putting an unused pin away", async () => {
  const closeViewer = vi.fn();
  document.addEventListener("keydown", closeViewer);
  const pressEscape = (init = {}) =>
    act(async () => {
      note()!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, ...init }),
      );
    });
  view.canvas.tabIndex = 0;
  await show({ source });
  await clickModel();
  await pressEscape({ isComposing: true });
  expect(closeViewer).toHaveBeenCalledOnce();
  await pressEscape();
  expect(note()).toBeNull();
  expect(document.activeElement).toBe(view.canvas);
  await enter();
  await write("Thicker here");
  await pressEscape();
  expect(note()!.value).toBe("Thicker here");
  expect(document.activeElement).toBe(view.canvas);
  expect(closeViewer).toHaveBeenCalledOnce();
  document.removeEventListener("keydown", closeViewer);
});

it("keeps the note under Escape while it is sent and after that failed", async () => {
  await show({ source });
  await clickModel();
  await write("Thicker here");
  const storing = deferred<void>();
  upload.mockReturnValueOnce(storing.promise);
  send.mockReturnValueOnce(lost);
  container.querySelector<HTMLElement>('[aria-label="Send"]')!.focus();
  await press("Send");
  expect(document.activeElement).toBe(note());
  expect(note()!.disabled).toBe(false);
  await act(async () => storing.resolve());
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  expect(document.activeElement).toBe(note());
  expect(note()!.value).toBe("Thicker here");
});

it("keeps a model that fails while it is shown inside the viewer", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  openModelView.mockResolvedValue({
    ...view,
    format: () => {
      throw new RangeError("digits");
    },
  });
  await show({ source });
  expect(container.textContent).toBe("Could not open this model. Download it to view it.");
});

it.each([
  ["where there is no chat to send it to", undefined],
  ["on a message still being written", { ...source, messageId: "progress:run" }],
  ["on a file outside a message", { ...source, messageId: undefined }],
  ["in a side chat", { ...source, target: { botId: "bot", sideThreadId: "side" } }],
])("places no pin %s", async (_, from) => {
  await show({ source: from });
  await clickModel();
  expect(note()).toBeNull();
});

it("says so when a model cannot be opened", async () => {
  openModelView.mockRejectedValue(new Error("broken"));
  await show({ source });
  expect(container.textContent).toContain("Could not open this model. Download it to view it.");
});

it("says so when a model is too large to preview", async () => {
  openModelView.mockRejectedValue(new ModelTooLargeError());
  await show({ source });
  expect(container.textContent).toBe("This model is too large to preview. Download it to view it.");
});

it("throws away a model that finishes opening after the viewer closed", async () => {
  const opening = deferred<typeof view>();
  openModelView.mockReturnValue(opening.promise);
  await show({ source });
  await act(async () => root.render(null));
  await act(async () => opening.resolve(view));
  expect(view.dispose).toHaveBeenCalledOnce();
});
