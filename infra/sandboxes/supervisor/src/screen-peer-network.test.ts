import type * as NodeHttp from "node:http";
import { PassThrough, Readable } from "node:stream";
import { resolveSupervisorToken } from "@rakazo/core/node/secrets-guard";
import { deferred, flush } from "@rakazo/core/test-async";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  version: vi.fn(),
  getContainer: vi.fn(),
  listContainers: vi.fn(),
  getNetwork: vi.fn(),
  getEvents: vi.fn(),
}));
vi.mock("dockerode", () => ({
  default: class {
    version = mocks.version;
    getContainer = mocks.getContainer;
    listContainers = mocks.listContainers;
    getNetwork = mocks.getNetwork;
    getEvents = mocks.getEvents;
  },
}));
vi.mock("node:http", async (original) => {
  const http = await original<typeof NodeHttp>();
  return {
    ...http,
    default: {
      ...http,
      get: vi.fn((_options, callback) => {
        callback({ statusCode: 200, resume() {} });
        return {
          once() {
            return this;
          },
          destroy() {},
        };
      }),
    },
  };
});

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.version.mockReset();
  vi.stubEnv("HOSTNAME", "supervisor-host");
  vi.stubEnv("SANDBOX_SCREEN_NETWORK", "isolated");
});
afterEach(() => vi.unstubAllEnvs());

function fixture() {
  // The bot network remembers its members, like Docker, so an idempotent rejoin
  // only connects peers that are actually missing.
  const members = new Set<string>();
  const connect = vi.fn(async (options: { Container: string }) => {
    members.add(options.Container);
  });
  const disconnect = vi.fn(async (options: { Container: string }) => {
    if (!members.delete(options.Container)) {
      throw new Error(`container ${options.Container} is not connected to the network`);
    }
  });
  const container = {
    inspect: vi.fn().mockResolvedValue({
      Id: "computer",
      Config: {
        Labels: { "rakazo.managed": "true", "rakazo.botId": "bot", "rakazo.spaceId": "space" },
      },
      HostConfig: { NetworkMode: "rakazo-computer-bot" },
      State: { Running: true },
      NetworkSettings: { Networks: { "rakazo-computer-bot": { IPAddress: "172.28.0.2" } } },
    }),
    exec: vi.fn(async (options: { Cmd: string[] }) => ({
      start: async () => Readable.from(options.Cmd[1] === "-lc" ? ["GEOM 1 1\nIMAGE AQID\n"] : []),
      inspect: async () => ({ ExitCode: 0 }),
    })),
  };
  const supervisor = {
    inspect: vi.fn().mockResolvedValue({
      Id: "supervisor-peer",
      Config: { Labels: { "com.docker.compose.project": "example" } },
    }),
  };
  // Each restart is a new start, which Docker tells apart by StartedAt.
  let starts = 1;
  const networks = (): Record<string, object> => ({
    example_default: {},
    ...(members.has("web-peer") ? { "rakazo-computer-bot": {} } : {}),
  });
  const web = {
    inspect: vi.fn(async () => ({
      Id: "web-peer",
      State: { Running: true, StartedAt: `start-${starts}` },
      NetworkSettings: { Networks: networks() },
    })),
    restart: vi.fn(async () => {
      starts += 1;
    }),
  };
  mocks.getContainer.mockImplementation((id: string) =>
    id === "supervisor-host" ? supervisor : id === "web-peer" ? web : container,
  );
  // Running computers, which Docker lists by their bot label.
  const computers: Array<{ Id: string }> = [];
  mocks.listContainers.mockImplementation(async (options?: { filters?: { label?: string[] } }) =>
    options?.filters?.label?.includes("rakazo.botId") ? computers : [{ Id: "web-peer" }],
  );
  const remove = vi.fn(async () => {});
  mocks.getNetwork.mockReturnValue({
    inspect: vi.fn(async () => ({
      Labels: { "rakazo.computerOwner": "owner", "rakazo.botId": "bot" },
      Containers: Object.fromEntries([...members].map((id) => [id, {}])),
    })),
    connect,
    disconnect,
    remove,
  });
  return { computers, connect, disconnect, members, remove, web };
}

async function observe() {
  const { supervisorApp } = await import("./index.js");
  return supervisorApp.request("/computers/computer/observe", {
    method: "POST",
    headers: {
      authorization: `Bearer ${resolveSupervisorToken(process.env)}`,
      "x-rakazo-bot-id": "bot",
      "x-rakazo-space-id": "space",
      "x-rakazo-screen-id": "writer",
    },
  });
}

async function openScreen() {
  const { supervisorApp } = await import("./index.js");
  return supervisorApp.request("/computers/computer/screen-mode", {
    method: "POST",
    headers: {
      authorization: `Bearer ${resolveSupervisorToken(process.env)}`,
      "content-type": "application/json",
      "x-rakazo-bot-id": "bot",
      "x-rakazo-space-id": "space",
      "x-rakazo-screen-id": "writer",
    },
    body: JSON.stringify({ interactive: false }),
  });
}

describe("isolated screen peer gateway priority through the supervisor route", () => {
  it.each([
    ["1.45", false],
    ["1.47", false],
    ["invalid", false],
    ["1.48", true],
    ["1.55", true],
    ["2.0", true],
  ] as const)(
    "network.connect for Docker API %s includes GwPriority -1 only when supported (%s)",
    async (version, supportsPriority) => {
      const { connect } = fixture();
      mocks.version.mockResolvedValue({ ApiVersion: version });
      const response = await openScreen();
      expect(response.status).toBe(200);
      const payload = (containerId: string) =>
        supportsPriority
          ? { Container: containerId, EndpointConfig: { GwPriority: -1 } }
          : { Container: containerId };
      expect(connect).toHaveBeenCalledTimes(2);
      expect(connect).toHaveBeenCalledWith(payload("supervisor-peer"));
      expect(connect).toHaveBeenCalledWith(payload("web-peer"));
    },
  );

  it("rejoins the computer network on use after the supervisor container is recreated", async () => {
    const { connect, members } = fixture();
    mocks.version.mockResolvedValue({ ApiVersion: "1.45" });
    expect((await openScreen()).status).toBe(200);
    // A recreated supervisor container is a new container: Docker drops it from
    // every network except the Compose one, and the screen registry is gone.
    members.clear();
    vi.resetModules();
    connect.mockClear();
    expect((await observe()).status).toBe(200);
    expect(connect).toHaveBeenCalledWith({ Container: "supervisor-peer" });
    expect(connect).toHaveBeenCalledWith({ Container: "web-peer" });
  });

  it("keeps observing when rejoining the computer network fails", async () => {
    const { connect, members } = fixture();
    members.add("supervisor-peer");
    connect.mockRejectedValueOnce(new Error("peer disappeared before connect"));

    const response = await observe();

    expect(connect).toHaveBeenCalledWith({ Container: "web-peer" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ image: "AQID", width: 1, height: 1 });
  });

  it("keeps opening screens after a failed version lookup and retries discovery later", async () => {
    const { connect, members } = fixture();
    mocks.version
      .mockRejectedValueOnce(new Error("version temporarily unavailable"))
      .mockResolvedValue({ ApiVersion: "1.48" });
    expect((await openScreen()).status).toBe(200);
    expect(connect).toHaveBeenCalledWith({ Container: "web-peer" });
    expect(connect).toHaveBeenCalledWith({ Container: "supervisor-peer" });
    connect.mockClear();
    // Peers left the network, so the next screen has to join them again.
    members.clear();
    expect((await openScreen()).status).toBe(200);
    expect(mocks.version).toHaveBeenCalledTimes(2);
    expect(connect).toHaveBeenCalledWith({
      Container: "web-peer",
      EndpointConfig: { GwPriority: -1 },
    });
    expect(connect).toHaveBeenCalledWith({
      Container: "supervisor-peer",
      EndpointConfig: { GwPriority: -1 },
    });
  });
});

describe("supervisor self-inspection", () => {
  const ownId = "c58500389dae".padEnd(64, "0");
  const hostnameMount = (root: string) =>
    `620 601 259:1 ${root} /etc/hostname rw,relatime - ext4 /dev/vda1 rw`;

  it("finds a recreated supervisor whose HOSTNAME names its removed predecessor", async () => {
    vi.stubEnv("HOSTNAME", "3a5588003cca");
    const supervisor = { inspect: vi.fn().mockResolvedValue({ Id: ownId }) };
    mocks.getContainer.mockImplementation((id: string) => ({
      inspect:
        id === ownId
          ? supervisor.inspect
          : vi.fn().mockRejectedValue(new Error("(HTTP code 404) no such container")),
    }));
    const { inspectSupervisorContainer } = await import("./context.js");

    const info = await inspectSupervisorContainer(() =>
      hostnameMount(`/var/lib/docker/containers/${ownId}/hostname`),
    );

    expect(info?.Id).toBe(ownId);
  });

  it("finds nothing when only other containers' mounts are visible", async () => {
    mocks.getContainer.mockReturnValue({
      inspect: vi.fn().mockRejectedValue(new Error("(HTTP code 404) no such container")),
    });
    const { inspectSupervisorContainer } = await import("./context.js");

    const info = await inspectSupervisorContainer(
      () =>
        `88 25 0:50 / /var/lib/docker/containers/${ownId}/mounts/shm rw - tmpfs shm rw\n` +
        hostnameMount("/etc/hostname").replace(" /etc/hostname rw", " /mnt/hostname rw"),
    );

    expect(info).toBeUndefined();
    expect(mocks.getContainer).toHaveBeenCalledTimes(1);
  });
});

describe("web container started on a computer network", () => {
  const webLabels = ["com.docker.compose.project=example", "com.docker.compose.service=web"];
  const startEvent = `${JSON.stringify({ Action: "start", Actor: { ID: "web-peer" } })}\n`;

  it("leaves the computer network and restarts once", async () => {
    const { disconnect, members, web } = fixture();
    members.add("web-peer");
    const { restartWebPeerOffComputerNetworks } = await import("./networks.js");

    await restartWebPeerOffComputerNetworks("web-peer");
    // The start the restart causes finds only the Compose network.
    await restartWebPeerOffComputerNetworks("web-peer");

    expect(disconnect).toHaveBeenCalledExactlyOnceWith({ Container: "web-peer" });
    expect(web.restart).toHaveBeenCalledTimes(1);
    expect(members.has("web-peer")).toBe(false);
  });

  it("rejoins the network of a running computer after the restart, for open screens", async () => {
    const { computers, connect, members, web } = fixture();
    mocks.version.mockResolvedValue({ ApiVersion: "1.48" });
    members.add("web-peer");
    computers.push({ Id: "computer" });
    const { restartWebPeerOffComputerNetworks } = await import("./networks.js");

    await restartWebPeerOffComputerNetworks("web-peer");
    // The restart's own start event changes nothing.
    await restartWebPeerOffComputerNetworks("web-peer");

    expect(web.restart).toHaveBeenCalledTimes(1);
    expect(mocks.listContainers).toHaveBeenCalledWith({
      filters: { network: ["rakazo-computer-bot"], label: ["rakazo.botId"] },
    });
    expect(connect).toHaveBeenCalledExactlyOnceWith({
      Container: "web-peer",
      EndpointConfig: { GwPriority: -1 },
    });
    expect(members.has("web-peer")).toBe(true);
  });

  it("makes a screen wait for a web container restart, then joins the web container", async () => {
    const { connect, members, web } = fixture();
    mocks.version.mockResolvedValue({ ApiVersion: "1.45" });
    members.add("web-peer");
    const restarted = deferred();
    web.restart.mockReturnValueOnce(restarted.promise);
    const { restartWebPeerOffComputerNetworks } = await import("./networks.js");

    const moving = restartWebPeerOffComputerNetworks("web-peer");
    await flush();
    const opening = openScreen();
    await flush();
    expect(connect).not.toHaveBeenCalledWith({ Container: "web-peer" });

    restarted.resolve();
    await moving;
    // The same screen request joins the web container, so its proxy has a route.
    expect((await opening).status).toBe(200);
    expect(connect).toHaveBeenCalledWith({ Container: "supervisor-peer" });
    expect(connect).toHaveBeenCalledWith({ Container: "web-peer" });
  });

  it("does not restart again for its own restart's start event after a screen joined", async () => {
    const { members, web } = fixture();
    mocks.version.mockResolvedValue({ ApiVersion: "1.45" });
    members.add("web-peer");
    mocks.getEvents.mockResolvedValue(Readable.from([startEvent]));
    const { followWebPeerStarts, restartWebPeerOffComputerNetworks } = await import(
      "./networks.js"
    );

    await restartWebPeerOffComputerNetworks("web-peer");
    expect((await openScreen()).status).toBe(200);
    expect(members.has("web-peer")).toBe(true);
    // The restart's start event arrives late, after the screen joined.
    mocks.listContainers.mockResolvedValue([]);
    await followWebPeerStarts(webLabels);
    await flush();

    expect(web.restart).toHaveBeenCalledTimes(1);
    expect(members.has("web-peer")).toBe(true);
  });

  it("restarts a web container whose start event shows it on a computer network", async () => {
    const { members, web } = fixture();
    members.add("web-peer");
    mocks.listContainers.mockResolvedValue([]);
    mocks.getEvents.mockResolvedValue(Readable.from([startEvent]));
    const { followWebPeerStarts } = await import("./networks.js");

    await followWebPeerStarts(webLabels);
    await flush();

    expect(mocks.getEvents).toHaveBeenCalledWith({
      filters: { type: ["container"], event: ["start"], label: webLabels },
    });
    expect(web.restart).toHaveBeenCalledTimes(1);
  });

  it("checks running web containers when it subscribes, for starts nobody watched", async () => {
    const { members, web } = fixture();
    members.add("web-peer");
    mocks.getEvents.mockResolvedValue(Readable.from([]));
    const { followWebPeerStarts } = await import("./networks.js");

    await followWebPeerStarts(webLabels);

    expect(mocks.listContainers).toHaveBeenCalledWith({ filters: { label: webLabels } });
    expect(web.restart).toHaveBeenCalledTimes(1);
  });

  it("retries a restart that failed after the web container left its networks", async () => {
    const { disconnect, members, web } = fixture();
    members.add("web-peer");
    web.restart.mockRejectedValueOnce(new Error("restart failed"));
    const failed = new PassThrough();
    mocks.getEvents.mockResolvedValueOnce(failed).mockResolvedValueOnce(Readable.from([]));
    const { followWebPeerStarts } = await import("./networks.js");

    await expect(followWebPeerStarts(webLabels)).rejects.toThrow("restart failed");
    expect(failed.destroyed).toBe(true);
    expect(members.has("web-peer")).toBe(false);
    // The watcher's next subscription rescans, and the web container is no
    // longer on any computer network, but it still needs its restart.
    await followWebPeerStarts(webLabels);

    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(web.restart).toHaveBeenCalledTimes(2);
  });

  it("closes the event stream when the container scan fails", async () => {
    fixture();
    const events = new PassThrough();
    mocks.getEvents.mockResolvedValue(events);
    mocks.listContainers.mockRejectedValue(new Error("docker unavailable"));
    const { followWebPeerStarts } = await import("./networks.js");

    await expect(followWebPeerStarts(webLabels)).rejects.toThrow("docker unavailable");
    expect(events.destroyed).toBe(true);
  });

  it("keeps watching when the first supervisor inspect fails", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      fixture();
      const supervisor = mocks.getContainer("supervisor-host") as {
        inspect: ReturnType<typeof vi.fn>;
      };
      supervisor.inspect.mockRejectedValueOnce(new Error("docker starting"));
      // An open stream keeps the watcher subscribed after the test.
      mocks.getEvents.mockResolvedValue(new PassThrough());
      const { watchWebPeerStarts } = await import("./networks.js");

      void watchWebPeerStarts();
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.getEvents).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5_000);

      expect(mocks.getEvents).toHaveBeenCalledWith({
        filters: { type: ["container"], event: ["start"], label: webLabels },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("restarts a web container that may have started on a network before cleanup removes it", async () => {
    const { members, remove, web } = fixture();
    members.add("web-peer");
    const { removeUnusedComputerNetwork } = await import("./networks.js");

    await removeUnusedComputerNetwork("rakazo-computer-bot");

    expect(web.restart).toHaveBeenCalledTimes(1);
    expect(members.has("web-peer")).toBe(false);
    expect(remove).toHaveBeenCalledOnce();
  });

  it("removes the network when the web restart fails after the detach, and retries the restart", async () => {
    const { members, remove, web } = fixture();
    members.add("web-peer");
    web.restart.mockRejectedValueOnce(new Error("restart failed"));
    const { removeUnusedComputerNetwork, restartWebPeerOffComputerNetworks } = await import(
      "./networks.js"
    );

    await removeUnusedComputerNetwork("rakazo-computer-bot");
    expect(remove).toHaveBeenCalledOnce();
    expect(members.has("web-peer")).toBe(false);
    // The watcher's rescan still owes the start its restart.
    await restartWebPeerOffComputerNetworks("web-peer");

    expect(web.restart).toHaveBeenCalledTimes(2);
  });

  it("keeps the network when the web container cannot be checked", async () => {
    const { members, remove, web } = fixture();
    members.add("web-peer");
    web.inspect.mockRejectedValueOnce(new Error("docker unavailable"));
    const { removeUnusedComputerNetwork } = await import("./networks.js");

    await expect(removeUnusedComputerNetwork("rakazo-computer-bot")).rejects.toThrow(
      "docker unavailable",
    );
    expect(members.has("web-peer")).toBe(true);
    expect(remove).not.toHaveBeenCalled();
  });

  it("removes the network when a repair already detached the web container", async () => {
    const { members, remove, web } = fixture();
    mocks.version.mockResolvedValue({ ApiVersion: "1.45" });
    const { removeUnusedComputerNetwork, restartWebPeerOffComputerNetworks } = await import(
      "./networks.js"
    );
    // The start is known clean, and the screen joins the web container lazily.
    await restartWebPeerOffComputerNetworks("web-peer");
    expect((await openScreen()).status).toBe(200);
    // Cleanup listed the web container, but it left the network before cleanup reached it.
    const listed = [{ Id: "web-peer" }];
    members.delete("web-peer");
    mocks.listContainers.mockResolvedValue(listed);

    await removeUnusedComputerNetwork("rakazo-computer-bot");

    expect(web.restart).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledOnce();
  });

  it("keeps a Compose network whose name has the computer prefix", async () => {
    const { disconnect, web } = fixture();
    web.inspect.mockResolvedValue({
      Id: "web-peer",
      State: { Running: true, StartedAt: "start-1" },
      NetworkSettings: { Networks: { "rakazo-computer-demo_app": {} } },
    });
    mocks.getNetwork.mockReturnValue({
      inspect: vi.fn(async () => ({
        Labels: { "com.docker.compose.project": "rakazo-computer-demo" },
      })),
      disconnect,
    });
    const { restartWebPeerOffComputerNetworks } = await import("./networks.js");

    await restartWebPeerOffComputerNetworks("web-peer");

    expect(disconnect).not.toHaveBeenCalled();
    expect(web.restart).not.toHaveBeenCalled();
  });
});
