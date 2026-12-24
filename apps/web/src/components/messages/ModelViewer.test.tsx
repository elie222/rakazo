// @vitest-environment jsdom
import { deferred } from "@rakazo/core/test-async";

import { act } from "react";
import { Box3, Vector3 } from "three";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createQueryRoot as createRoot } from "../../lib/query/query-root.test-support";

const openModelView = vi.hoisted(() => vi.fn());
// Drawing needs a graphics card, which tests do not have.
vi.mock("./model-view", () => ({ openModelView }));

import { ModelViewer } from "./ModelViewer";

const view = {
  canvas: document.createElement("canvas"),
  bounds: new Box3(new Vector3(0, 0, 0), new Vector3(10, 10, 34)),
  format: (value: number) => value.toFixed(2),
  setCut: vi.fn(),
  hit: vi.fn(),
  follow: vi.fn(() => () => {}),
  picture: vi.fn(async () => new Blob(["picture"])),
  dispose: vi.fn(),
};
const upload = vi.fn();
const send = vi.fn();
const onSent = vi.fn();
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (request: Request | string) => {
    if (typeof request === "string") {
      upload(Object.fromEntries(new URL(request, "https://app.example").searchParams));
      return Response.json({ id: "picture" });
    }
    const { json } = await request.json();
    if (send(json) === "fail") return Response.json({ json: {} }, { status: 500 });
    return Response.json({ json: { taskId: "task" } });
  });
  openModelView.mockResolvedValue(view);
  view.hit.mockReturnValue(new Vector3(1, 2, 17));
  container = document.createElement("div");
  document.body.append(container, view.canvas);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
  send.mockReset();
  vi.unstubAllGlobals();
});

const source = {
  target: { groupId: "group" },
  artifactId: "model",
  name: "box.stl",
  threadId: "thread",
  messageId: "message",
};
const bytes = new Uint8Array([1]);
const show = (props: { source?: typeof source }) =>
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

it("sends the pin with its place and cut, and repeats a failed send without posting twice", async () => {
  await show({ source });
  await press("Cross-section");
  expect(view.setCut).toHaveBeenLastCalledWith({ axis: 2, at: 17, above: false });
  await clickModel(20);
  expect(note()).toBeNull();
  await clickModel();
  await write("Ask @all here");
  await clickModel();
  expect(note()!.value).toBe("Ask @all here");
  send.mockReturnValueOnce("fail");
  await press("Send");
  expect(onSent).not.toHaveBeenCalled();
  await press("Send");

  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({
      groupId: "group",
      artifactIds: ["model", "picture"],
      replyToMessageId: "message",
      text: "1. Ask @\u200ball here (X 1.00, Y 2.00, Z 17.00, Z ≤ 17.00)",
    }),
  );
  expect(send.mock.calls[0]![0].clientNonce).toBe(send.mock.calls[1]![0].clientNonce);
  expect(upload.mock.calls[0]).toEqual(upload.mock.calls[1]);
  expect(onSent).toHaveBeenCalledOnce();
});

it("places no pin where there is no chat to send it to", async () => {
  await show({});
  await clickModel();
  expect(note()).toBeNull();
});

it("says so when a model cannot be opened", async () => {
  openModelView.mockRejectedValue(new Error("broken"));
  await show({ source });
  expect(container.textContent).toContain("Could not open this model. Download it to view it.");
});

it("throws away a model that finishes opening after the viewer closed", async () => {
  const opening = deferred<typeof view>();
  openModelView.mockReturnValue(opening.promise);
  await show({ source });
  await act(async () => root.render(null));
  await act(async () => opening.resolve(view));
  expect(view.dispose).toHaveBeenCalledOnce();
});
