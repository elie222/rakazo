import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { JobPublisher, NotificationProvider, RealtimeFanout } from "@rakazo/adapter-kit";
import type { UserDeviceGateway } from "@rakazo/adapters";
import { configuredPhoneCalls, PhoneCallBridge } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { ThreadEvents } from "@rakazo/db";
import type { Hono } from "hono";
import { isTrustedOrigin } from "../auth/trusted-origins.js";
import { apiLiveVoice } from "../calls/app-live-voice.js";
import type { VoiceDeps } from "../calls/voice.js";
import type { AppEnv } from "../env.js";
import { allowPhoneHandover } from "../http/drain.js";
import type { RouterDeps } from "../router.js";
import { mountPhoneCallWebhooks } from "./phone-call-routes.js";
import { openPhoneCallRealtime } from "./phone-call-voice.js";

type UpgradeListener = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;

/**
 * The API's side of phone calls: the service, the provider's callbacks, and the bridge that
 * carries the audio of the calls this process holds. All are absent without telephony.
 */
export async function apiPhoneCalls(
  deps: VoiceDeps & {
    events: ThreadEvents;
    jobs: JobPublisher;
    realtime: RealtimeFanout;
    notifications?: NotificationProvider;
    env: Pick<
      AppEnv,
      "apiUrl" | "publishedInboundOrigin" | "phoneCallsEnabled" | "webOrigin" | "authUrl"
    >;
  },
) {
  const service = await configuredPhoneCalls({
    ...deps,
    publicOrigin: deps.env.publishedInboundOrigin ?? deps.env.apiUrl,
  });
  const bridge =
    service &&
    new PhoneCallBridge({
      prisma: deps.prisma,
      jobs: deps.jobs,
      realtime: deps.realtime,
      service,
      onAuthenticated: allowPhoneHandover,
      openRealtime: (owner, request) => openPhoneCallRealtime(deps, owner, request),
    });
  let closeLiveVoice: (() => Promise<void>) | undefined;
  return {
    service,
    /**
     * Mounts the provider's callbacks and returns the `upgrade` listeners: the main one takes
     * phone audio, live voice chat, and desktop device sockets, and the inbound-only one phone
     * audio alone.
     */
    serve(
      app: Hono,
      devices: { handleUpgrade: UpgradeListener } | undefined,
      {
        routerDeps: router,
        sessionActor: authenticate,
        botUserDevices: userDevices,
      }: {
        routerDeps: RouterDeps;
        sessionActor: (request: Request) => Promise<Actor | null>;
        botUserDevices?: UserDeviceGateway;
      },
    ): { handleUpgrade?: UpgradeListener; handleInboundUpgrade?: UpgradeListener } {
      const liveVoice = apiLiveVoice(
        deps.env.phoneCallsEnabled,
        {
          ...deps,
          router,
          authenticate,
          userDevices,
          trustedOrigin: (origin) => isTrustedOrigin(origin, deps.env),
        },
        devices,
      );
      closeLiveVoice = liveVoice.close;
      if (!service || !bridge) return { handleUpgrade: liveVoice.upgrade?.handleUpgrade };
      mountPhoneCallWebhooks(app, service);
      return {
        handleUpgrade: (request, socket, head) => {
          if (bridge.handleUpgrade(request, socket, head)) return;
          if (liveVoice.upgrade) liveVoice.upgrade.handleUpgrade(request, socket, head);
          else socket.destroy();
        },
        handleInboundUpgrade: (request, socket, head) => {
          if (!bridge.handleUpgrade(request, socket, head)) socket.destroy();
        },
      };
    },
    /** Hands every live call to another process before this one stops. */
    drain: async () => {
      await Promise.all([bridge?.drain(), closeLiveVoice?.()]);
    },
  };
}
