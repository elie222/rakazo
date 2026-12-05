import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { expect, it, vi } from "vitest";
import { createOpenAiCompatibleFetch } from "./pi-openai-compatible-provider.js";

it("checks TLS again when the default trust store removes the gateway certificate", async () => {
  const directory = mkdtempSync(join(tmpdir(), "gateway-tls-test-"));
  const keyPath = join(directory, "key.pem");
  const certPath = join(directory, "cert.pem");
  const originalTrust = getCACertificates("default");
  let server: ReturnType<typeof createHttpsServer> | undefined;
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-batch",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "2",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
      ],
      { stdio: "ignore" },
    );
    const cert = readFileSync(certPath, "utf8");
    server = createHttpsServer({ cert, key: readFileSync(keyPath) }, (_request, response) =>
      response.end("{}"),
    );
    const gateway = server;
    let connections = 0;
    gateway.on("secureConnection", () => connections++);
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const url = `https://127.0.0.1:${(gateway.address() as AddressInfo).port}/v1/models`;
    const fetchModels = createOpenAiCompatibleFetch(undefined, undefined, { allowPrivate: true });
    vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "1");
    setDefaultCACertificates([...originalTrust, cert]);
    await (await fetchModels(url)).text();
    await (await fetchModels(url)).text();
    expect(connections).toBe(1);

    setDefaultCACertificates(originalTrust);
    await expect(fetchModels(url)).rejects.toMatchObject({
      cause: { code: "DEPTH_ZERO_SELF_SIGNED_CERT" },
    });
  } finally {
    setDefaultCACertificates(originalTrust);
    vi.unstubAllEnvs();
    server?.closeAllConnections();
    server?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
