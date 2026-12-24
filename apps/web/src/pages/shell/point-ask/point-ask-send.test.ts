import type { RakazoDesktopPointAskState } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { expect, it, vi } from "vitest";
import { pointSendInput, pointStateFeed } from "./point-ask-send";

const source = { app: "Maps", role: "region", label: "Maps" } as const;
const crop = "data:image/png;base64,AA==";
const picked = (keys: string[]) =>
  ({
    session: 4,
    phase: "composing",
    botId: "bot",
    sources: keys.map((key) => ({ key, source, crop })),
  }) satisfies RakazoDesktopPointAskState;

function sender(fail?: number, replayed = 0) {
  let count = 0;
  const upload = vi.fn(async () => {
    if (++count === fail) throw new Error("offline");
    return { id: `artifact-${count}`, ...(count <= replayed && { replayed: true }) };
  });
  const remove = vi.fn(async () => {});
  const send = (keys: string[], live: () => boolean) =>
    pointSendInput(picked(keys), "bot", "thread", null, live, { upload, remove } as never);
  return { upload, remove, send };
}

it("removes the only crop when the chat changed while it was uploading", async () => {
  const { upload, remove, send } = sender();
  expect(await send(["a"], () => !upload.mock.calls.length)).toBeUndefined();
  expect(remove.mock.calls).toEqual([[{ artifactId: "artifact-1" }]]);
});

it("removes the crops already uploaded when a later upload fails", async () => {
  const { remove, send } = sender(2);
  await expect(send(["a", "b", "c"], () => true)).rejects.toThrow("offline");
  expect(remove.mock.calls).toEqual([[{ artifactId: "artifact-1" }]]);
});

it("sends each crop as its own file and removes none", async () => {
  const { remove, send } = sender();
  expect(await send(["a", "b"], () => true)).toEqual([
    { ...source, imageArtifactId: "artifact-1" },
    { ...source, imageArtifactId: "artifact-2" },
  ]);
  expect(remove).not.toHaveBeenCalled();
});

it("keeps a crop a committed send already holds when a retry fails on a later crop", async () => {
  const { remove, send } = sender(3, 1);
  await expect(send(["a", "b", "c"], () => true)).rejects.toThrow("offline");
  expect(remove.mock.calls).toEqual([[{ artifactId: "artifact-2" }]]);
});

it("keeps a replayed crop when the chat changed during the retry", async () => {
  const { upload, remove, send } = sender(undefined, 1);
  expect(await send(["a"], () => !upload.mock.calls.length)).toBeUndefined();
  expect(remove).not.toHaveBeenCalled();
});

it.each(["push", "focus"])("ignores a composing read after a newer %s update", async (via) => {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", new EventTarget());
  const initial = picked(["a"]);
  const latest = { current: initial as RakazoDesktopPointAskState };
  const panel: RakazoDesktopPointAskState = { ...initial, phase: "panel", sources: [] };
  const read = deferred<RakazoDesktopPointAskState>();
  const onState = vi.fn((_listener: (state: RakazoDesktopPointAskState) => void) => () => {});
  const state = vi.fn(async () => panel).mockReturnValueOnce(read.promise);
  const bridge = { state, onState, sent: async () => {} };
  const render = vi.fn();
  const stop = pointStateFeed({ bridge, latest, initial }, render);
  try {
    if (via === "push") onState.mock.calls[0]![0](panel);
    else window.dispatchEvent(new Event("focus"));
    read.resolve(initial);
    await read.promise;
    expect(latest.current).toEqual(panel);
    expect(render).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    vi.unstubAllGlobals();
  }
});
