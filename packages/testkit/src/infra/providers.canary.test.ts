import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CreateOSSandboxProvider,
  createSandboxProvider,
  E2BSandboxProvider,
  NovitaSandboxProvider,
  PiAgentRuntime,
} from "@rakazo/adapters";
import type { RunStatus } from "@rakazo/contracts";
import { isTerminal } from "@rakazo/core";
import { loadRootEnv } from "@rakazo/core/node/load-root-env";
import { afterAll, describe, expect, it } from "vitest";
import { sessionCookieHeader } from "../index.js";

if (process.env.VERIFY_PROVIDERS) loadRootEnv({ allowInTests: true });

const liveE2b = Boolean(process.env.VERIFY_PROVIDERS && process.env.E2B_API_KEY);
const liveBoat = Boolean(process.env.VERIFY_PROVIDERS && process.env.BOAT_API_KEY);
const liveBoxd = Boolean(process.env.VERIFY_PROVIDERS && process.env.BOXD_API_KEY);
const liveInstabox = Boolean(process.env.VERIFY_PROVIDERS && process.env.INSTABOX_API_KEY);
const liveFloo = Boolean(process.env.VERIFY_PROVIDERS && process.env.FLOO_API_KEY);
const liveCreateos = Boolean(process.env.VERIFY_PROVIDERS && process.env.CREATEOS_SANDBOX_API_KEY);
const liveExe = Boolean(process.env.VERIFY_PROVIDERS && process.env.EXE_SANDBOX_KEY);
const livePi = Boolean(process.env.VERIFY_PROVIDERS && process.env.OPENROUTER_API_KEY);
const livePiApp = Boolean(livePi && process.env.DATABASE_URL);

const describeE2b = liveE2b ? describe : describe.skip;
const describeBoat = liveBoat ? describe : describe.skip;
const describeBoxd = liveBoxd ? describe : describe.skip;
const describeInstabox = liveInstabox ? describe : describe.skip;
const describeFloo = liveFloo ? describe : describe.skip;
const describeCreateos = liveCreateos ? describe : describe.skip;
const describeExe = liveExe ? describe : describe.skip;
const describePi = livePi ? describe : describe.skip;
const describePiApp = livePiApp ? describe : describe.skip;

describeE2b("live E2B canary", () => {
  it("provisions a desktop, runs a command, and destroys it", async () => {
    const sandbox = new E2BSandboxProvider(process.env.E2B_API_KEY!);
    const ctx = {
      operationId: "canary",
      traceId: "canary",
      spaceId: "canary",
      userId: "canary",
      signal: new AbortController().signal,
    };
    const computer = await sandbox.provision(
      { botId: "canary", homePath: "/home/user/rakazo-home" },
      ctx,
    );
    try {
      await sandbox.prepare(computer, ctx);
      let stdout = "";
      for await (const event of sandbox.execute(computer, { argv: ["echo", "e2b-ok"] }, ctx)) {
        if (event.type === "stdout") stdout += event.data;
        if (event.type === "exit") expect(event.code).toBe(0);
      }
      expect(stdout).toContain("e2b-ok");
    } finally {
      await sandbox.destroy(computer, ctx);
    }
  }, 120_000);
});

describeBoat("live Boat canary", () => {
  it("provisions a desktop, observes it, preserves a file across stop/resume, and destroys it", async () => {
    const sandbox = await createSandboxProvider("boat", {
      boatApiKey: process.env.BOAT_API_KEY,
      boatApiUrl: process.env.BOAT_API_URL,
    });
    const ctx = {
      operationId: "boat-canary",
      traceId: "boat-canary",
      spaceId: "boat-canary",
      userId: "boat-canary",
      signal: new AbortController().signal,
    };
    const request = { botId: "boat-canary", homePath: "/home/user/rakazo-home" };
    let computer = await sandbox.provision(request, ctx);
    try {
      await sandbox.prepare(computer, ctx);
      let stdout = "";
      for await (const event of sandbox.execute(computer, { argv: ["echo", "boat-ok"] }, ctx)) {
        if (event.type === "stdout") stdout += event.data;
        if (event.type === "exit") expect(event.code).toBe(0);
      }
      expect(stdout).toContain("boat-ok");
      await sandbox.writeFile(
        computer,
        { path: "canary.txt", content: new TextEncoder().encode("preserved") },
        ctx,
      );
      expect((await sandbox.observe(computer, ctx)).image.byteLength).toBeGreaterThan(0);

      await sandbox.stop(computer, ctx);
      computer = await sandbox.provision(
        { ...request, providerRef: computer.providerRef, providerKind: computer.kind },
        ctx,
      );
      expect(computer.fresh).toBe(false);
      await sandbox.prepare(computer, ctx);
      expect(new TextDecoder().decode(await sandbox.readFile(computer, "canary.txt", ctx))).toBe(
        "preserved",
      );
    } finally {
      await sandbox.destroy(computer, ctx);
    }
  }, 240_000);
});

describeBoxd("live boxd canary", () => {
  it("provisions a desktop, observes it, keeps a file and a running process across stop/resume, and destroys it", async () => {
    const sandbox = await createSandboxProvider("boxd", {
      boxdApiKey: process.env.BOXD_API_KEY,
      boxdOrg: process.env.BOXD_ORG,
    });
    const ctx = {
      operationId: "boxd-canary",
      traceId: "boxd-canary",
      spaceId: "boxd-canary",
      userId: "boxd-canary",
      signal: new AbortController().signal,
    };
    const run = async (argv: string[]) => {
      let stdout = "";
      for await (const event of sandbox.execute(computer, { argv }, ctx)) {
        if (event.type === "stdout") stdout += event.data;
        if (event.type === "exit") expect(event.code).toBe(0);
      }
      return stdout;
    };
    const request = { botId: "boxd-canary", homePath: "/home/boxd/rakazo-home" };
    let computer = await sandbox.provision(request, ctx);
    try {
      await sandbox.prepare(computer, ctx);
      expect(await run(["echo", "boxd-ok"])).toContain("boxd-ok");
      await sandbox.writeFile(
        computer,
        { path: "canary.txt", content: new TextEncoder().encode("preserved") },
        ctx,
      );
      await run(["bash", "-c", "nohup sleep 600 >/dev/null 2>&1 & echo $! > canary.pid"]);
      expect((await sandbox.observe(computer, ctx)).image.byteLength).toBeGreaterThan(0);

      await sandbox.stop(computer, ctx);
      expect(await sandbox.isStopped?.(computer, ctx)).toBe(true);
      computer = await sandbox.provision(
        { ...request, providerRef: computer.providerRef, providerKind: computer.kind },
        ctx,
      );
      expect(computer).toMatchObject({ fresh: false, started: true });
      await sandbox.prepare(computer, ctx);
      expect(new TextDecoder().decode(await sandbox.readFile(computer, "canary.txt", ctx))).toBe(
        "preserved",
      );
      // A suspend keeps memory, so the process is still running after the resume.
      expect(await run(["bash", "-c", "kill -0 $(cat canary.pid) && echo alive"])).toContain(
        "alive",
      );
    } finally {
      await sandbox.destroy(computer, ctx);
    }
  }, 600_000);
});

describeFloo("live floo canary", () => {
  it("provisions a desktop, serves its screen through a tunnel, keeps a file and a running process across stop/resume, and destroys it", async () => {
    const sandbox = await createSandboxProvider("floo", {
      flooApiKey: process.env.FLOO_API_KEY,
      flooOrgId: process.env.FLOO_ORG_ID,
      flooComputerCpu: Number(process.env.FLOO_COMPUTER_CPU) || undefined,
      flooComputerMemoryMib: Number(process.env.FLOO_COMPUTER_MEMORY_MIB) || undefined,
    });
    const ctx = {
      operationId: "floo-canary",
      traceId: "floo-canary",
      spaceId: "floo-canary",
      userId: "floo-canary",
      signal: new AbortController().signal,
    };
    const run = async (argv: string[]) => {
      let stdout = "";
      for await (const event of sandbox.execute(computer, { argv }, ctx)) {
        if (event.type === "stdout") stdout += event.data;
        if (event.type === "exit") expect(event.code).toBe(0);
      }
      return stdout;
    };
    const request = { botId: "floo-canary", homePath: "/home/rakazo" };
    let computer = await sandbox.provision(request, ctx);
    try {
      await sandbox.prepare(computer, ctx);
      expect(await run(["id", "-u"])).toBe("1000\n");
      await sandbox.writeFile(
        computer,
        { path: "canary.txt", content: new TextEncoder().encode("preserved") },
        ctx,
      );
      await run(["bash", "-c", "nohup sleep 600 >/dev/null 2>&1 & echo $! > canary.pid"]);
      expect((await sandbox.observe(computer, ctx)).image.byteLength).toBeGreaterThan(0);
      const screen = await sandbox.connectScreen(computer, { view: "stream" }, ctx);
      expect((await fetch(screen.url!)).status).toBe(200);

      await sandbox.stop(computer, ctx);
      computer = await sandbox.provision(
        { ...request, providerKind: computer.kind, providerRef: computer.providerRef },
        ctx,
      );
      expect(computer).toMatchObject({ fresh: false });
      await sandbox.prepare(computer, ctx);
      expect(new TextDecoder().decode(await sandbox.readFile(computer, "canary.txt", ctx))).toBe(
        "preserved",
      );
      // A pause keeps memory, so the process is still running after the resume.
      expect(await run(["bash", "-c", "kill -0 $(cat canary.pid) && echo alive"])).toContain(
        "alive",
      );
    } finally {
      await sandbox.destroy(computer, ctx);
    }
  }, 900_000);
});

describeFloo("live floo computer replacement canary", () => {
  // A page whose title says whether this browser profile holds its sign-in cookie; one click
  // anywhere on it signs in.
  const SITE = [
    "import http.server",
    "class H(http.server.BaseHTTPRequestHandler):",
    "    def do_GET(self):",
    "        user = 'alice' if 'session=alice' in (self.headers.get('Cookie') or '') else None",
    "        title = f'signed-in:{user}' if user else 'signed-out'",
    "        body = f'<title>{title}</title><form method=post><button style=\"position:fixed;inset:0\">Sign in</button></form>'",
    "        self.send_response(200); self.send_header('Content-Type', 'text/html'); self.end_headers(); self.wfile.write(body.encode())",
    "    def do_POST(self):",
    "        self.send_response(303); self.send_header('Location', '/')",
    "        self.send_header('Set-Cookie', 'session=alice; Max-Age=86400; Path=/'); self.end_headers()",
    "http.server.ThreadingHTTPServer(('127.0.0.1', 8099), H).serve_forever()",
  ].join("\n");
  const URL_ = "http://127.0.0.1:8099/";

  it("keeps files and the bot's browser sign-in across a pause and a replacement, gives another bot its own profile, and closes a released control link", async () => {
    const sandbox = await createSandboxProvider("floo", {
      flooApiKey: process.env.FLOO_API_KEY,
      flooOrgId: process.env.FLOO_ORG_ID,
      flooComputerCpu: Number(process.env.FLOO_COMPUTER_CPU) || undefined,
      flooComputerMemoryMib: Number(process.env.FLOO_COMPUTER_MEMORY_MIB) || undefined,
    });
    const base = {
      operationId: "floo-replace-canary",
      traceId: "floo-replace-canary",
      spaceId: "floo-replace-canary",
      userId: "floo-replace-canary",
      signal: new AbortController().signal,
    };
    const botA = { ...base, botId: "floo-canary-a" };
    const botB = { ...base, botId: "floo-canary-b" };
    const run = async (argv: string[], ctx = botA) => {
      let stdout = "";
      let code = -1;
      for await (const event of sandbox.execute(computer, { argv }, ctx)) {
        if (event.type === "stdout") stdout += event.data;
        if (event.type === "exit") code = event.code;
      }
      return { stdout, code };
    };
    const serve = () =>
      run(["bash", "-c", 'nohup python3 -c "$0" >/tmp/site.log 2>&1 & sleep 1', SITE]);
    // The titles of every page any bot's Chrome has open, read over its debugging ports.
    const titles = async () =>
      (
        await run([
          "bash",
          "-c",
          "for p in $(seq 9221 9300); do curl -s --max-time 1 127.0.0.1:$p/json 2>/dev/null; done",
        ])
      ).stdout;
    const openSite = (ctx: typeof botA) =>
      sandbox.act(
        computer,
        {
          actions: [
            { kind: "launch", application: "browser", uri: URL_ },
            { kind: "wait", ms: 4_000 },
          ],
          observe: false,
        },
        ctx,
      );

    const request = { botId: botA.botId, homePath: "/home/rakazo" };
    let computer = await sandbox.provision(request, botA);
    const first = computer.providerRef;
    try {
      await sandbox.prepare(computer, botA);
      await serve();
      await openSite(botA);
      expect(await titles()).toContain("signed-out");
      await sandbox.act(
        computer,
        {
          actions: [
            { kind: "pointer", type: "click", x: 640, y: 400 },
            { kind: "wait", ms: 3_000 },
          ],
          observe: false,
        },
        botA,
      );
      expect(await titles()).toContain("signed-in:alice");
      await sandbox.writeFile(
        computer,
        { path: "notes/kept.txt", content: new TextEncoder().encode("kept") },
        botA,
      );

      // A pause keeps the running browser and its sign-in.
      await sandbox.stop(computer, botA);
      computer = await sandbox.provision(
        { ...request, providerKind: computer.kind, providerRef: computer.providerRef },
        botA,
      );
      expect(computer).toMatchObject({ fresh: false, providerRef: first });
      await sandbox.prepare(computer, botA);
      expect(await titles()).toContain("signed-in:alice");

      // A replacement: the checkpoint is exported, the sandbox destroyed, a new one restored.
      const saved = [];
      for await (const file of sandbox.exportWorkspace(computer, botA)) {
        if ("content" in file) {
          saved.push(file);
          continue;
        }
        const chunks: Uint8Array[] = [];
        for await (const chunk of file.body) chunks.push(chunk);
        saved.push({
          path: file.path,
          executable: file.executable,
          content: Buffer.concat(chunks),
        });
      }
      expect(saved.map((file) => file.path)).toContain("notes/kept.txt");
      await sandbox.destroy(computer, botA);
      computer = await sandbox.provision(request, botA);
      expect(computer.fresh).toBe(true);
      expect(computer.providerRef).not.toBe(first);
      await sandbox.prepare(computer, botA);
      await sandbox.importWorkspace(
        computer,
        (async function* () {
          yield* saved;
        })(),
        botA,
      );
      expect(
        new TextDecoder().decode(await sandbox.readFile(computer, "notes/kept.txt", botA)),
      ).toBe("kept");
      await serve();
      await openSite(botA);
      expect(await titles()).toContain("signed-in:alice");

      // Another bot on the same computer has its own browser profile.
      await openSite(botB);
      expect(await titles()).toMatch(/signed-out/);

      // A control link stops working once control is given back and the screen is released.
      const controlToken = "floo-canary-control-1";
      const control = await sandbox.connectScreen(
        computer,
        { view: "stream", interactive: true, controlToken },
        botA,
      );
      const socketUrl = (screen: string) => {
        const page = new URL(screen);
        const socket = new URL(page.searchParams.get("path")!, page);
        socket.protocol = "wss:";
        return socket.toString();
      };
      const opens = (url: string) =>
        new Promise<boolean>((resolve) => {
          const socket = new WebSocket(url, ["binary"]);
          const timer = setTimeout(() => resolve(false), 10_000);
          socket.onopen = () => {
            clearTimeout(timer);
            socket.close();
            resolve(true);
          };
          socket.onerror = () => {
            clearTimeout(timer);
            resolve(false);
          };
        });
      const controlSocket = socketUrl(control.url!);
      expect(await opens(controlSocket)).toBe(true);
      await sandbox.setScreenControl?.(computer, false, botA, controlToken);
      await sandbox.releaseScreen?.(computer, botA);
      expect(await opens(controlSocket)).toBe(false);
    } finally {
      await sandbox.destroy(computer, botA);
    }
  }, 1_200_000);
});

describeInstabox("live instabox canary", () => {
  it("provisions a desktop, serves its screen, keeps a file and a running process across stop/resume, and destroys it", async () => {
    const sandbox = await createSandboxProvider("instabox", {
      instaboxApiKey: process.env.INSTABOX_API_KEY,
    });
    const ctx = {
      operationId: "instabox-canary",
      traceId: "instabox-canary",
      spaceId: "instabox-canary",
      userId: "instabox-canary",
      signal: new AbortController().signal,
    };
    const run = async (argv: string[]) => {
      let stdout = "";
      for await (const event of sandbox.execute(computer, { argv }, ctx)) {
        if (event.type === "stdout") stdout += event.data;
        if (event.type === "exit") expect(event.code).toBe(0);
      }
      return stdout;
    };
    const request = { botId: "instabox-canary", homePath: "/home/user/rakazo-home" };
    let computer = await sandbox.provision(request, ctx);
    try {
      await sandbox.prepare(computer, ctx);
      expect(await run(["echo", "instabox-ok"])).toContain("instabox-ok");
      await sandbox.writeFile(
        computer,
        { path: "canary.txt", content: new TextEncoder().encode("preserved") },
        ctx,
      );
      await run(["bash", "-c", "nohup sleep 600 >/dev/null 2>&1 & echo $! > canary.pid"]);
      expect((await sandbox.observe(computer, ctx)).image.byteLength).toBeGreaterThan(0);
      const screen = await sandbox.connectScreen(computer, { view: "stream" }, ctx);
      expect((await fetch(screen.url!)).status).toBe(200);

      await sandbox.stop(computer, ctx);
      expect(await sandbox.isRunning?.(computer, ctx)).toBe(false);
      computer = await sandbox.provision(
        { ...request, providerRef: computer.providerRef, providerKind: computer.kind },
        ctx,
      );
      expect(computer).toMatchObject({ fresh: false });
      await sandbox.prepare(computer, ctx);
      expect(new TextDecoder().decode(await sandbox.readFile(computer, "canary.txt", ctx))).toBe(
        "preserved",
      );
      // A suspend keeps memory, so the process is still running after the resume.
      expect(await run(["bash", "-c", "kill -0 $(cat canary.pid) && echo alive"])).toContain(
        "alive",
      );
    } finally {
      await sandbox.destroy(computer, ctx);
    }
  }, 600_000);
});

describeExe("live exe.dev canary", () => {
  it("provisions a VM, runs as the image user, serves its screen through the proxy, and deletes the VM on stop", async () => {
    const sandbox = await createSandboxProvider("exe", {
      exeKey: process.env.EXE_SANDBOX_KEY,
      exeTag: process.env.EXE_SANDBOX_TAG,
      exeComputerImage: process.env.EXE_SANDBOX_COMPUTER_IMAGE,
    });
    const ctx = {
      operationId: "exe-canary",
      traceId: "exe-canary",
      spaceId: "exe-canary",
      userId: "exe-canary",
      signal: new AbortController().signal,
    };
    const run = async (argv: string[]) => {
      let stdout = "";
      for await (const event of sandbox.execute(computer, { argv }, ctx)) {
        if (event.type === "stdout") stdout += event.data;
        if (event.type === "exit") expect(event.code).toBe(0);
      }
      return stdout;
    };
    const request = { botId: "exe-canary", homePath: "/unused" };
    let computer = await sandbox.provision(request, ctx);
    try {
      await sandbox.prepare(computer, ctx);
      expect((await run(["id", "-u"])).trim()).toBe("1000");
      // Nothing of the image's desktop is left running as root.
      expect(await run(["bash", "-c", "ps -o user= -C Xvfb,x11vnc,websockify | sort -u"])).toBe(
        "rakazo\n",
      );
      await sandbox.writeFile(
        computer,
        { path: "canary.txt", content: new TextEncoder().encode("written") },
        ctx,
      );
      expect(new TextDecoder().decode(await sandbox.readFile(computer, "canary.txt", ctx))).toBe(
        "written",
      );
      expect((await sandbox.observe(computer, ctx)).image.byteLength).toBeGreaterThan(0);
      const screen = await sandbox.connectScreen(computer, { view: "stream" }, ctx);
      expect(screen.url).toMatch(/^https:\/\/[^/]+\.exe\.xyz:\d+\/embed\.html/);
      // The proxy turns away a request without the VM token and lets the token's through.
      expect((await fetch(screen.url!, { redirect: "manual" })).status).not.toBe(200);
      expect((await fetch(screen.url!, { headers: screen.headers })).status).toBe(200);

      // The workspace survives a stop because Rakazo saves it; the VM itself is deleted.
      const workspace: { path: string; content: Uint8Array; executable?: boolean }[] = [];
      for await (const file of sandbox.exportWorkspace(computer, ctx)) {
        if ("content" in file) workspace.push(file);
      }
      expect(workspace.map((file) => file.path)).toContain("canary.txt");
      await sandbox.stop(computer, ctx);
      expect(await sandbox.isRunning?.(computer, ctx)).toBe(false);
      computer = await sandbox.provision(
        { ...request, providerRef: computer.providerRef, providerKind: computer.kind },
        ctx,
      );
      expect(computer).toMatchObject({ fresh: true });
      await sandbox.prepare(computer, ctx);
      await sandbox.importWorkspace(
        computer,
        (async function* () {
          yield* workspace;
        })(),
        ctx,
      );
      expect(await run(["cat", "canary.txt"])).toBe("written");
    } finally {
      await sandbox.destroy(computer, ctx);
    }
  }, 900_000);
});

describe.skipIf(!process.env.VERIFY_PROVIDERS || !process.env.NOVITA_API_KEY)(
  "live Novita canary",
  () => {
    it("provisions a desktop, observes it, preserves a file across stop/resume, and destroys it", async () => {
      const sandbox = new NovitaSandboxProvider({
        apiKey: process.env.NOVITA_API_KEY!,
        template: process.env.SANDBOX_TEMPLATE,
      });
      const ctx = {
        operationId: "novita-canary",
        traceId: "novita-canary",
        spaceId: "novita-canary",
        userId: "novita-canary",
        signal: new AbortController().signal,
      };
      const request = { botId: "novita-canary", homePath: "/home/user/rakazo-home" };
      let computer = await sandbox.provision(request, ctx);
      try {
        await sandbox.prepare(computer, ctx);
        let stdout = "";
        for await (const event of sandbox.execute(computer, { argv: ["echo", "novita-ok"] }, ctx)) {
          if (event.type === "stdout") stdout += event.data;
          if (event.type === "exit") expect(event.code).toBe(0);
        }
        expect(stdout).toContain("novita-ok");
        await sandbox.writeFile(
          computer,
          { path: "canary.txt", content: new TextEncoder().encode("preserved") },
          ctx,
        );
        expect((await sandbox.observe(computer, ctx)).image.byteLength).toBeGreaterThan(0);

        await sandbox.stop(computer, ctx);
        computer = await sandbox.provision(
          { ...request, providerRef: computer.providerRef, providerKind: computer.kind },
          ctx,
        );
        expect(computer.fresh).toBe(false);
        await sandbox.prepare(computer, ctx);
        expect(new TextDecoder().decode(await sandbox.readFile(computer, "canary.txt", ctx))).toBe(
          "preserved",
        );
      } finally {
        await sandbox.destroy(computer, ctx);
      }
    }, 240_000);
  },
);

describeCreateos("live CreateOS canary", () => {
  it("provisions a desktop, exports GUI-only work, survives pause, and destroys it", async () => {
    const sandbox = new CreateOSSandboxProvider({
      apiKey: process.env.CREATEOS_SANDBOX_API_KEY!,
      baseUrl: process.env.CREATEOS_SANDBOX_BASE_URL,
      shape: process.env.CREATEOS_SANDBOX_SHAPE,
      rootfs: process.env.CREATEOS_SANDBOX_ROOTFS,
    });
    const ctx = {
      operationId: "createos-canary",
      traceId: "createos-canary",
      spaceId: "createos-canary",
      userId: "createos-canary",
      signal: new AbortController().signal,
    };
    const request = { botId: "createos-canary", homePath: "/home/desktop/rakazo-home" };
    let computer = await sandbox.provision(request, ctx);
    try {
      await sandbox.prepare(computer, ctx);
      let stdout = "";
      for await (const event of sandbox.execute(
        computer,
        { argv: ["echo", "createos-ok"], cwd: "notes", env: { CANARY: "works" } },
        ctx,
      )) {
        if (event.type === "stdout") stdout += event.data;
        if (event.type === "exit") expect(event.code).toBe(0);
      }
      expect(stdout).toContain("createos-ok");

      expect((await sandbox.observe(computer, ctx)).image.byteLength).toBeGreaterThan(0);
      expect(
        (await sandbox.connectScreen(computer, { view: "stream", interactive: true }, ctx)).url,
      ).toBeTruthy();

      await sandbox.writeFile(
        computer,
        { path: "canary.txt", content: new TextEncoder().encode("preserved") },
        ctx,
      );

      // A GUI-only action must still mark the workspace exportable.
      await sandbox.act(computer, { actions: [{ kind: "wait", ms: 0 }], observe: false }, ctx);
      const exported: string[] = [];
      for await (const file of sandbox.exportWorkspace(computer, ctx)) exported.push(file.path);
      expect(exported).toContain("canary.txt");

      await sandbox.stop(computer, ctx);
      computer = await sandbox.provision(
        { ...request, providerRef: computer.providerRef, providerKind: computer.kind },
        ctx,
      );
      expect(computer.fresh).toBe(false);
      await sandbox.prepare(computer, ctx);
      expect(new TextDecoder().decode(await sandbox.readFile(computer, "canary.txt", ctx))).toBe(
        "preserved",
      );
    } finally {
      await sandbox.destroy(computer, ctx);
    }
  }, 600_000);
});

describePi("live OpenRouter / Pi canary", () => {
  it("streams a reply from deepseek/deepseek-v4-flash-0731", async () => {
    const runtime = new PiAgentRuntime();
    let text = "";
    for await (const event of runtime.run(
      {
        botId: "canary",
        threadId: "canary",
        runId: `pi-${Date.now()}`,
        prompt: "Reply with exactly the word pong and nothing else.",
        instructions: "You are a concise test bot. Do not call tools.",
        history: [],
        tools: [],
        model: {
          provider: "openrouter",
          id: "deepseek/deepseek-v4-flash-0731",
          apiKey: process.env.OPENROUTER_API_KEY,
        },
      },
      {
        operationId: "canary",
        traceId: "canary",
        spaceId: "canary",
        userId: "canary",
        signal: new AbortController().signal,
      },
    )) {
      if (event.type === "text") text += event.text;
      if (event.type === "done" && event.text && !text) text = event.text;
    }
    expect(text.trim().toLowerCase()).toBe("pong");
    expect(text).not.toMatch(/sk-or-|OPENROUTER_API_KEY/i);
  }, 90_000);
});

describePiApp("live OpenRouter product journey", () => {
  let stop: (() => Promise<void>) | undefined;
  let dataDir: string | undefined;

  afterAll(async () => {
    try {
      await stop?.();
    } finally {
      if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("completes a bot turn through the API with the live model", async () => {
    const { createApp } = await import("@rakazo/api/app");
    dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-pi-"));
    const handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "pi",
    });
    stop = handles.stop;
    const stamp = Date.now();
    const email = `pi-${stamp}@rakazo.test`;
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173" },
      body: JSON.stringify({ email, password: "password12", name: "Pi Canary" }),
    });
    expect(signup.status).toBeLessThan(400);
    const cookie = sessionCookieHeader(signup);
    const botRes = await rpc<{ id: string }>(handles.app, cookie, "bots/create", {
      name: "Chief",
      title: "Chief of staff",
      description: "Canary",
      instructions: "Reply briefly. Prefer the write_file tool when asked to write a file.",
      notifyOnFinish: true,
    });
    const sent = await rpc<{ runId: string }>(handles.app, cookie, "threads/send", {
      botId: botRes.id,
      text: "Use write_file to save notes/result.txt containing exactly openrouter-ok",
    });
    const run = await waitForRun(
      () =>
        handles.prisma.run.findUnique({
          where: { id: sent.runId },
          select: { status: true },
        }),
      90_000,
    );
    expect(run.status).toBe("completed");
    const snap = await rpc<Snap>(handles.app, cookie, "threads/get", { botId: botRes.id });
    const blob = JSON.stringify(snap);
    expect(blob).not.toMatch(/sk-or-/i);
    const file = await rpc<{ content: string }>(handles.app, cookie, "computer/readFile", {
      botId: botRes.id,
      path: "notes/result.txt",
    });
    expect(file.content).toBe("openrouter-ok");
  }, 120_000);
});

type App = { request: (input: string, init?: RequestInit) => Response | Promise<Response> };
type Snap = {
  messages: Array<{ role: string; blocks: unknown[] }>;
  run: { status: string } | null;
};

async function rpc<T>(app: App, cookie: string, proc: string, body: unknown = {}): Promise<T> {
  const res = await app.request(`/rpc/${proc}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin: "http://127.0.0.1:5173" },
    body: JSON.stringify({ json: body }),
  });
  const parsed = (await res.json()) as { json?: T; error?: { message?: string } };
  if (res.status >= 400 || parsed.error)
    throw new Error(`${proc} ${res.status}: ${parsed.error?.message ?? "failed"}`);
  return parsed.json as T;
}

async function waitForRun(load: () => Promise<{ status: string } | null>, ms: number) {
  const start = Date.now();
  let last: { status: string } | null = null;
  while (Date.now() - start < ms) {
    last = await load();
    if (last && isTerminal(last.status as RunStatus)) return last;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`timeout waiting for live model turn: ${last?.status ?? "not found"}`);
}
