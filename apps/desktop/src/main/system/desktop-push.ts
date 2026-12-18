/** The APNs environment a build's push entitlement names, from `RAKAZO_DESKTOP_PUSH`. */
export function desktopPushEnvironment(value: string | undefined) {
  return value === "production" || value === "development" ? value : undefined;
}

/**
 * Builds with `RAKAZO_DESKTOP_PUSH` set carry the push entitlement and the bundler inlines it, so
 * other builds never ask macOS for a token they cannot get.
 */
export const DESKTOP_PUSH_BUILD =
  process.platform === "darwin" && Boolean(desktopPushEnvironment(process.env.RAKAZO_DESKTOP_PUSH));

/** The chat a notification click opened the app for. */
type DesktopPushChat = {
  botId: string;
  threadId: string;
  spaceId?: string;
  groupId?: string;
  externalConversationId?: string;
};

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

/** Reads the chat from the `ready` event's launch info, when a notification opened the app. */
export function chatFromLaunch(launchInfo: unknown): DesktopPushChat | null {
  const userInfo =
    launchInfo && typeof launchInfo === "object" && "userInfo" in launchInfo
      ? (launchInfo as { userInfo?: unknown }).userInfo
      : undefined;
  if (!userInfo || typeof userInfo !== "object") return null;
  const data = userInfo as Record<string, unknown>;
  const botId = text(data.botId);
  const threadId = text(data.threadId);
  if (!botId || !threadId) return null;
  const spaceId = text(data.spaceId);
  const groupId = text(data.groupId);
  const externalConversationId = text(data.externalConversationId);
  return {
    botId,
    threadId,
    ...(spaceId ? { spaceId } : {}),
    ...(groupId ? { groupId } : {}),
    ...(externalConversationId ? { externalConversationId } : {}),
  };
}

/**
 * The app frame's view of push: the token to register with its server, and the chat a
 * notification click opened the app for, handed over once.
 */
export function createDesktopPush(options: { enabled: boolean; register: () => Promise<string> }) {
  let token: Promise<string | null> | undefined;
  let opened: DesktopPushChat | null = null;
  return {
    launched(launchInfo: unknown) {
      opened = chatFromLaunch(launchInfo);
    },
    token(): Promise<string | null> {
      if (!options.enabled) return Promise.resolve(null);
      // Concurrent windows share only the in-flight request. APNs can rotate a token between loads.
      token ??= options.register().finally(() => {
        token = undefined;
      });
      return token;
    },
    takeOpened() {
      if (!options.enabled) return null;
      const chat = opened;
      opened = null;
      return chat;
    },
  };
}
