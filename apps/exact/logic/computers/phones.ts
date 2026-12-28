import { writeText } from "@exact/clipboard";
import type { PhonePairingCodeResponse, PhonePairingListResponse } from "@rakazo/contracts";
import { isLoopbackHost } from "@rakazo/contracts/network-host";
import { buildPhonePairingUrl, normalizeHttpsOrigin } from "@rakazo/contracts/phone-pairing";
import type { Sources } from "../../app.contract.d.ts";
import { Refusal, reply, rethrowBake, serverRequest } from "../api/client.ts";
import { capabilities } from "../auth/session.ts";
import { computerSettingsRequest } from "./provider.ts";

function pairingOrigin(server: string) {
  const origin = normalizeHttpsOrigin(server);
  if (!origin || origin !== server) return null;
  const host = new URL(origin).hostname.replace(/\.$/, "");
  return isLoopbackHost(host) || host === "0.0.0.0" || host === "[::]" ? null : origin;
}

export const phoneSources: Pick<
  Sources,
  "phonePairingEnabled" | "pairedPhones" | "copyPhoneLink" | "disconnectPhone"
> = {
  phonePairingEnabled: async ([server], store) =>
    !!pairingOrigin(server) && (await capabilities(store, server)).body.phonePairing === true,

  pairedPhones: async ([scope], store) => {
    const response = await serverRequest(
      store,
      "/api/auth/phone-pairing/list",
      { method: "GET", redirect: "error" },
      computerSettingsRequest(store, scope),
    );
    if (response.status === 404) return [];
    if (!response.ok) throw new Refusal("Could not load paired phones.");
    const { sessions } = (await response.json()) as PhonePairingListResponse;
    return sessions.map(({ sessionId, deviceName, createdAt }) => ({
      id: sessionId,
      name: deviceName,
      date: new Date(createdAt).toLocaleDateString("en-US", { dateStyle: "medium" }),
    }));
  },

  copyPhoneLink: ([scope], store) =>
    reply(async () => {
      const request = computerSettingsRequest(store, scope);
      const origin = pairingOrigin(request.base);
      if (!origin) throw new Refusal("Use an HTTPS address your phone can reach.");
      // Keep the one-use secret inside this operation, including when the server or clipboard fails.
      try {
        const response = await serverRequest(
          store,
          "/api/auth/phone-pairing/create",
          { method: "POST", body: {}, redirect: "error" },
          request,
        );
        if (!response.ok) throw new Refusal();
        const { code, expiresAt } = (await response.json()) as PhonePairingCodeResponse;
        if (
          typeof code !== "string" ||
          typeof expiresAt !== "string" ||
          !(Date.parse(expiresAt) > Date.now())
        )
          throw new Refusal();
        const link = buildPhonePairingUrl(origin, code);
        if (!link || computerSettingsRequest(store, scope).token !== request.token)
          throw new Refusal();
        await writeText(link);
      } catch (error) {
        rethrowBake(error);
        throw new Refusal("Could not copy a pairing link. Try again.");
      }
    }),

  disconnectPhone: ([scope, sessionId, all], store) =>
    reply(async () => {
      const response = await serverRequest(
        store,
        "/api/auth/phone-pairing/revoke",
        { method: "POST", body: all ? { all: true } : { sessionId }, redirect: "error" },
        computerSettingsRequest(store, scope),
      );
      if (!response.ok)
        throw new Refusal(
          all
            ? "Could not disconnect all phones. Try again."
            : "Could not disconnect the phone. Try again.",
        );
    }),
};
