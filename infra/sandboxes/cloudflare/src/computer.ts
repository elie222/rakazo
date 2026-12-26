import { DurableObject } from "cloudflare:workers";
import { runExec } from "./exec.ts";

/**
 * Rakazo deletes an idle computer itself, well before this. It only bounds the cost of one whose
 * Rakazo went away.
 */
const INACTIVITY_TIMEOUT_MS = 60 * 60_000;

/** The image's own ENV, which commands started with `exec()` do not inherit. */
const IMAGE_ENV = {
  DISPLAY: ":1",
  HOME: "/home/rakazo",
  LANG: "C.UTF-8",
  UV_TOOL_DIR: "/home/rakazo/.local/share/uv/tools",
  UV_TOOL_BIN_DIR: "/home/rakazo/.local/bin",
  UV_PYTHON_INSTALL_DIR: "/home/rakazo/.local/share/uv/python",
  NSS_WRAPPER_PASSWD: "/tmp/rakazo-nss/passwd",
  NSS_WRAPPER_GROUP: "/tmp/rakazo-nss/group",
  DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/rakazo/session-bus",
};

/** Cloudflare gives every process root's capabilities, whatever its uid, so each one drops them. */
const AS_IMAGE_USER = [
  "/usr/bin/setpriv",
  "--reuid=1000",
  "--regid=1000",
  "--init-groups",
  "--no-new-privs",
  "--inh-caps=-all",
  "--ambient-caps=-all",
  "--bounding-set=-all",
  "--",
];
/** The image preloads a user database that only its start script creates, so start without it. */
const START_COMMAND = [
  "/usr/bin/env",
  "-u",
  "LD_PRELOAD",
  ...AS_IMAGE_USER,
  "/usr/local/bin/rakazo-computer",
];

interface CreateRequest {
  botId: string;
  /** An instance type such as `standard-2`, or a custom size. */
  instance: NonNullable<ContainerStartupOptions["instance"]>;
  env: Record<string, string>;
}

/** One bot computer: a container that lives as long as Rakazo keeps it. */
export class Computer extends DurableObject {
  private readonly container: Container;
  private failure: string | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (!ctx.container) throw new Error("the Computer class has no container");
    this.container = ctx.container;
    if (this.container.running) {
      void ctx.blockConcurrencyWhile(() =>
        this.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS),
      );
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const port = request.headers.get("X-Rakazo-Port");
    if (port !== null) return this.screen(request, Number(port));
    const route = `${request.method} ${new URL(request.url).pathname}`;
    switch (route) {
      case "GET /computer":
        return this.status();
      case "PUT /computer":
        return this.create(await request.json<CreateRequest>());
      case "DELETE /computer":
        return this.remove();
      case "GET /exec":
        return this.exec(request);
      default:
        return new Response("Not found", { status: 404 });
    }
  }

  private get created(): CreateRequest | undefined {
    return this.ctx.storage.kv.get<CreateRequest>("computer");
  }

  private status(): Response {
    const created = this.created;
    if (!created) return new Response("No such computer", { status: 404 });
    const { running } = this.container;
    return Response.json({ botId: created.botId, running, failure: this.failure });
  }

  private async create(request: CreateRequest): Promise<Response> {
    if (this.created) return new Response("The computer already exists", { status: 409 });
    const image = this.container.images?.computer;
    if (!image) return new Response("The Worker has no computer image", { status: 500 });
    this.ctx.storage.kv.put("computer", request);
    this.container.start({
      image,
      instance: request.instance,
      entrypoint: START_COMMAND,
      env: { ...IMAGE_ENV, ...request.env, VNC_RESOLUTION: "1280x800" },
      enableInternet: true,
    });
    this.container.monitor().then(
      () => {
        this.failure = "the computer stopped";
      },
      (error: unknown) => {
        this.failure = String(error);
      },
    );
    await this.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    return this.status();
  }

  private async remove(): Promise<Response> {
    if (this.container.running) await this.container.destroy();
    await this.ctx.storage.deleteAll();
    return new Response(null, { status: 204 });
  }

  private exec(request: Request): Response {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected a WebSocket", { status: 426 });
    }
    const { 0: client, 1: server } = new WebSocketPair();
    const env = { ...IMAGE_ENV, ...this.created?.env };
    runExec(server, (command, options) => {
      if (!this.container.running) throw new Error("the computer is not running");
      return this.container.exec([...AS_IMAGE_USER, ...command], {
        ...options,
        cwd: IMAGE_ENV.HOME,
        env,
        user: "0:0",
      });
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  /** A page or socket of one of the computer's screens. The computer never sees the token. */
  private async screen(request: Request, port: number): Promise<Response> {
    if (!Number.isInteger(port) || port < 6080 || port > 7000) {
      return new Response("Not a screen port", { status: 400 });
    }
    if (!this.container.running) return new Response("Not running", { status: 502 });
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    for (const name of ["Authorization", "X-Rakazo-Computer", "X-Rakazo-Port"])
      headers.delete(name);
    try {
      return await this.container
        .getTcpPort(port)
        .fetch(
          new Request(
            `http://computer${url.pathname}${url.search}`,
            new Request(request, { headers }),
          ),
        );
    } catch (error) {
      return new Response(`The screen did not answer: ${String(error)}`, { status: 502 });
    }
  }
}
