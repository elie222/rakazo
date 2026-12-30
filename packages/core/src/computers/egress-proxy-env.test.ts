import { describe, expect, it } from "vitest";
import { buildComputerEgressProxyEnv, parseEgressProxyUrl } from "./egress-proxy-env.js";

describe("computer egress proxy env helpers", () => {
  it("accepts http, https, socks5, and socks5h proxy URLs only", () => {
    expect(parseEgressProxyUrl("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
    expect(parseEgressProxyUrl("socks5://proxy.example:1080")).toBe("socks5://proxy.example:1080");
    expect(parseEgressProxyUrl("ftp://proxy.example:21")).toBeNull();
    expect(parseEgressProxyUrl("not-a-url")).toBeNull();
    expect(parseEgressProxyUrl("   ")).toBeNull();
  });

  it("builds upper/lowercase proxy vars and optional CA bundle vars", () => {
    expect(buildComputerEgressProxyEnv({})).toEqual({});
    expect(
      buildComputerEgressProxyEnv({
        proxyUrl: "http://proxy.internal:3128",
        caCertPath: "/etc/ssl/certs/custom-ca.pem",
      }),
    ).toEqual({
      HTTP_PROXY: "http://proxy.internal:3128",
      HTTPS_PROXY: "http://proxy.internal:3128",
      ALL_PROXY: "http://proxy.internal:3128",
      NO_PROXY: "localhost,127.0.0.1,::1",
      http_proxy: "http://proxy.internal:3128",
      https_proxy: "http://proxy.internal:3128",
      all_proxy: "http://proxy.internal:3128",
      no_proxy: "localhost,127.0.0.1,::1",
      SSL_CERT_FILE: "/etc/ssl/certs/custom-ca.pem",
      CURL_CA_BUNDLE: "/etc/ssl/certs/custom-ca.pem",
      GIT_SSL_CAINFO: "/etc/ssl/certs/custom-ca.pem",
      REQUESTS_CA_BUNDLE: "/etc/ssl/certs/custom-ca.pem",
      PIP_CERT: "/etc/ssl/certs/custom-ca.pem",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/custom-ca.pem",
    });
  });
});
