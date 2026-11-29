import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DESKTOP_STACK_CHALLENGE_HEADER,
  DESKTOP_STACK_PROOF_HEADER,
  isStackChallenge,
  stackIdentityProof,
} from "@rakazo/core/node/desktop-stack-identity";
import { flush } from "@rakazo/core/test-async";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  desktopStackImageTag,
  normalizeServerUrl,
  PROBE_RESPONSE_LIMIT_BYTES,
  readProbeJson,
} from "../setup/setup-config.js";
import type { LocalStackDeps, StackController } from "./local-stack.js";
import { ensureStackToken, LocalStackController, STACK_ENV_FILE } from "./local-stack.js";
import type { LoopbackAnswer } from "./loopback-listener.test-support.js";
import {
  answersNothing,
  closeLoopbackListeners,
  listenLoopback,
  otherLoopbackHost,
  relaysTo,
  STACK_PROBE_PATH,
  STACK_TOKEN_HEADER,
  stackWebServer,
} from "./loopback-listener.test-support.js";
import type { NativeStackDeps } from "./native-stack.js";
import { NativeStackController } from "./native-stack.js";
import { watchKills as watchProcessKills } from "./process-kill.test-support.js";
import { webBindAddress } from "./stack-env.js";
import type { ResolveHost } from "./stack-identity-request.js";
import { requestStackIdentity, stackIdentityRequestThrough } from "./stack-identity-request.js";
import { reclaimSavedStack, stackStopAvailable, stopStackLeftBehind } from "./stop-local-stack.js";

vi.mock("../system/monitoring.js", () => ({ reportDesktopError: vi.fn() }));

/**
 * A person can enter a loopback spelling of the stack's own address, such as `localhost` for
 * `127.0.0.1`, as the server to open. The stack is kept running only when it is the one that
 * answers there. Another server can hold another loopback address, or another address of the same
 * name, and pass the app's question on to the stack, so a proof alone does not say where it came
 * from: the app asks the stack at the one address it is bound to, accepts an answer from nowhere
 * else, and asks nothing while another address of the name accepts connections.
 */
const IMAGE_TAG = "v1.0.0";
const randomHex = (bytes: number) => randomBytes(bytes).toString("hex");

let root: string;
let stackDir: string;
let token: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "rakazo-stack-address-"));
  stackDir = path.join(root, "stack");
  await mkdir(stackDir, { recursive: true, mode: 0o700 });
  token = await ensureStackToken(stackDir, randomHex);
  // As Compose started the stack: its `.env` publishes the web port on `127.0.0.1`, the default.
  await writeFile(path.join(stackDir, STACK_ENV_FILE), "RAKAZO_WEB_BIND=127.0.0.1\n");
});
afterEach(async () => {
  await closeLoopbackListeners();
  await rm(root, { recursive: true, force: true });
});

/** The stack probe that sends the token, as `main.ts` sends it to the stack's own origin. */
function tokenProbe(): LocalStackDeps["probe"] {
  return vi.fn(async (url, signal, supplied) => {
    const response = await fetch(`${normalizeServerUrl(url)}${STACK_PROBE_PATH}`, {
      headers: { [STACK_TOKEN_HEADER]: supplied },
      redirect: "manual",
      signal,
    });
    return response.ok ? desktopStackImageTag(await readProbeJson(response)) : null;
  });
}

/** Where one installation keeps its stack, and how the app is told to ask about an address. */
type Installation = Pick<LocalStackDeps, "localWebUrl" | "probe" | "stackDir"> & {
  /** The addresses each host name has, where a test decides them. */
  names?: Record<string, string[]>;
  /** Heard once when a question first finds the stack running. */
  onReuseConfirmed?: () => void;
};
type CreateStack = (installation: Installation) => StackController;

/** The identity request as the app sends it, resolving names as `names` gives them where it does. */
function asking(names: Installation["names"]): LocalStackDeps["proveIdentity"] {
  if (names === undefined) return requestStackIdentity;
  const resolve: ResolveHost = async (hostname) => {
    const addresses = names[hostname];
    if (addresses === undefined) throw new Error(`ENOTFOUND ${hostname}`);
    return addresses;
  };
  return (request, signal) => requestStackIdentity(request, signal, resolve);
}

/** The stack Compose runs, in a state a launch or a switch finds it in. */
const dockerStack = (installation: Installation, overrides: Partial<LocalStackDeps> = {}) =>
  new LocalStackController({
    platform: "linux",
    env: { PATH: "/usr/bin" },
    exists: (file) => file === "/usr/bin/docker",
    run: async () => ({ code: 0, stdout: "", stderr: "" }),
    resourceDir: root,
    imageTag: IMAGE_TAG,
    randomHex,
    proveIdentity: asking(installation.names),
    ...installation,
    ...overrides,
  });

const stacks: Record<string, CreateStack> = {
  Docker: dockerStack,
  Native: (installation) =>
    new NativeStackController({
      resourceDir: root,
      imageTag: IMAGE_TAG,
      serverBundle: { version: "1.0.0", file: "/bundle.tar.xz" },
      nodeBinary: process.execPath,
      env: {},
      uid: 0,
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
      fetch,
      exists: () => false,
      randomHex,
      proveIdentity: asking(installation.names),
      ...installation,
    }),
};

/** What the app sends to an address it only asks about: a challenge it generated, and no token. */
function expectChallengedOnly(headers: IncomingHttpHeaders | undefined) {
  expect(isStackChallenge(headers?.[DESKTOP_STACK_CHALLENGE_HEADER])).toBe(true);
  expect(headers?.[STACK_TOKEN_HEADER]).toBeUndefined();
}

/**
 * A server on the IPv6 loopback, where a host that has it can hold the same port as one on
 * `127.0.0.1`. Null where the host has no such address.
 */
async function listenOnIpv6Loopback(port: number, answer: LoopbackAnswer) {
  try {
    return await listenLoopback("::1", port, answer);
  } catch {
    return null;
  }
}

/** A stack whose own origin is the port `answer` listens on, with its token probe watched. */
async function stackAt(
  create: CreateStack,
  answer: LoopbackAnswer = stackWebServer(token, IMAGE_TAG),
  installation: Partial<Installation> = {},
) {
  const server = await listenLoopback("127.0.0.1", 0, answer);
  const probe = tokenProbe();
  const stack = create({
    stackDir,
    localWebUrl: `http://127.0.0.1:${server.port}`,
    probe,
    ...installation,
  });
  return {
    server,
    probe,
    stack,
    /** A loopback spelling of the stack's own origin. */
    alias: (host = "localhost") => `http://${host}:${server.port}`,
  };
}

describe.each(Object.entries(stacks))("%s stack at a loopback alias", (_name, create) => {
  it("proves itself at a loopback spelling of its origin", async () => {
    const { server, probe, stack, alias } = await stackAt(create);

    await expect(stack.servesAddress(alias())).resolves.toBe(true);

    // The stack's own address is asked directly, as the address the person chose. `localhost`
    // names the IPv6 loopback too, where nothing listens, and that address is not asked.
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.host).toBe(`localhost:${server.port}`);
    expectChallengedOnly(server.requests[0]);
    // The alias is not asked the way the stack's own origin is.
    expect(probe).not.toHaveBeenCalled();
  });

  it("proves itself when the name's address comes back in the mapped IPv6 spelling", async () => {
    // A resolver on a computer with both loopback stacks can report 127.0.0.1 as the
    // IPv4-mapped IPv6 address, the way a URL writes it (`::ffff:7f00:1`). Both spellings name
    // the one address the stack is bound to, so the question is asked there, the proof passes,
    // and the stack stays this app's to keep running.
    const { server, stack, alias } = await stackAt(create, stackWebServer(token, IMAGE_TAG), {
      names: { localhost: ["::ffff:7f00:1", "::ffff:127.0.0.1"] },
    });

    await expect(stack.servesAddress(alias())).resolves.toBe(true);
    expect(stack.managedStackRunning()).toBe(true);

    expect(server.requests).toHaveLength(1);
    expectChallengedOnly(server.requests[0]);
  });

  it("answers at its own origin by its proof, with no token", async () => {
    const { server, probe, stack } = await stackAt(create);

    await expect(stack.servesAddress(stack.webUrl())).resolves.toBe(true);

    expect(probe).not.toHaveBeenCalled();
    expect(server.requests).toHaveLength(1);
    expectChallengedOnly(server.requests[0]);
  });

  it("answers at its own origin to a stack of an earlier release, still with no token", async () => {
    // The proof is the stack's, for the image of the release it runs, so the origin is its own
    // whatever the app would want to run there.
    const { server, probe, stack } = await stackAt(create, stackWebServer(token, "v0.9.9"));

    await expect(stack.servesAddress(stack.webUrl())).resolves.toBe(true);

    expect(probe).not.toHaveBeenCalled();
    expectChallengedOnly(server.requests[0]);
  });

  it("takes no fresh listener at its own origin, and sends it only the challenge", async () => {
    // A server that took the port after the stack stopped answers whatever it likes, and names
    // any image. It proves nothing, so it is not the stack, and it learns nothing either.
    const impostor: LoopbackAnswer = (_request, response) => {
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ ok: true, imageTag: "anything" }));
    };
    const { server, probe, stack } = await stackAt(create, impostor);

    await expect(stack.servesAddress(stack.webUrl())).resolves.toBe(false);

    expect(stack.managedStackRunning()).toBe(false);
    expect(probe).not.toHaveBeenCalled();
    expect(server.requests).toHaveLength(1);
    expectChallengedOnly(server.requests[0]);
  });

  it("takes no fresh listener back on a relaunch to its own origin", async () => {
    // The startup reclaim asks the saved address, and a replacement server there must stay
    // untaken: nothing of the answer names the stack without its proof.
    const impostor: LoopbackAnswer = (_request, response) => {
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ ok: true, imageTag: "anything" }));
    };
    const onReuseConfirmed = vi.fn();
    const { server, probe, stack } = await stackAt(create, impostor, { onReuseConfirmed });

    await reclaimSavedStack(stack, stack.webUrl());

    expect(stack.managedStackRunning()).toBe(false);
    expect(onReuseConfirmed).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    expect(server.requests).toHaveLength(1);
    expectChallengedOnly(server.requests[0]);
  });

  it("does not answer at its own origin to another installation's stack", async () => {
    const { stack } = await stackAt(create, stackWebServer("ef".repeat(32), IMAGE_TAG));

    await expect(stack.servesAddress(stack.webUrl())).resolves.toBe(false);
  });

  it("does not pass under another installation's token", async () => {
    const { server, stack, alias } = await stackAt(
      create,
      stackWebServer("ef".repeat(32), IMAGE_TAG),
    );

    await expect(stack.servesAddress(alias())).resolves.toBe(false);

    expect(server.requests).toHaveLength(1);
    expectChallengedOnly(server.requests[0]);
  });

  it("answers at a loopback spelling, though it runs the image of an earlier release of the app", async () => {
    // The app was updated since: it wants another image than the one the stack runs. The proof
    // is the stack's, for the image it runs, so the address is its own.
    const { stack, alias } = await stackAt(create, stackWebServer(token, "v0.9.9"));

    await expect(stack.servesAddress(alias())).resolves.toBe(true);
  });

  it("does not pass a proof given for another image, whatever the answer names", async () => {
    // A server of another release whose answer names the release the app wants.
    const { stack, alias } = await stackAt(create, (request, response) => {
      const challenge = request.headers[DESKTOP_STACK_CHALLENGE_HEADER];
      if (!isStackChallenge(challenge)) throw new Error("The app asked with no challenge.");
      const proof = stackIdentityProof(token, {
        challenge,
        imageTag: "v0.9.9",
        host: request.headers.host ?? "",
      });
      if (proof === null) throw new Error("No proof for a complete subject.");
      response
        .writeHead(200, { [DESKTOP_STACK_PROOF_HEADER]: proof })
        .end(JSON.stringify({ ok: true, imageTag: IMAGE_TAG }));
    });

    await expect(stack.servesAddress(alias())).resolves.toBe(false);
  });

  it("does not pass a proof the stack gave for another host", async () => {
    // A proxy holds the stack's own address and asks the stack as the proxy's target.
    const real = await listenLoopback("127.0.0.1", 0, stackWebServer(token, IMAGE_TAG));
    const proxy = await listenLoopback(
      "127.0.0.1",
      0,
      relaysTo(real.port, `127.0.0.1:${real.port}`),
    );
    const stack = create({
      stackDir,
      localWebUrl: `http://127.0.0.1:${proxy.port}`,
      probe: tokenProbe(),
    });

    await expect(stack.servesAddress(`http://localhost:${proxy.port}`)).resolves.toBe(false);
  });

  it("does not pass the proof of another challenge", async () => {
    // A listener that kept a proof the stack gave earlier cannot hand it back for a new challenge,
    // though it was given for this very host.
    const { stack, alias } = await stackAt(create, (request, response) => {
      const kept =
        stackIdentityProof(token, {
          challenge: "ef".repeat(32),
          imageTag: IMAGE_TAG,
          host: request.headers.host ?? "",
        }) ?? "";
      response
        .writeHead(200, { [DESKTOP_STACK_PROOF_HEADER]: kept })
        .end(JSON.stringify({ ok: true, imageTag: IMAGE_TAG }));
    });

    await expect(stack.servesAddress(alias())).resolves.toBe(false);
  });

  it("fails closed with a server from before the challenge, and sends it no token", async () => {
    // Such a server names its image only to the token. The app does not fall back to sending it,
    // so the address does not pass and the stack is stopped, as it was before this change.
    const { server, stack, alias } = await stackAt(create, (request, response) => {
      const known = request.headers[STACK_TOKEN_HEADER] === token;
      response
        .writeHead(known ? 200 : 404)
        .end(known ? JSON.stringify({ ok: true, imageTag: IMAGE_TAG }) : "Not found");
    });

    await expect(stack.servesAddress(alias())).resolves.toBe(false);

    expect(server.requests).toHaveLength(1);
    expectChallengedOnly(server.requests[0]);
  });

  it("asks nothing about another port, another scheme, or another host", async () => {
    const { server, probe, stack } = await stackAt(create);

    for (const url of [
      `http://localhost:5173`,
      `https://localhost:${server.port}`,
      `http://10.0.0.8:${server.port}`,
    ]) {
      await expect(stack.servesAddress(url)).resolves.toBe(false);
    }
    // Nothing is sent to an address that is not a loopback spelling of the stack's own.
    expect(server.requests).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
  });

  it("does not pass a server on another loopback address, though its own is up", async ({
    skip,
  }) => {
    const other = await otherLoopbackHost();
    // Hosts with a single loopback address cannot hold two servers on one port.
    if (other === null) return skip();

    const { server: own, probe, stack, alias } = await stackAt(create);
    await expect(stack.servesAddress(alias(other.host))).resolves.toBe(false);

    // Another server takes the same port on the other address. It is not the stack's address,
    // so the app does not ask it at all.
    const foreign = await listenLoopback(other.bind, own.port, answersNothing);
    await expect(stack.servesAddress(alias(other.host))).resolves.toBe(false);

    expect(foreign.requests).toEqual([]);
    expect(own.requests).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
  });

  it("does not pass a server on another loopback address that hands back the stack's proof", async ({
    skip,
  }) => {
    const other = await otherLoopbackHost();
    // Hosts with a single loopback address cannot hold two servers on one port.
    if (other === null) return skip();

    const { server: own, probe, stack, alias } = await stackAt(create);
    // It passes the question on unchanged, so the stack answers with a proof of its own.
    const relay = await listenLoopback(other.bind, own.port, relaysTo(own.port));

    await expect(stack.servesAddress(alias(other.host))).resolves.toBe(false);

    // A proof the stack gives that address says nothing about the server that holds it.
    expect(relay.requests).toEqual([]);
    expect(own.requests).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
  });

  it("does not pass a name that also names the address of another server", async ({ skip }) => {
    const other = await otherLoopbackHost();
    // Hosts with a single loopback address cannot hold two servers on one port.
    if (other === null) return skip();

    // The name resolves to the other server's address first, as `localhost` does where the
    // computer has both loopback stacks.
    const {
      server: own,
      probe,
      stack,
    } = await stackAt(create, stackWebServer(token, IMAGE_TAG), {
      names: { localhost: [other.bind, "127.0.0.1"] },
    });
    await expect(stack.servesAddress(`http://localhost:${own.port}`)).resolves.toBe(true);

    // The other server passes the question on unchanged, under the name it was asked.
    const relay = await listenLoopback(other.bind, own.port, relaysTo(own.port));
    await expect(stack.servesAddress(`http://localhost:${own.port}`)).resolves.toBe(false);

    expect(relay.requests).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
  });

  it("asks only the stack's own address under a name that has another server's address too", async ({
    skip,
  }) => {
    const other = await otherLoopbackHost();
    // Hosts with a single loopback address cannot hold two servers on one port.
    if (other === null) return skip();

    // The managed origin is a name itself, and names the stack's address and the other one.
    const own = await listenLoopback("127.0.0.1", 0, stackWebServer(token, IMAGE_TAG));
    const addresses = [other.bind, "127.0.0.1"];
    const probe = tokenProbe();
    const stack = create({
      stackDir,
      localWebUrl: `http://localhost:${own.port}`,
      probe,
      names: { localhost: addresses, "app.localhost": addresses },
    });

    // Nothing listens on the other address, so the stack alone answers for both spellings.
    await expect(stack.servesAddress(`http://127.0.0.1:${own.port}`)).resolves.toBe(true);
    await expect(stack.servesAddress(`http://app.localhost:${own.port}`)).resolves.toBe(true);
    expect(own.requests).toHaveLength(2);

    // Another server takes the other address and would hand back the stack's proof. The app
    // window would reach it as likely as the stack, so the name is refused before any question
    // goes out.
    const relay = await listenLoopback(other.bind, own.port, relaysTo(own.port));
    await expect(stack.servesAddress(`http://app.localhost:${own.port}`)).resolves.toBe(false);

    expect(relay.requests).toEqual([]);
    expect(own.requests).toHaveLength(2);
    expect(probe).not.toHaveBeenCalled();
  });

  it("does not pass a name that also names an address outside loopback", async () => {
    const { server, probe, stack, alias } = await stackAt(
      create,
      stackWebServer(token, IMAGE_TAG),
      {
        names: { localhost: ["127.0.0.1", "203.0.113.9"] },
      },
    );

    await expect(stack.servesAddress(alias())).resolves.toBe(false);

    expect(server.requests).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
  });
});

describe("Docker stack published on one loopback address", () => {
  /** The `.env` of the stack, which says where Compose publishes its web port. */
  const publishOn = (bind: string) =>
    writeFile(path.join(stackDir, STACK_ENV_FILE), `RAKAZO_WEB_BIND=${bind}\n`);

  it("asks the stack at the address its `.env` publishes it on", async ({ skip }) => {
    const other = await otherLoopbackHost();
    // Hosts with a single loopback address cannot hold two servers on one port.
    if (other === null) return skip();

    await publishOn(other.bind);
    const own = await listenLoopback(other.bind, 0, stackWebServer(token, IMAGE_TAG));
    const addresses = [other.bind, "127.0.0.1"];
    const stack = dockerStack({
      stackDir,
      localWebUrl: `http://localhost:${own.port}`,
      probe: tokenProbe(),
      names: { localhost: addresses, "app.localhost": addresses },
    });
    const alias = `http://app.localhost:${own.port}`;

    await expect(stack.servesAddress(alias)).resolves.toBe(true);
    expect(own.requests).toHaveLength(1);

    // A server on the other address of the name refuses the name, and is asked nothing.
    const foreign = await listenLoopback("127.0.0.1", own.port, answersNothing);
    await expect(stack.servesAddress(alias)).resolves.toBe(false);
    expect(foreign.requests).toEqual([]);
  });

  it("takes 127.0.0.1 where the `.env` leaves the address unset, as Compose does", async () => {
    await writeFile(path.join(stackDir, STACK_ENV_FILE), "RAKAZO_WEB_BIND=\n");
    const { server, stack, alias } = await stackAt(dockerStack);

    await expect(stack.servesAddress(alias())).resolves.toBe(true);

    expect(server.requests).toHaveLength(1);
  });

  it("asks nothing about an alias of a stack published on every address", async () => {
    // Then another server can hold a loopback address of the same port, and answer for the name.
    await publishOn("0.0.0.0");
    const { server, probe, stack, alias } = await stackAt(dockerStack);

    await expect(stack.servesAddress(alias())).resolves.toBe(false);

    expect(server.requests).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
  });

  it.each([
    { published: "every address", bind: "0.0.0.0" },
    { published: "every address, in IPv6", bind: '"::"' },
  ])(
    "asks nothing about an alias of a stack that a line with a colon publishes on $published",
    async ({ bind }) => {
      // Compose takes `:` between a name and its value as it takes `=`.
      await writeFile(path.join(stackDir, STACK_ENV_FILE), `RAKAZO_WEB_BIND: ${bind}\n`);
      const { server, probe, stack, alias } = await stackAt(dockerStack);

      await expect(stack.servesAddress(alias())).resolves.toBe(false);

      expect(server.requests).toEqual([]);
      expect(probe).not.toHaveBeenCalled();
    },
  );

  /** The address the app reads from a `.env`, without asking anything. */
  const readFrom = async (env: string) => {
    await writeFile(path.join(stackDir, STACK_ENV_FILE), env);
    return webBindAddress(stackDir);
  };

  it("takes the address from a line with a colon, as Compose does", async () => {
    await expect(readFrom("RAKAZO_WEB_BIND: 127.0.0.2\n")).resolves.toBe("127.0.0.2");
  });

  it("takes 127.0.0.1 where a line with a colon leaves the address empty", async () => {
    await expect(readFrom('RAKAZO_WEB_BIND: ""\n')).resolves.toBe("127.0.0.1");
  });

  it("reads the address from past `export`, quotes, and a comment", async () => {
    await expect(
      readFrom('export RAKAZO_WEB_BIND = "127.0.0.2"   # LAN access takes 0.0.0.0\n'),
    ).resolves.toBe("127.0.0.2");
  });

  it("takes the last value the file sets", async () => {
    await expect(readFrom("RAKAZO_WEB_BIND: 0.0.0.0\nRAKAZO_WEB_BIND=\n")).resolves.toBe(
      "127.0.0.1",
    );
  });

  it("reads the address past the marks of a Windows editor", async () => {
    // A byte-order mark at the start of the file, and a line ending in CRLF.
    await expect(
      readFrom("\uFEFFRAKAZO_WEB_BIND: 127.0.0.2\r\nRAKAZO_WEB_PORT=45173\r\n"),
    ).resolves.toBe("127.0.0.2");
  });

  it("ignores a comment that names the address", async () => {
    await expect(readFrom("# RAKAZO_WEB_BIND=0.0.0.0\n")).resolves.toBe("127.0.0.1");
  });

  it.each([
    { where: "a quoted value in another variable", env: 'OTHER_VAR="hello"\n' },
    { where: "a quoted value in another variable, two of them", env: "A='x'\nB=\"y\"\n" },
    { where: "an apostrophe in another variable's comment", env: "OTHER=plain # don't set\n" },
    {
      where: "an escaped apostrophe in another variable's value",
      env: "NOTE='It\\'s ready'\n",
    },
    {
      where: "an escaped quote before a hash in another variable's value",
      env: 'OTHER="a \\" # comment"\n',
    },
    {
      where: "an escaped backslash before a hash in another variable's value",
      env: 'OTHER="a \\\\" # comment"\n',
    },
    {
      where: "a quoted value that runs on over a line naming the address",
      env: 'X="start\nRAKAZO_WEB_BIND=127.0.0.2\n"\n',
    },
    { where: "the name in another letter case", env: "rakazo_web_bind=0.0.0.0\n" },
    {
      where: "the name in another variable's value",
      env: `RAKAZO_HOST='\${RAKAZO_WEB_BIND}'\nRAKAZO_WEB_BIND=127.0.0.1\n`,
    },
    {
      where: "an assignment a closing quote is followed by on the same line",
      env: "RAKAZO_WEB_BIND='0.0.0.0' RAKAZO_WEB_BIND=127.0.0.1\n",
    },
    { where: "a multiline value without any assignment of the name", env: 'X="start\nend"\n' },
  ])("keeps 127.0.0.1 past $where, as Compose reads the file", async ({ env }) => {
    // A quoted value is one whole, over the lines below it: no assignment inside it counts,
    // and the assignments around it count the way Compose takes them, last one winning.
    await expect(readFrom(env)).resolves.toBe("127.0.0.1");
  });

  it.each([
    { where: "a wildcard after a colon", env: "RAKAZO_WEB_BIND: 0.0.0.0\n" },
    { where: "the IPv6 wildcard after a colon", env: 'RAKAZO_WEB_BIND: "::"\n' },
    { where: "a variable after a colon", env: `OTHER=0.0.0.0\nRAKAZO_WEB_BIND: \${OTHER}\n` },
    {
      where: "a variable after a loopback address",
      env: `OTHER=5\nRAKAZO_WEB_BIND=127.0.0.1\${OTHER}\n`,
    },
    {
      where: "a wildcard that a quoted value below hides an assignment inside",
      env: 'RAKAZO_WEB_BIND=0.0.0.0\nX="a \\" # b\nRAKAZO_WEB_BIND=127.0.0.1\nc \\" # d"\n',
    },
    {
      where: "an assignment a closing quote is followed by on the same line",
      env: "RAKAZO_WEB_BIND='0.0.0.0' RAKAZO_WEB_BIND=0.0.0.0\n",
    },
    { where: "the name alone, which takes Compose's own value for it", env: "RAKAZO_WEB_BIND\n" },
    { where: "a quote that never closes", env: 'X="start\nmore\n' },
    { where: "a tab before the value, which Compose skips", env: "RAKAZO_WEB_BIND=\t0.0.0.0\n" },
    {
      where: "a comment after an empty value, which Compose reads as the value",
      env: "RAKAZO_WEB_BIND= # unset\n",
    },
  ])("reads no address from a `.env` with $where", async ({ env }) => {
    await expect(readFrom(env)).resolves.toBeNull();
  });

  it("asks nothing about an alias once the stack's `.env` cannot be read", async () => {
    await rm(path.join(stackDir, STACK_ENV_FILE));
    const { server, probe, stack, alias } = await stackAt(dockerStack);

    await expect(stack.servesAddress(alias())).resolves.toBe(false);

    expect(server.requests).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
  });
});

describe("Docker stack found by a question about an address", () => {
  /** The stack at its own origin, answering with the token of this installation or of another. */
  async function stackWith(stackToken: string, overrides: Partial<LocalStackDeps> = {}) {
    const server = await listenLoopback("127.0.0.1", 0, stackWebServer(stackToken, IMAGE_TAG));
    const stack = dockerStack(
      { stackDir, localWebUrl: `http://127.0.0.1:${server.port}`, probe: tokenProbe() },
      overrides,
    );
    return { server, stack, alias: `http://localhost:${server.port}` };
  }

  it("is taken as the app's own to stop", async () => {
    const onReuseConfirmed = vi.fn();
    const { stack, alias } = await stackWith(token, { onReuseConfirmed });
    expect(stack.managedStackRunning()).toBe(false);

    await expect(stack.servesAddress(alias)).resolves.toBe(true);

    // The phase stays idle, so no lifecycle event tells the menu; the finding itself does, once.
    expect(stack.managedStackRunning()).toBe(true);
    expect(onReuseConfirmed).toHaveBeenCalledOnce();
    await expect(stack.servesAddress(alias)).resolves.toBe(true);
    expect(onReuseConfirmed).toHaveBeenCalledOnce();
  });

  it("stays untaken while the address is another installation's server", async () => {
    const onReuseConfirmed = vi.fn();
    const { server, stack, alias } = await stackWith("ef".repeat(32), { onReuseConfirmed });

    await expect(stack.servesAddress(alias)).resolves.toBe(false);

    expect(stack.managedStackRunning()).toBe(false);
    expect(onReuseConfirmed).not.toHaveBeenCalled();
    expect(server.requests).toHaveLength(1);
    expectChallengedOnly(server.requests[0]);
  });
});

describe("Docker stack an earlier session left running", () => {
  /** Compose, as the Docker CLI runs it for this stack. */
  const compose = vi.fn<LocalStackDeps["run"]>(async () => ({
    code: 0,
    stdout: "",
    stderr: "",
  }));
  /** The stack as a launch finds it: the files of the installation, and Compose behind them. */
  const launched = (localWebUrl: string, overrides: Partial<LocalStackDeps> = {}) =>
    dockerStack({ stackDir, localWebUrl, probe: tokenProbe() }, { run: compose, ...overrides });
  /** What the app does when the person switches to another server. */
  const switchTo = (stack: StackController, serverUrl: string, previousMode: "new" | "existing") =>
    stopStackLeftBehind({
      previousMode,
      mode: "existing",
      serverUrl,
      stack,
      rebuildMenu: vi.fn(),
    }).decided;
  const REMOTE = "https://app.rakazo.com";

  beforeEach(() => compose.mockClear());

  it("is taken back on a relaunch to its alias, so that leaving it stops the stack", async () => {
    const server = await listenLoopback("127.0.0.1", 0, stackWebServer(token, IMAGE_TAG));
    const origin = `http://127.0.0.1:${server.port}`;
    const alias = `http://localhost:${server.port}`;

    // The earlier session found This computer's stack running, and the person left it for the
    // alias. The stack itself answers there, so it stays up.
    const earlier = launched(origin);
    await expect(earlier.matchesDesiredStack()).resolves.toBe(true);
    await switchTo(earlier, alias, "new");
    await flush();
    expect(compose).not.toHaveBeenCalled();

    // The relaunch opens the alias, which was saved as the server to show.
    const onReuseConfirmed = vi.fn();
    const relaunched = launched(origin, { onReuseConfirmed });
    await reclaimSavedStack(relaunched, alias);

    // A fresh controller knows nothing yet; the stack's answer makes it the app's own again.
    expect(relaunched.managedStackRunning()).toBe(true);
    expect(onReuseConfirmed).toHaveBeenCalledOnce();
    expect(stackStopAvailable("existing", relaunched.managedStackRunning())).toBe(true);

    // Leaving the alias for another server now stops the stack.
    await switchTo(relaunched, REMOTE, "existing");
    await vi.waitFor(() => expect(compose).toHaveBeenCalledOnce());
    expect(compose.mock.calls[0]?.[1].at(-1)).toBe("stop");
  });

  it("is taken back on a relaunch to its own address, whichever host computer it was started for", async () => {
    const server = await listenLoopback("127.0.0.1", 0, stackWebServer(token, IMAGE_TAG));
    const origin = `http://127.0.0.1:${server.port}`;
    // Nothing records a host computer for the stack, as when it was started before the bridge
    // had the identity it has now. That keeps it from being reused as it is, not from being owned.
    const relaunched = launched(origin, {
      hostComputer: { url: "http://host.docker.internal:45175", token: "cd".repeat(32) },
    });

    await reclaimSavedStack(relaunched, origin);

    expect(relaunched.managedStackRunning()).toBe(true);
    await expect(relaunched.matchesDesiredStack()).resolves.toBe(false);
    // Asked by a challenge, as its own address is now, with nothing secret on the line.
    expectChallengedOnly(server.requests[0]);
    expect(compose).not.toHaveBeenCalled();
  });

  it("is taken back on a relaunch to its own address after an update, so that leaving it stops the stack", async () => {
    // The stack still runs the image of the release before this one.
    const server = await listenLoopback("127.0.0.1", 0, stackWebServer(token, "v0.9.9"));
    const origin = `http://127.0.0.1:${server.port}`;
    const onReuseConfirmed = vi.fn();
    const relaunched = launched(origin, { onReuseConfirmed });

    await reclaimSavedStack(relaunched, origin);

    // Its proof makes the stack the app's own again, whatever image it runs.
    expect(relaunched.managedStackRunning()).toBe(true);
    expect(onReuseConfirmed).toHaveBeenCalledOnce();
    expect(stackStopAvailable("existing", relaunched.managedStackRunning())).toBe(true);
    expectChallengedOnly(server.requests[0]);
    // It is not the image the app wants, so This computer brings it up to date, not reuses it.
    await expect(relaunched.matchesDesiredStack()).resolves.toBe(false);

    // Leaving it for another server now stops the stack.
    await switchTo(relaunched, REMOTE, "existing");
    await vi.waitFor(() => expect(compose).toHaveBeenCalledOnce());
    expect(compose.mock.calls[0]?.[1].at(-1)).toBe("stop");
  });

  it("is taken back on a relaunch to its alias after an update, so that leaving it stops the stack", async () => {
    // The stack still runs the image of the release before this one.
    const server = await listenLoopback("127.0.0.1", 0, stackWebServer(token, "v0.9.9"));
    const origin = `http://127.0.0.1:${server.port}`;
    const alias = `http://localhost:${server.port}`;
    const onReuseConfirmed = vi.fn();
    const relaunched = launched(origin, { onReuseConfirmed });

    await reclaimSavedStack(relaunched, alias);

    // Its proof makes the stack the app's own again, whatever image it runs.
    expect(relaunched.managedStackRunning()).toBe(true);
    expect(onReuseConfirmed).toHaveBeenCalledOnce();
    expect(stackStopAvailable("existing", relaunched.managedStackRunning())).toBe(true);
    expectChallengedOnly(server.requests[0]);

    // Saving the same alias again keeps the stack, and leaving it for another server stops it.
    await switchTo(relaunched, alias, "existing");
    await flush();
    expect(compose).not.toHaveBeenCalled();
    await switchTo(relaunched, REMOTE, "existing");
    await vi.waitFor(() => expect(compose).toHaveBeenCalledOnce());
    expect(compose.mock.calls[0]?.[1].at(-1)).toBe("stop");
  });

  it("is not asked about on a relaunch to any other server", async () => {
    const server = await listenLoopback("127.0.0.1", 0, stackWebServer(token, IMAGE_TAG));
    const origin = `http://127.0.0.1:${server.port}`;
    const relaunched = launched(origin);

    for (const serverUrl of [REMOTE, "http://localhost:5173"]) {
      await reclaimSavedStack(relaunched, serverUrl);
    }

    expect(server.requests).toEqual([]);
    expect(relaunched.managedStackRunning()).toBe(false);
  });

  it("stays untaken on a relaunch to an alias another installation's server holds", async () => {
    const server = await listenLoopback("127.0.0.1", 0, stackWebServer("ef".repeat(32), IMAGE_TAG));
    const origin = `http://127.0.0.1:${server.port}`;
    const onReuseConfirmed = vi.fn();
    const relaunched = launched(origin, { onReuseConfirmed });

    await reclaimSavedStack(relaunched, `http://localhost:${server.port}`);

    // The server proves nothing, so nothing is taken as the app's, and there is nothing to stop.
    expect(relaunched.managedStackRunning()).toBe(false);
    expect(onReuseConfirmed).not.toHaveBeenCalled();
    expect(server.requests).toHaveLength(1);
    expectChallengedOnly(server.requests[0]);
    await switchTo(relaunched, REMOTE, "existing");
    await flush();
    expect(compose).not.toHaveBeenCalled();
  });
});

describe("Docker stack a server from before the challenge left running", () => {
  const REMOTE = "https://app.rakazo.com";

  /** The stack as a relaunch finds it, with Compose answering where the web container sits. */
  const relaunched = (
    origin: string,
    published: { line: string; code?: number },
    onReuseConfirmed?: () => void,
  ) =>
    dockerStack(
      { stackDir, localWebUrl: origin, probe: tokenProbe() },
      {
        onReuseConfirmed,
        run: async (_binary, args) =>
          args[7] === "port"
            ? { code: published.code ?? 0, stdout: published.line, stderr: "" }
            : { code: 0, stdout: "", stderr: "" },
      },
    );

  it("is taken back at its own origin on the word of its own container alone", async () => {
    // A server from before the challenge answers with its 404. Compose, asked out of band,
    // says this project's web container is published at the saved address, so the answer
    // there can be nobody else's while the container runs: the stack is this app's again,
    // with no token sent, and leaving it stops it.
    const server = await listenLoopback("127.0.0.1", 0, answersNothing);
    const origin = `http://127.0.0.1:${server.port}`;
    const onReuseConfirmed = vi.fn();
    const stack = relaunched(origin, { line: `127.0.0.1:${server.port}\n` }, onReuseConfirmed);

    await reclaimSavedStack(stack, origin);

    expect(stack.managedStackRunning()).toBe(true);
    expect(onReuseConfirmed).toHaveBeenCalledOnce();
    expectChallengedOnly(server.requests[0]);

    await stopStackLeftBehind({
      previousMode: "existing",
      mode: "existing",
      serverUrl: REMOTE,
      stack,
      rebuildMenu: vi.fn(),
    }).decided;
    await vi.waitFor(() =>
      expect(stack.managedStackRunning(), "the stop of the taken-back stack clears the flag").toBe(
        false,
      ),
    );
    await vi.waitFor(() => expect(stack.state().phase).toBe("idle"));
  });

  it("is taken back the same way when Compose publishes it on every address", async () => {
    const server = await listenLoopback("127.0.0.1", 0, answersNothing);
    const stack = relaunched(`http://127.0.0.1:${server.port}`, {
      line: `0.0.0.0:${server.port}\n`,
    });

    await reclaimSavedStack(stack, `http://127.0.0.1:${server.port}`);

    expect(stack.managedStackRunning()).toBe(true);
  });

  it("lets no answer at its origin stand in for a container that is not running", async () => {
    const server = await listenLoopback("127.0.0.1", 0, answersNothing);
    const onReuseConfirmed = vi.fn();
    const stack = relaunched(
      `http://127.0.0.1:${server.port}`,
      { line: "", code: 1 },
      onReuseConfirmed,
    );

    await reclaimSavedStack(stack, `http://127.0.0.1:${server.port}`);

    expect(stack.managedStackRunning()).toBe(false);
    expect(onReuseConfirmed).not.toHaveBeenCalled();
    expectChallengedOnly(server.requests[0]);
  });

  it("does not take a container published at another address of the port", async () => {
    const server = await listenLoopback("127.0.0.1", 0, answersNothing);
    const stack = relaunched(`http://127.0.0.1:${server.port}`, {
      line: `127.0.0.2:${server.port}\n`,
    });

    await reclaimSavedStack(stack, `http://127.0.0.1:${server.port}`);

    expect(stack.managedStackRunning()).toBe(false);
  });
});

describe("Native stack an earlier session left running", () => {
  /** The pid files of the processes a crashed session of the app leaves behind in `run`. */
  const SURVIVORS: [string, number][] = [
    ["api.pid", 4220],
    ["worker.pid", 4221],
    ["postgres.pid", 4222],
    ["web.pid", 4223],
  ];
  const REMOTE = "https://app.rakazo.com";

  /** The stack as a relaunch finds it: the files and pid files of the installation, and the
   * processes of the crashed session behind them, still answering at `origin`. */
  const launched = async (origin: string, overrides: Partial<NativeStackDeps> = {}) => {
    await mkdir(path.join(stackDir, "run"), { recursive: true, mode: 0o700 });
    for (const [name, pid] of SURVIVORS) {
      await writeFile(path.join(stackDir, "run", name), `${pid}\n`, { mode: 0o600 });
    }
    return new NativeStackController({
      resourceDir: root,
      imageTag: IMAGE_TAG,
      serverBundle: { version: "1.0.0", file: "/bundle.tar.xz" },
      nodeBinary: process.execPath,
      env: {},
      uid: 0,
      run: async (binary, args) => ({
        code: 0,
        stdout:
          binary === "/bin/ps"
            ? ` ${String(args.at(-1))} node ${stackDir}/apps/web/dist-server/index.js\n`
            : "",
        stderr: "",
      }),
      fetch,
      exists: () => false,
      randomHex,
      proveIdentity: requestStackIdentity,
      stackDir,
      localWebUrl: origin,
      probe: tokenProbe(),
      sleep: async () => undefined,
      ...overrides,
    });
  };

  /** What the app does when the person switches to another server. */
  const switchTo = (stack: StackController, serverUrl: string, previousMode: "new" | "existing") =>
    stopStackLeftBehind({
      previousMode,
      mode: "existing",
      serverUrl,
      stack,
      rebuildMenu: vi.fn(),
    }).decided;

  /** What the stop of the stack killed, without touching any real process. */
  const watchKills = () => {
    const watch = watchProcessKills();
    return {
      killed: watch.kills,
      /** Waits until every pid of the crashed session has been reached. */
      async stoppedAll() {
        await watch.settled(SURVIVORS.map(([, pid]) => pid));
      },
      restore: watch.restore,
    };
  };

  it("is taken back on a relaunch to its own origin after an update, so that leaving it stops its processes", async () => {
    // The crashed session's processes still run the image of the release before this one.
    const server = await listenLoopback("127.0.0.1", 0, stackWebServer(token, "v0.9.9"));
    const origin = `http://127.0.0.1:${server.port}`;
    const onReuseConfirmed = vi.fn();
    const relaunched = await launched(origin, { onReuseConfirmed });

    await reclaimSavedStack(relaunched, origin);

    // Its proof makes the stack the app's own again, whatever image it runs.
    expect(relaunched.managedStackRunning()).toBe(true);
    expect(onReuseConfirmed).toHaveBeenCalledOnce();
    expect(stackStopAvailable("existing", relaunched.managedStackRunning())).toBe(true);
    expectChallengedOnly(server.requests[0]);
    // It is not the image the app wants, so This computer brings it up to date, not reuses it.
    await expect(relaunched.matchesDesiredStack()).resolves.toBe(false);

    // Leaving it for another server stops the processes the crashed session left running.
    const kills = watchKills();
    try {
      await switchTo(relaunched, REMOTE, "existing");
      await kills.stoppedAll();
    } finally {
      kills.restore();
    }
    await vi.waitFor(() => expect(relaunched.managedStackRunning()).toBe(false));
    await vi.waitFor(() => expect(readdir(path.join(stackDir, "run"))).resolves.toEqual([]));
  });

  it("is taken back on a relaunch to its alias after an update, so that leaving it stops its processes", async () => {
    const server = await listenLoopback("127.0.0.1", 0, stackWebServer(token, "v0.9.9"));
    const origin = `http://127.0.0.1:${server.port}`;
    const alias = `http://localhost:${server.port}`;
    const onReuseConfirmed = vi.fn();
    const relaunched = await launched(origin, { onReuseConfirmed });

    await reclaimSavedStack(relaunched, alias);

    // Its proof makes the stack the app's own again, whatever image it runs.
    expect(relaunched.managedStackRunning()).toBe(true);
    expect(onReuseConfirmed).toHaveBeenCalledOnce();
    expectChallengedOnly(server.requests[0]);

    // Staying on the alias keeps the stack, and leaving it for another server stops it.
    const kills = watchKills();
    try {
      await switchTo(relaunched, alias, "existing");
      await flush();
      expect(kills.killed).toEqual([]);
      await switchTo(relaunched, REMOTE, "existing");
      await kills.stoppedAll();
    } finally {
      kills.restore();
    }
    await vi.waitFor(() => expect(relaunched.managedStackRunning()).toBe(false));
    await vi.waitFor(() => expect(readdir(path.join(stackDir, "run"))).resolves.toEqual([]));
  });

  it("stays untaken on a relaunch to an alias another installation's server holds", async () => {
    const server = await listenLoopback("127.0.0.1", 0, stackWebServer("ef".repeat(32), IMAGE_TAG));
    const origin = `http://127.0.0.1:${server.port}`;
    const onReuseConfirmed = vi.fn();
    const relaunched = await launched(origin, { onReuseConfirmed });

    await reclaimSavedStack(relaunched, `http://localhost:${server.port}`);

    // The server proves nothing, so nothing is taken as the app's, and there is nothing to stop.
    expect(relaunched.managedStackRunning()).toBe(false);
    expect(onReuseConfirmed).not.toHaveBeenCalled();
    expect(server.requests).toHaveLength(1);
    expectChallengedOnly(server.requests[0]);
    const kills = watchKills();
    try {
      await switchTo(relaunched, REMOTE, "existing");
      await flush();
      expect(kills.killed).toEqual([]);
    } finally {
      kills.restore();
    }
    // The pid files of the processes stand untouched.
    await expect(readdir(path.join(stackDir, "run"))).resolves.toHaveLength(SURVIVORS.length);
  });

  it("is taken back at its own origin from its own processes alone, though the server proves nothing", async () => {
    // A server from before the challenge answers the question with its 404, and a pid file of
    // the crashed session still names this stack's own web process: the app's own record of
    // where that process listens is what the saved origin is. The answer there can be nobody
    // else's while the process runs, so the stack is this app's again, with no token sent.
    const server = await listenLoopback("127.0.0.1", 0, answersNothing);
    const origin = `http://127.0.0.1:${server.port}`;
    const onReuseConfirmed = vi.fn();
    const relaunched = await launched(origin, { onReuseConfirmed });

    const kills = watchKills();
    try {
      await reclaimSavedStack(relaunched, origin);

      expect(relaunched.managedStackRunning()).toBe(true);
      expect(onReuseConfirmed).toHaveBeenCalledOnce();
      expect(stackStopAvailable("existing", relaunched.managedStackRunning())).toBe(true);
      expectChallengedOnly(server.requests[0]);

      // Leaving it for another server stops the processes the crashed session left running.
      await switchTo(relaunched, REMOTE, "existing");
      await kills.stoppedAll();
    } finally {
      kills.restore();
    }
    await vi.waitFor(() => expect(relaunched.managedStackRunning()).toBe(false));
    await vi.waitFor(() => expect(readdir(path.join(stackDir, "run"))).resolves.toEqual([]));
  });

  it("lets no answer at its origin stand in for processes it cannot confirm", async () => {
    // The pid files name pids another program holds now, so no process of this stack stands
    // behind the answer, and the 404 of the server there proves nothing either.
    const foreignPs: NativeStackDeps["run"] = async (binary, args) => ({
      code: 0,
      stdout: binary === "/bin/ps" ? ` ${String(args.at(-1))} /bin/sh -c flip\n` : "",
      stderr: "",
    });
    const server = await listenLoopback("127.0.0.1", 0, answersNothing);
    const origin = `http://127.0.0.1:${server.port}`;
    const onReuseConfirmed = vi.fn();
    const relaunched = await launched(origin, { onReuseConfirmed, run: foreignPs });

    const kills = watchKills();
    try {
      await reclaimSavedStack(relaunched, origin);

      expect(relaunched.managedStackRunning()).toBe(false);
      expect(onReuseConfirmed).not.toHaveBeenCalled();
      expectChallengedOnly(server.requests[0]);
      await switchTo(relaunched, REMOTE, "existing");
      await flush();
      expect(kills.killed).toEqual([]);
    } finally {
      kills.restore();
    }
    // The pid files of the processes stand untouched.
    await expect(readdir(path.join(stackDir, "run"))).resolves.toHaveLength(SURVIVORS.length);
  });
});

describe("identity request", () => {
  const challenge = "cd".repeat(32);
  const asked = () => AbortSignal.timeout(2_000);

  /** A stack server on its own address, and what the app's question about `host` on its port resolves to. */
  async function askAbout(
    answer: LoopbackAnswer,
    host: string,
    options: { resolve?: ResolveHost; signal?: AbortSignal } = {},
  ) {
    const server = await listenLoopback("127.0.0.1", 0, answer);
    const answers = requestStackIdentity(
      { url: `http://${host}:${server.port}`, bindAddress: "127.0.0.1", challenge },
      options.signal ?? asked(),
      options.resolve,
    );
    return { server, answers };
  }

  it("proves nothing from an answer too large to be the stack's", async () => {
    // The image the app wants, with the proof the stack would give, after more padding than the
    // stack ever sends.
    const body = JSON.stringify({
      ok: true,
      imageTag: IMAGE_TAG,
      padding: "x".repeat(PROBE_RESPONSE_LIMIT_BYTES),
    });
    const { answers } = await askAbout(
      (request, response) => {
        const proof =
          stackIdentityProof(token, {
            challenge,
            imageTag: IMAGE_TAG,
            host: request.headers.host ?? "",
          }) ?? "";
        return response
          .writeHead(200, {
            "content-type": "application/json",
            [DESKTOP_STACK_PROOF_HEADER]: proof,
          })
          .end(body);
      },
      "localhost",
      { resolve: async () => ["127.0.0.1"] },
    );

    expect((await answers).map((answer) => answer.imageTag)).toEqual([null]);
  });

  it("gives up on a name that is not resolved in time", async () => {
    const never: ResolveHost = () => new Promise(() => undefined);
    const { server, answers } = await askAbout(stackWebServer(token, IMAGE_TAG), "localhost", {
      resolve: never,
      signal: AbortSignal.timeout(100),
    });

    await expect(answers).resolves.toEqual([]);
    expect(server.requests).toEqual([]);
  });

  // The resolver used wherever no session supplies one stands in for the app window's, which asks
  // no hosts file about the names RFC 6761 reserves for loopback.

  it("reaches the stack under a subdomain of localhost, as the app window does", async () => {
    const { server, answers } = await askAbout(stackWebServer(token, IMAGE_TAG), "app.localhost");

    await expect(answers).resolves.toHaveLength(1);
    expect(server.requests[0]?.host).toBe(`app.localhost:${server.port}`);
  });

  it("sees both loopback stacks under localhost, as the app window does", async ({ skip }) => {
    const own = await listenLoopback("127.0.0.1", 0, stackWebServer(token, IMAGE_TAG));
    const relay = await listenOnIpv6Loopback(own.port, relaysTo(own.port));
    // A host without the IPv6 loopback has one address for every port, so one server at most.
    if (relay === null) return skip();

    // A hosts file that gives `localhost` an IPv4 address alone must not hide a server on the
    // IPv6 one: the app window reaches both, so the name is refused and nothing is asked.
    const answers = requestStackIdentity(
      { url: `http://localhost:${own.port}`, bindAddress: "127.0.0.1", challenge },
      asked(),
    );

    await expect(answers).resolves.toEqual([]);
    expect(relay.requests).toEqual([]);
    expect(own.requests).toEqual([]);
  });
});

describe("identity request through a session", () => {
  const challenge = "cd".repeat(32);

  /** How the app looks the session for an address up: here one whose resolver answers as `names`. */
  function sessionNaming(names: Record<string, string[]>) {
    const resolveHost = vi.fn(async (hostname: string) => {
      const addresses = names[hostname];
      // How the session reports a name it cannot resolve.
      if (addresses === undefined) throw new Error("net::ERR_NAME_NOT_RESOLVED");
      return { endpoints: addresses.map((address) => ({ address, family: "ipv4" as const })) };
    });
    const sessionFor = vi.fn((_url: string) => ({ resolveHost }));
    return { sessionFor, resolveHost };
  }

  /** The app's question about `url`, through the session `sessionFor` gives for it. */
  function askThrough(
    sessionFor: Parameters<typeof stackIdentityRequestThrough>[0],
    url: string,
    signal = AbortSignal.timeout(2_000),
  ) {
    return stackIdentityRequestThrough(sessionFor)(
      { url, bindAddress: "127.0.0.1", challenge },
      signal,
    );
  }

  it("resolves the host through the session that loads the address asked about", async () => {
    const server = await listenLoopback("127.0.0.1", 0, stackWebServer(token, IMAGE_TAG));
    const url = `http://app.localhost:${server.port}`;
    const { sessionFor, resolveHost } = sessionNaming({ "app.localhost": ["::1", "127.0.0.1"] });

    await expect(askThrough(sessionFor, url)).resolves.toEqual([
      { proof: expect.any(String), imageTag: IMAGE_TAG },
    ]);

    expect(sessionFor).toHaveBeenCalledExactlyOnceWith(url);
    expect(resolveHost).toHaveBeenCalledExactlyOnceWith("app.localhost");
    expect(server.requests[0]?.host).toBe(`app.localhost:${server.port}`);
  });

  it("asks nothing of a host the session cannot resolve", async () => {
    const server = await listenLoopback("127.0.0.1", 0, stackWebServer(token, IMAGE_TAG));
    const { sessionFor } = sessionNaming({});

    await expect(askThrough(sessionFor, `http://app.localhost:${server.port}`)).resolves.toEqual(
      [],
    );
    expect(server.requests).toEqual([]);
  });

  it("gives up when the session does not resolve the host in time", async () => {
    const server = await listenLoopback("127.0.0.1", 0, stackWebServer(token, IMAGE_TAG));
    const sessionFor = vi.fn(() => ({
      resolveHost: () => new Promise<never>(() => undefined),
    }));

    await expect(
      askThrough(sessionFor, `http://app.localhost:${server.port}`, AbortSignal.timeout(100)),
    ).resolves.toEqual([]);
    expect(server.requests).toEqual([]);
  });
});
