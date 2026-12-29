// @vitest-environment ctrl-dom
import { IMAGE_MARKS_MAX } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createQueryRoot as createRoot } from "../../../lib/query/query-root.test-support";
import { ImageGalleryProvider, MessageImageRow } from "./image-gallery";
import { ImageMarkup } from "./image-markup";

// What the server answers each procedure the editor calls through the app's own client.
const markUp = vi.fn();
const send = vi.fn();
const remove = vi.fn();
const procedures: Record<string, (input: unknown) => unknown> = {
  "/rpc/artifacts/markUp": markUp,
  "/rpc/threads/send": send,
  "/rpc/artifacts/remove": remove,
};
async function server(request: Request | string) {
  // The lightbox downloads the picture it shows.
  if (typeof request === "string")
    return new Response("picture", { headers: { "content-type": "image/png" } });
  const answer = procedures[new URL(request.url).pathname];
  if (!answer) return Response.json({ json: { code: "NOT_FOUND", status: 404 } }, { status: 404 });
  const { json: input } = await request.json();
  try {
    return Response.json({ json: await answer(input) });
  } catch {
    return Response.json({ json: { code: "INTERNAL_SERVER_ERROR", status: 500 } }, { status: 500 });
  }
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const onSent = vi.fn();
const onCancel = vi.fn();

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", server);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <ImageMarkup
        image={{
          artifactId: "photo",
          name: "photo.jpg",
          target: { botId: "bot" },
          threadId: "thread",
          messageId: "message",
        }}
        src="blob:photo"
        onCancel={onCancel}
        onSent={onSent}
      />,
    ),
  );
  showPicture();
});

const overlay = () => document.querySelector<SVGSVGElement>('svg[role="application"]')!;
/** The picture is shown 200 by 100 pixels at the page's top left corner. */
function showPicture(decodes = true) {
  overlay().getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100 }) as DOMRect;
  const picture = overlay().parentElement!.querySelector("img")!;
  Object.defineProperty(picture, "naturalWidth", { value: decodes ? 200 : 0, configurable: true });
  act(() => {
    picture.dispatchEvent(new Event(decodes ? "load" : "error"));
  });
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  markUp.mockReset();
  send.mockReset();
  remove.mockReset();
  onSent.mockReset();
  vi.unstubAllGlobals();
});

function pointer(type: string, x: number, y: number) {
  const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 });
  Object.assign(event, { pointerId: 1 });
  return act(async () => {
    overlay().dispatchEvent(event);
  });
}
// The lightbox draws outside the container, over the page.
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (element) => element.textContent === label || element.getAttribute("aria-label") === label,
  )!;
async function type(label: string, value: string) {
  const field = document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("sends the picture and a marked copy, with each note under its mark's number", async () => {
  markUp.mockResolvedValue({ id: "marked" });
  send.mockResolvedValue({ taskId: "task" });
  await pointer("pointerdown", 20, 10);
  await pointer("pointermove", 60, 30);
  await pointer("pointermove", 100, 50);
  await pointer("pointerup", 100, 50);
  await act(async () => button("Box").click());
  await pointer("pointerdown", 120, 20);
  await pointer("pointermove", 180, 80);
  await pointer("pointerup", 180, 80);
  await act(async () => button("Pin").click());
  await pointer("pointerdown", 50, 90);
  await pointer("pointerup", 50, 90);
  await act(async () => button("Undo").click());
  expect(container.querySelector('[aria-label="Note 3"]')).toBeNull();
  expect(container.querySelector('[aria-label="Mark"]')).not.toBeNull();
  expect(button("Send").disabled).toBe(true);
  await type("Note 2", "make it blue");
  await act(async () => button("Send").click());

  expect(markUp).toHaveBeenCalledWith(
    expect.objectContaining({
      botId: "bot",
      artifactId: "photo",
      marks: [
        {
          kind: "stroke",
          points: [
            [0.1, 0.1],
            [0.3, 0.3],
            [0.5, 0.5],
          ],
        },
        { kind: "box", from: [0.6, 0.2], to: [0.9, 0.8] },
      ],
    }),
  );
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({
      botId: "bot",
      artifactIds: ["photo", "marked"],
      text: "2. make it blue",
      // As every send with pictures does: the bot's model must take them, and the run gets them.
      imageHandling: "confirm",
    }),
  );
  expect(onSent).toHaveBeenCalled();
});

it("sends to the chat the picture is shown in, as a reply to the picture's message", async () => {
  markUp.mockResolvedValue({ id: "marked" });
  send.mockResolvedValue({ taskId: "task" });
  await act(async () => button("Pin").click());
  await pointer("pointerdown", 50, 50);
  await type("Note 1", "remove this");
  await act(async () => button("Send").click());
  // A bot that has since switched between shared and private chats refuses both requests.
  expect(markUp.mock.lastCall?.[0].expectedThreadId).toBe("thread");
  // The reply is what takes a group's markup to the bot that made the picture.
  expect(send.mock.lastCall?.[0]).toMatchObject({
    expectedThreadId: "thread",
    replyToMessageId: "message",
  });
});

it("replies to the message a picture was opened from when an earlier message has it too", async () => {
  markUp.mockResolvedValue({ id: "marked" });
  send.mockResolvedValue({ taskId: "task" });
  URL.createObjectURL = () => "blob:photo";
  URL.revokeObjectURL = () => undefined;
  const picture = {
    artifactId: "photo",
    name: "photo.png",
    mimeType: "image/png",
    target: { botId: "bot" },
    threadId: "thread",
  };
  // The chat's pictures list each one once, under the first message with it.
  await act(async () =>
    root.render(
      <ImageGalleryProvider images={[{ ...picture, messageId: "first" }]}>
        <MessageImageRow images={[{ ...picture, messageId: "again" }]} />
      </ImageGalleryProvider>,
    ),
  );
  await act(async () => button("Show photo.png").click());
  await act(async () => button("Mark up").click());
  showPicture();
  await act(async () => button("Pin").click());
  await pointer("pointerdown", 50, 50);
  await type("Note 1", "remove this");
  await act(async () => button("Send").click());
  expect(send.mock.lastCall?.[0].replyToMessageId).toBe("again");
});

it("takes no mark and offers no Send for a picture the browser could not decode", async () => {
  showPicture(false);
  await act(async () => button("Pin").click());
  await pointer("pointerdown", 50, 50);
  expect(document.querySelector('[aria-label="Note 1"]')).toBeNull();
  expect(button("Send").disabled).toBe(true);
  showPicture();
  await pointer("pointerdown", 50, 50);
  expect(document.querySelector('[aria-label="Note 1"]')).not.toBeNull();
});

it("keeps one marked copy and one message when a send is tried again with the same marks", async () => {
  markUp.mockResolvedValue({ id: "marked" });
  send.mockRejectedValue(new Error("offline"));
  await act(async () => button("Pin").click());
  await pointer("pointerdown", 50, 50);
  await type("Note 1", "remove this");
  await act(async () => button("Send").click());
  await act(async () => button("Send").click());
  expect(markUp).toHaveBeenCalledTimes(2);
  const [first, retry] = markUp.mock.calls.map(([input]) => input.clientNonce);
  expect(retry).toBe(first);
  const [firstSend, retrySend] = send.mock.calls.map(([input]) => input.clientNonce);
  expect(retrySend).toBe(firstSend);
  // Different marks are a different copy.
  await pointer("pointerdown", 20, 20);
  await type("Note 2", "and this");
  await act(async () => button("Send").click());
  expect(markUp.mock.lastCall?.[0].clientNonce).not.toBe(first);
  expect(send.mock.lastCall?.[0].clientNonce).not.toBe(firstSend);
});

it("draws with the finger that started a line and leaves a second finger out of it", async () => {
  markUp.mockResolvedValue({ id: "marked" });
  send.mockResolvedValue({ taskId: "task" });
  const touch = (type: string, x: number, y: number, pointerId: number) =>
    act(async () => {
      const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 });
      Object.assign(event, { pointerId });
      container.querySelector("svg")!.dispatchEvent(event);
    });
  await touch("pointerdown", 20, 90, 1);
  await touch("pointermove", 60, 90, 1);
  await touch("pointerdown", 180, 10, 2);
  await touch("pointermove", 180, 50, 2);
  await touch("pointermove", 100, 90, 1);
  await touch("pointerup", 180, 50, 2);
  await touch("pointerup", 100, 90, 1);
  await type("Note 1", "underline this");
  await act(async () => button("Send").click());
  expect(markUp.mock.lastCall?.[0].marks).toEqual([
    {
      kind: "stroke",
      points: [
        [0.1, 0.9],
        [0.3, 0.9],
        [0.5, 0.9],
      ],
    },
  ]);
});

it("locks the notes while a send is under way, so none is left out of it", async () => {
  const marked = deferred<{ id: string }>();
  markUp.mockReturnValue(marked.promise);
  await act(async () => button("Pin").click());
  await pointer("pointerdown", 50, 50);
  await type("Note 1", "remove this");
  await act(async () => button("Send").click());
  expect(container.querySelector<HTMLInputElement>('[aria-label="Note 1"]')!.disabled).toBe(true);
  send.mockResolvedValue({ taskId: "task" });
  await act(async () => marked.resolve({ id: "marked" }));
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: "1. remove this" }));
});

it("draws marks with strokes that keep their pixel width on the shared view box", async () => {
  await pointer("pointerdown", 20, 10);
  await pointer("pointermove", 100, 50);
  await pointer("pointerup", 100, 50);
  await act(async () => button("Box").click());
  await pointer("pointerdown", 120, 20);
  await pointer("pointermove", 180, 80);
  await pointer("pointerup", 180, 80);
  const shapes = [...container.querySelectorAll("svg polyline, svg rect")];
  expect(shapes).toHaveLength(4);
  for (const shape of shapes)
    expect(shape.getAttribute("vector-effect")).toBe("non-scaling-stroke");
});

it("does not post a markup request whose editor was left while its copy was made", async () => {
  const marked = deferred<{ id: string }>();
  markUp.mockReturnValue(marked.promise);
  await act(async () => button("Pin").click());
  await pointer("pointerdown", 50, 50);
  await type("Note 1", "remove this");
  await act(async () => button("Send").click());
  await act(async () => root.unmount());
  remove.mockResolvedValue({ ok: true });
  await act(async () => marked.resolve({ id: "marked" }));
  expect(send).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledWith({ artifactId: "marked" });
});

it("keeps Cancel off while a send is under way, so a posted request is never cancelled", async () => {
  const sent = deferred<unknown>();
  markUp.mockResolvedValue({ id: "marked" });
  send.mockReturnValue(sent.promise);
  await act(async () => button("Pin").click());
  await pointer("pointerdown", 50, 50);
  await type("Note 1", "remove this");
  await act(async () => button("Send").click());
  expect(button("Cancel").disabled).toBe(true);
  await act(async () => sent.resolve({ taskId: "task" }));
});

it("sends a group note without letting an @name in it wake another member", async () => {
  await act(async () =>
    root.render(
      <ImageMarkup
        image={{ artifactId: "photo", name: "photo.jpg", target: { groupId: "group" } }}
        src="blob:photo"
        onCancel={onCancel}
        onSent={onSent}
      />,
    ),
  );
  showPicture();
  markUp.mockResolvedValue({ id: "marked" });
  send.mockResolvedValue({ taskId: "task" });
  await act(async () => button("Pin").click());
  await pointer("pointerdown", 50, 50);
  await type("Note 1", "ask @everyone");
  await act(async () => button("Send").click());
  const { text } = send.mock.lastCall![0];
  expect(text).not.toContain("@everyone");
  expect(text.replaceAll("\u200b", "")).toBe("1. ask @everyone");
});

it("drops a pin with the keyboard at the spot the arrow keys moved to", async () => {
  const key = (name: string) =>
    act(async () => {
      overlay().dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));
    });
  await key("ArrowRight");
  await key("ArrowDown");
  await key("Enter");
  expect(container.querySelector('[aria-label="Note 1"]')).not.toBeNull();
  markUp.mockResolvedValue({ id: "marked" });
  send.mockResolvedValue({ taskId: "task" });
  await type("Note 1", "move this");
  await act(async () => button("Send").click());
  const [point] = markUp.mock.lastCall![0].marks[0].at;
  expect(point).toBeCloseTo(0.55);
});

it("keeps the last slot for the stroke in progress when Enter is pressed", async () => {
  const pin = () =>
    act(async () => {
      overlay().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
  for (let i = 1; i < IMAGE_MARKS_MAX; i++) await pin();
  await pointer("pointerdown", 10, 10);
  await pointer("pointermove", 80, 60);
  await pin();
  await pointer("pointerup", 80, 60);
  expect(container.querySelectorAll('input[aria-label^="Note "]')).toHaveLength(IMAGE_MARKS_MAX);
  expect(overlay().querySelector("polyline")).not.toBeNull();
});
