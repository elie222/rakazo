import type * as NodeHttp from "node:http";
import { Readable } from "node:stream";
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
    members.delete(options.Container);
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
  const web = {
    inspect: vi.fn(async () => ({
      Id: "web-peer",
      State: { Running: true },
      NetworkSettings: {
        Networks: {
          example_default: {},
          ...(members.has("web-peer") ? { "rakazo-computer-bot": {} } : {}),
        },
      },
    })),
    restart: vi.fn(async () => {}),
  };
  mocks.getContainer.mockImplementation((id: string) =>
    id === "supervisor-host" ? supervisor : id === "web-peer" ? web : container,
  );
  mocks.listContainers.mockResolvedValue([{ Id: "web-peer" }]);
  mocks.getNetwork.mockReturnValue({
    inspect: vi.fn(async () => ({
      Containers: Object.fromEntries([...members].map((id) => [id, {}])),
    })),
    connect,
    disconnect,
  });
  return { connect, disconnect, members, web };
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
  });

  it("keeps screens from rejoining the web container until its restart finishes", async () => {
    const { connect, members, web } = fixture();
    mocks.version.mockResolvedValue({ ApiVersion: "1.45" });
    members.add("web-peer");
    const restarted = deferred();
    web.restart.mockReturnValue(restarted.promise);
    const { restartWebPeerOffComputerNetworks } = await import("./networks.js");

    const moving = restartWebPeerOffComputerNetworks("web-peer");
    await flush();
    expect((await openScreen()).status).toBe(200);
    expect(connect).toHaveBeenCalledWith({ Container: "supervisor-peer" });
    expect(connect).not.toHaveBeenCalledWith({ Container: "web-peer" });

    restarted.resolve();
    await moving;
    expect((await openScreen()).status).toBe(200);
    expect(connect).toHaveBeenCalledWith({ Container: "web-peer" });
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
});
