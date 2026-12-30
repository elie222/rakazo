import { createServer } from "node:http";
import type { AddressInfo, TcpNetConnectOpts } from "node:net";
import net from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { createCheckedProxyDispatcher } from "./proxy-dispatcher.js";
import { dispatcherFetch } from "./undici-fetch.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("gives each address of a connect longer than Node's default before trying the next", async () => {
  for (const name of ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY"])
    vi.stubEnv(name, "");
  const server = createServer((_request, response) => response.end("ok"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const connect = vi.spyOn(net, "connect");
  const dispatcher = createCheckedProxyDispatcher(
    async () => [{ address: "127.0.0.1", family: 4 }],
    () => {},
  );
  try {
    const response = await dispatcherFetch(`http://connector.example:${port}/`, {
      dispatcher,
    } as RequestInit);
    expect(await response.text()).toBe("ok");
    // The spy is typed from the last overload, `connect(path)`; undici passes options.
    const options = connect.mock.calls[0]?.[0] as unknown as TcpNetConnectOpts;
    expect(options.autoSelectFamilyAttemptTimeout).toBeGreaterThan(
      net.getDefaultAutoSelectFamilyAttemptTimeout(),
    );
  } finally {
    await dispatcher.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
