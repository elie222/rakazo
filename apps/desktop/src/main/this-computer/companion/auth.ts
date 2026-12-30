import { Agent, request } from "node:http";
import { LOCAL_SIGNUP_COOKIE, localSignupKey } from "@rakazo/core/node/local-signup";
import { PROBE_RESPONSE_LIMIT_BYTES } from "../../setup/setup-config.js";
import { proveNativeStack } from "../stack-identity-request.js";

export interface Registration {
  name: string;
  email: string;
  password: string;
}

export type AuthAnswer = "open" | "closed" | "registered" | "verify-email" | "failed";

/** Never give a client the local signup capability, the stack token, or an auth response.
 * A listener can change between requests. Send credentials only on the proven socket. */
export async function localRegistration(
  origin: string,
  imageTag: string,
  token: string,
  account: Registration | undefined,
  signal: AbortSignal,
  agent = new Agent({ keepAlive: true, maxSockets: 1 }),
): Promise<AuthAnswer> {
  try {
    const proof = await proveNativeStack(origin, token, signal, agent);
    if (!proof || proof.imageTag !== imageTag || proof.socket.destroyed) return "failed";
    return await new Promise<AuthAnswer>((resolve) => {
      const path = account ? "/api/auth/sign-up/email" : "/api/auth/capabilities";
      const req = request(
        origin + path,
        { method: account ? "POST" : "GET", agent, signal },
        async (res) => {
          try {
            if (account) {
              if (res.statusCode === 200) return resolve("registered");
              if (res.statusCode === 202) return resolve("verify-email");
            } else if (res.statusCode === 200) {
              let length = 0;
              const body: Buffer[] = [];
              for await (const chunk of res) {
                length += chunk.length;
                if (length > PROBE_RESPONSE_LIMIT_BYTES) return resolve("failed");
                body.push(chunk);
              }
              const data = JSON.parse(Buffer.concat(body).toString("utf8"));
              return resolve(
                data?.registrationOpen === true && data.passwordAuth === true ? "open" : "closed",
              );
            }
            resolve("failed");
          } catch {
            resolve("failed");
          } finally {
            res.destroy();
          }
        },
      );
      req.on("error", () => resolve("failed"));
      req.once("socket", (socket) => {
        if (signal.aborted || socket !== proof.socket || !req.reusedSocket) {
          req.destroy();
          return resolve("failed");
        }
        req.setHeader("Origin", origin);
        req.setHeader("Cookie", `${LOCAL_SIGNUP_COOKIE}=${localSignupKey(token)}`);
        if (account) {
          req.setHeader("Content-Type", "application/json");
          req.setHeader("x-rakazo-signup-surface", "desktop");
          req.end(JSON.stringify(account));
        } else req.end();
      });
    });
  } finally {
    agent.destroy();
  }
}
