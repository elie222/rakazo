import { describe, expect, it, vi } from "vitest";
import { ClientError } from "../primitives/client-error.js";
import { createPageLists } from "./page-lists.js";

const ask = (id: string, action: object) => ({
  type: "rakazo-page:list",
  id,
  source: "deals",
  ...action,
});
const remove = { change: { kind: "delete", recordId: "r1" } };

function setup(over: Partial<Parameters<typeof createPageLists>[0]> = {}) {
  const read = vi.fn(async () => ({
    name: "Deals",
    fields: [],
    records: [],
    nextCursor: null,
    can: [],
  }));
  const write = vi.fn(async () => ({ record: null }));
  const answers: object[] = [];
  const lists = createPageLists({ read, write, ...over });
  const send = (message: object, acted = false) =>
    lists.receive(message, acted, (answer) => answers.push(answer));
  return { read, write, answers, lists, send };
}

describe("page lists", () => {
  it("reads at once but changes nothing until the person has used the page", async () => {
    const { read, write, answers, send } = setup();
    expect(send(ask("1", { read: { cursor: "next" } }))).toBe(true);
    expect(read).toHaveBeenCalledWith({ sourceId: "deals", cursor: "next" });
    send(ask("2", remove));
    expect(write).not.toHaveBeenCalled();
    send(ask("3", remove), true);
    // A change that follows from the same use of the page, such as a second linked record.
    send(ask("4", remove));
    expect(write).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(answers).toHaveLength(4));
    expect(answers).toContainEqual(expect.objectContaining({ id: "2", ok: false }));
    expect(answers).toContainEqual(expect.objectContaining({ id: "4", ok: true }));
  });

  it("draws a map only within bounds, and only for a host that can", async () => {
    const view = { lat: 1, lng: 2, zoom: 12, width: 640, height: 360, theme: "light" };
    const ask = (over = {}) => ({ type: "rakazo-page:map", id: "m", view: { ...view, ...over } });
    const draw = vi.fn(async () => ({ image: "data:,", attribution: "Fake" }));
    const { answers, send } = setup({ draw });
    send(ask({ width: 4000 }));
    send(ask());
    expect(draw).toHaveBeenCalledExactlyOnceWith(view);
    await vi.waitFor(() => expect(answers).toEqual([expect.objectContaining({ image: "data:," })]));
    expect(setup().send(ask())).toBe(false);
  });

  it("ignores other messages and requests that name anything but a source", () => {
    const { read, send } = setup();
    expect(send({ type: "rakazo-page:copy", id: "1", text: "x" })).toBe(false);
    expect(send(ask("1", { read: { pageId: "other" } }))).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it("passes on a refusal written for people and nothing technical", async () => {
    const write = vi
      .fn()
      .mockRejectedValueOnce(new ClientError("BAD_REQUEST", '"Amount" must be a number'))
      .mockRejectedValueOnce(new Error("TypeError: x is not a function"));
    const { answers, send } = setup({ write });
    send(ask("1", remove), true);
    send(ask("2", remove), true);
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    expect(answers).toMatchObject([
      { id: "1", error: '"Amount" must be a number' },
      { id: "2", error: "failed" },
    ]);
  });

  it("follows changes only while the page is on screen", async () => {
    let show: (visible: boolean) => void = () => {};
    const signals: AbortSignal[] = [];
    const { answers, lists, send } = setup({
      follow: async (signal) => {
        signals.push(signal);
        return (async function* () {
          yield { type: "tick" };
          await new Promise((resolve) => signal.addEventListener("abort", resolve));
        })();
      },
      visible: {
        now: () => true,
        watch: (listener) => {
          show = listener;
          return () => {};
        },
      },
    });
    send(ask("1", { read: {} }));
    const changed = { type: "rakazo-page:lists-changed" };
    await vi.waitFor(() => expect(answers).toContainEqual(changed));
    show(false);
    expect(signals[0]?.aborted).toBe(true);
    show(true);
    await vi.waitFor(() =>
      expect(answers.filter((item) => "ok" in item === false)).toHaveLength(2),
    );
    lists.stop();
    expect(signals[1]?.aborted).toBe(true);
  });
});
