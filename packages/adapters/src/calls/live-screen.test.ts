import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import type { HostComputerRequest } from "../computers/host/host-computer-protocol.js";
import type { UserDeviceGateway } from "../computers/host/user-device-protocol.js";
import { authorizeLiveScreen, liveScreenSession } from "./live-screen.js";

const actor = {
  userId: "owner",
  spaceId: "space",
  email: "owner@example.com",
  isDeploymentOwner: false,
};

it("requires the caller's private bot, a matching app grant and no block on either screen tool", async () => {
  const { devices } = fixture();
  const device = { deviceId: "laptop", name: "Laptop", platform: "darwin" };
  devices.connected = async () => device;
  devices.pairedSince = async () => new Date(0);
  const target = { app: "Notes", deviceId: device.deviceId };
  const rules: { effect: string; matchKind: string; matchValue: string }[] = [];
  let owner = "owner";
  const prisma = {
    bot: {
      findFirst: async ({ where }: { where: { userId: string; conversationMode: string } }) =>
        where.userId === owner && where.conversationMode === "private" ? { id: "bot" } : null,
    },
    spaceSettingOverride: { findUnique: async () => null },
    userActionApprovalRule: { findMany: async () => rules },
    externalEffect: { findMany: async () => [{ id: "grant", request: { app: "Notes" } }] },
  } as unknown as PrismaClient;
  const check = () => authorizeLiveScreen(prisma, devices, actor, "bot", target);
  expect(await check()).toBe(true);
  target.app = "Mail";
  expect(await check()).toBe(false);
  target.app = "Notes";
  owner = "other";
  expect(await check()).toBe(false);
  owner = "owner";
  rules.push({ effect: "deny", matchKind: "tool", matchValue: "user_computer_act" });
  expect(await check()).toBe(false);
});

function fixture(shareImages = false) {
  const image = vi.fn();
  const requests: HostComputerRequest[] = [];
  const dispatch = deferred<AbortSignal>();
  const finish = deferred<void>();
  const view = {
    app: "Notes",
    tree: "- [1] textfield",
    snapshot: "private-token",
    canWatch: true,
    image: { data: "pixels" },
  };
  const devices: UserDeviceGateway = {
    list: async () => [],
    pairedSince: async () => null,
    connected: async () => null,
    async *request<T>(
      owner: string,
      request: HostComputerRequest,
      signal: AbortSignal,
      id?: string,
    ) {
      expect([owner, id]).toEqual(["owner", "laptop"]);
      requests.push(request);
      if (request.method === "screenObserve") yield view as T;
      else if (request.method === "screenWatch") {
        yield "/9j/first" as T;
        dispatch.resolve(signal);
        await finish.promise;
        yield "/9j/late" as T;
      } else {
        dispatch.resolve(signal);
        await finish.promise;
        yield { completed: 1, observation: view } as T;
      }
    },
  };
  const controller = new AbortController();
  const context = deferred<string>();
  const authorize = vi.fn(async () => true);
  const refused = vi.fn();
  const highlight = vi.fn();
  const session = liveScreenSession({
    actor,
    devices,
    botId: "bot",
    target: { app: "Notes", deviceId: "laptop", shareImages },
    image,
    signal: controller.signal,
    authorize,
    refused,
    highlight,
    context: context.resolve,
  });
  return {
    devices,
    image,
    view,
    highlight,
    session,
    controller,
    requests,
    dispatch,
    finish,
    context,
    authorize,
    refused,
  };
}

it("only guides to a label from the current view without clicking", async () => {
  const { session, context, highlight, requests } = fixture();
  session.begin();
  await context.promise;
  await session.tool({ kind: "highlight", revision: 1, label: "unknown" });
  await session.tool({ kind: "highlight", revision: 0, label: "textfield" });
  await session.tool({ kind: "highlight", revision: 1, label: "textfield" });
  expect(highlight).toHaveBeenCalledExactlyOnceWith("textfield");
  expect(requests).toHaveLength(1);
});

const click = { kind: "click", element: 1, revision: 1 };

it("prefetches on speech, sends only the tree and dispatches one action per current view", async () => {
  const { session, context, requests, dispatch, finish } = fixture();
  session.begin();
  expect(JSON.parse(await context.promise)).toEqual({
    revision: 1,
    app: "Notes",
    tree: "- [1] textfield",
  });
  await session.tool({ ...click, app: "Other" });
  await session.tool({ ...click, element: 2 });
  await session.tool({ ...click, revision: 0 });
  const action = session.tool(click);
  await dispatch.promise;
  await session.tool(click);
  finish.resolve();
  expect(JSON.parse((await action)!)).toMatchObject({ completed: 1, view: { revision: 2 } });
  await session.tool(click);
  expect(requests).toEqual([
    { method: "screenObserve", botId: "bot", app: "Notes", live: true },
    {
      method: "screenAct",
      botId: "bot",
      app: "Notes",
      snapshot: "private-token",
      actions: [{ kind: "click", element: 1 }],
    },
  ]);
});

it.each(["stop", "interrupt"])(
  "cancels the device and discards its late reply on %s",
  async (reason) => {
    const { session, controller, context, dispatch, finish } = fixture();
    session.begin();
    await context.promise;
    const action = session.tool(click);
    const signal = await dispatch.promise;
    if (reason === "stop") controller.abort();
    else session.begin();
    expect(signal.aborted).toBe(true);
    finish.resolve();
    expect(await action).toBeUndefined();
  },
);

it("rechecks permission after observing and fails closed when revoked", async () => {
  const { session, context, authorize, requests, refused } = fixture();
  session.begin();
  await context.promise;
  authorize.mockResolvedValue(false);
  await session.tool(click);
  expect(requests).toHaveLength(1);
  expect(refused).toHaveBeenCalledOnce();
});

it("shares an in-flight observation and cancels before dispatch if speech changes during authorization", async () => {
  const { session, authorize, requests, controller } = fixture();
  const allowed = deferred<boolean>();
  authorize.mockReturnValue(allowed.promise);
  session.begin();
  const read = session.tool({ kind: "observe" });
  controller.abort();
  allowed.resolve(true);
  expect(await read).toBeUndefined();
  expect(authorize).toHaveBeenCalledOnce();
  expect(requests).toEqual([]);
});

it("only shares frames during a consented, authorized turn", async () => {
  const { session, image, dispatch, finish, authorize, refused, requests } = fixture(true);
  const revoked = deferred<void>();
  refused.mockImplementation(() => revoked.resolve());
  session.begin();
  await dispatch.promise;
  expect(requests[1]).toMatchObject({
    method: "screenWatch",
    snapshot: "private-token",
    app: "Notes",
  });
  authorize.mockResolvedValue(false);
  finish.resolve();
  await revoked.promise;
  expect(image).toHaveBeenCalledExactlyOnceWith("/9j/first");
});

it("previews a unique spoken control even if speech precedes the tree, without acting", async () => {
  const { session, context, highlight, requests, view } = fixture();
  view.tree = '- [1] AXButton "Green"\n- [2] AXButton "Red"\n- [3] AXButton "Red"';
  session.begin();
  session.preview("Where is the gre");
  await context.promise;
  expect(highlight).not.toHaveBeenCalled();
  session.preview("en button?");
  session.preview(" Green");
  expect(highlight).toHaveBeenCalledExactlyOnceWith("Green");
  expect(requests).toHaveLength(1);
});
