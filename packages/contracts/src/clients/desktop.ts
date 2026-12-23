import type { PageAbility } from "../artifacts/page-abilities.js";
import type {
  LocalComputerResourcesRequest,
  LocalComputerResourcesState,
} from "../computers/local-resources-host.js";
import type { MacMessagesOperation } from "../mac-messages/mac-messages.js";
import type {
  CalendarOperation,
  CalendarResponse,
} from "../personal-calendar/personal-calendar.js";
import type { ContactsOperation } from "../personal-contacts/personal-contacts.js";
import type { LocationOperation } from "../personal-location/personal-location.js";
import type { MailOperation } from "../personal-mail/personal-mail.js";
import type { NotesOperation } from "../personal-notes/personal-notes.js";
import type { AppIcon } from "./app-icons.js";
import type {
  RakazoDesktopPointAsk,
  RakazoDesktopPointAskPrefs,
  RakazoDesktopPointAskSettings,
} from "./desktop-point-ask.js";
import type { RakazoDesktopPhoneAccess } from "./phone-pairing.js";

/**
 * `unsupported` covers an unpackaged build and a repository with no published releases, which is
 * the normal state for a fork. It is not an error the user needs to act on. Automatic checks stay
 * frozen after an empty feed; a manual check may retry when the install itself supports updates.
 */
export type DesktopUpdatePhase =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready"
  | "installing"
  | "unsupported"
  | "error";

export interface DesktopUpdateState {
  phase: DesktopUpdatePhase;
  /** The installed desktop release, which can drift from the server this app points at. */
  currentVersion: string;
  availableVersion: string | null;
  /** Download progress 0-100, only while `downloading`. */
  percent: number | null;
  message: string | null;
  checkedAt: string | null;
}

export interface RakazoDesktopUpdate {
  state: () => Promise<DesktopUpdateState>;
  check: () => Promise<DesktopUpdateState>;
  download: () => Promise<DesktopUpdateState>;
  /** Quits and relaunches into the downloaded release; only useful once `phase` is `ready`. */
  install: () => Promise<DesktopUpdateState>;
  /** Content-free signal fired whenever the updater state changes; absent on older desktop shells. */
  onChange?: (listener: () => void) => () => void;
}

export interface RakazoDesktopOAuthCallback {
  code: string;
  state?: string;
}

/** A single sign-on attempt the desktop app started: the nonce names it, the challenge rides on its return link. */
export interface RakazoDesktopSsoAttempt {
  nonce: string;
  /** Hash of the verifier the app keeps, which alone can swap the code the return carries. */
  challenge: string;
}

/** Where a single sign-in the app started in the browser ended: an app page, `error` included. */
export interface RakazoDesktopSsoResult {
  /** Older shells return only the URL, whose destination may have its own error parameter. */
  signedIn?: boolean;
  nonce: string;
  /** Same origin as the page that started the sign-in. */
  url: string;
}

/**
 * A per-server MCP sign-in window is named this prefix plus its server id, so
 * the desktop shell can give it that server's own browser session.
 */
export const MCP_SIGNIN_WINDOW_PREFIX = "rakazo-mcp-signin:";

/** A code the app's own MCP callback page carried, captured before that page loads. */
export interface RakazoDesktopMcpOAuthCallback {
  serverId: string;
  /** Null when the provider refused or the user declined. */
  code: string | null;
  state: string;
}

export interface RakazoDesktopDevice {
  /** Null until paired. */
  deviceId: string | null;
  name: string;
  allowed: boolean;
}

/**
 * What the system recognizer reports for one listening session, shaped after Web Speech:
 * `result` carries the session's whole text so far, `error` a Web Speech error code,
 * and `end` always comes last.
 */
export type RakazoDesktopSpeechEvent =
  | { session: number; type: "result"; text: string }
  | { session: number; type: "error"; error: string }
  | { session: number; type: "end" };

/**
 * Electron sets this on Mac app RPCs. The reserved Sec- prefix prevents browser scripts from
 * setting it. It identifies a transport, not a credential or a substitute for device consent.
 */
export const NATIVE_DEVICE_HEADER = "sec-rakazo-native-device";

/**
 * One server request for an app on this Mac. `kind` picks the handler in the desktop main
 * process; `operation` is that kind's own server contract, which the handler validates again.
 */
export type RakazoDesktopMacAppRequest =
  | { kind: "calendar"; operation: CalendarOperation }
  | { kind: "reminders"; operation: CalendarOperation }
  | { kind: "notes"; operation: NotesOperation }
  | { kind: "messages"; operation: MacMessagesOperation }
  | { kind: "contacts"; operation: ContactsOperation }
  | { kind: "mail"; operation: MailOperation }
  | { kind: "location"; operation: LocationOperation };

/** Every kind answers in the device request shape the server already checks. */
export type RakazoDesktopMacAppResponse = CalendarResponse;

/** Only the server decides that a request expired. */
export type RakazoDesktopMacAppFailure = {
  status: Exclude<CalendarResponse["status"], "ok" | "expired">;
};

/** App menu items the page carries out; each matches a shortcut the page also handles itself. */
export const DESKTOP_MENU_COMMANDS = [
  "new",
  "command-menu",
  "search",
  "toggle-sidebar",
  "back",
  "forward",
  "next-bot",
  "previous-bot",
  "new-group",
  "integrations",
  "chat-panel",
  "shortcuts",
  "find",
] as const;

export type DesktopMenuCommand = (typeof DESKTOP_MENU_COMMANDS)[number];

export function isDesktopMenuCommand(value: unknown): value is DesktopMenuCommand {
  return (DESKTOP_MENU_COMMANDS as readonly unknown[]).includes(value);
}

export interface RakazoDesktopPageApp {
  appId: string;
  pageId: string;
  title: string;
}

export interface RakazoDesktopPageAppInstall extends RakazoDesktopPageApp {
  /** The app's own token from `pageApps.install`; only the desktop's main process keeps it. */
  token: string;
  abilities: PageAbility[];
  /** Square PNGs, base64, at each icon size the platform wants. */
  icon: { size: number; png: string }[];
}

export const DESKTOP_RECENT_BOTS_LIMIT = 5;

export interface DesktopRecentBot {
  id: string;
  name: string;
  unread: boolean;
  /** A 32 × 32 PNG data URL generated by the renderer. */
  icon?: string;
}

export interface RakazoDesktop {
  /** Older releases intercept browser navigation without reporting launch failures. */
  openCheckout?: (url: string) => Promise<boolean>;
  /** Optional for older desktop releases. Returns false when the native write is refused. */
  clipboard?: {
    writeText: (text: string) => Promise<boolean>;
  };
  /** Absent on older desktop releases. */
  appIcon?: {
    get: () => Promise<AppIcon>;
    /** False when the icon could not be applied or saved. */
    set: (icon: AppIcon) => Promise<boolean>;
  };
  /** Absent on older desktop releases, whose native frame ignores in-app light/dark switches. */
  appearance?: {
    set: (preference: "system" | "light" | "dark") => Promise<void>;
  };
  /** Optional for compatibility with older desktop releases. */
  badge?: {
    set: (count: number) => Promise<boolean>;
  };
  /** Absent on older desktop releases. */
  bots?: {
    /** True where the page offers Quit and Stop Bots: off on macOS, whose app menu has it. */
    quitAndStopAvailable: () => Promise<boolean>;
    /** Stops the bots this app runs, then quits; a failed stop leaves the app open. */
    quitAndStop: () => Promise<void>;
  };
  computer?: {
    /** Native main persists host choice through its local capability, never a user session. */
    managesHostChoice?: boolean;
    requestAccess: () => Promise<boolean>;
    revokeAccess: () => Promise<void>;
    /**
     * Reads or writes the local computer resource defaults through native main's private
     * capability: `{}` reads, `{ resources }` saves and `{ resources: null }` resets. Null when
     * the app-managed native local instance does not support local resources, from a remote
     * server's window, or on older desktop releases. Never carries the local settings token.
     */
    localResources?: (
      input: LocalComputerResourcesRequest,
    ) => Promise<LocalComputerResourcesState | null>;
    /**
     * Confirms natively in the managed local window, then restarts the app-managed native local
     * stack: its server, bots, database and app-owned computer runtime. Refused while local
     * computers, unrelated containers or another runtime use it, from any other window or stack,
     * and absent on older desktop releases.
     */
    restartLocalRuntime?: () => Promise<void>;
    onConfigure: (listener: () => void) => () => void;
  };
  /** Optional for compatibility with older desktop releases. */
  device?: {
    /** Null when the app shows its own local server. */
    state: () => Promise<RakazoDesktopDevice | null>;
    /** Turning it on asks with a native prompt the page cannot answer. */
    setAllowed: (allowed: boolean) => Promise<RakazoDesktopDevice | null>;
    /** The native app confirms approved sites before granting the bot a browser route. */
    setBrowserEgress?: (botId: string, hosts: string[]) => Promise<string | null>;
  };
  /** Absent on older desktop releases, whose menus carry no app commands. */
  menu?: {
    onCommand: (listener: (command: DesktopMenuCommand) => void) => () => void;
  };
  /** False for local builds, whose errors must not reach production reporting. Absent on older releases. */
  monitoring?: {
    enabled: () => Promise<boolean>;
  };
  /** Optional for compatibility with older desktop releases. */
  locale?: {
    /** The language the page shows, so the app's own menus, dialogs and setup window follow it. */
    set: (locale: string) => Promise<void>;
  };
  /**
   * Pages installed as their own apps. Absent where the desktop cannot install them: other
   * platforms, unpackaged builds and older releases.
   */
  pageApps?: {
    /** False when the app could not be made; nothing is left behind then. */
    install: (input: RakazoDesktopPageAppInstall) => Promise<boolean>;
    installed: () => Promise<RakazoDesktopPageApp[]>;
    open: (appId: string) => Promise<boolean>;
    /** Removes the app and revokes its token. */
    uninstall: (appId: string) => Promise<boolean>;
  };
  /**
   * Private Mac requests. Absent on other platforms and older releases.
   */
  macApps?: {
    /**
     * Asks macOS for access and the person for confirmation. A ticket lets `perform` run the
     * request once, from this page only; anything else is the answer to report.
     */
    prepare: (
      request: RakazoDesktopMacAppRequest & {
        botId: string;
        remainingMs: number;
        id: string;
        runId: string;
        threadId: string;
        deviceKey: string;
        spaceId: string | null;
      },
    ) => Promise<{ ticket: string } | RakazoDesktopMacAppFailure>;
    cancel: (id: string) => Promise<void>;
    perform: (ticket: string) => Promise<RakazoDesktopMacAppResponse>;
  };
  /** Optional for compatibility with older desktop releases. */
  passkeys?: {
    /** Relying parties this build is associated with for system passkeys (macOS); others fail. */
    rpIds: () => Promise<string[]>;
  };
  pointAsk?: RakazoDesktopPointAsk;
  pointAskSettings?: {
    onSetup?: (listener: () => void) => () => void;
    setup?: (
      action:
        | "try"
        | "dismiss"
        | "continue"
        | "accessibility"
        | "screen"
        | "finish"
        | "close"
        | "forgetLive",
      accelerator?: string,
    ) => Promise<RakazoDesktopPointAskSettings | null>;
    get: () => Promise<RakazoDesktopPointAskSettings>;
    set: (prefs: RakazoDesktopPointAskPrefs) => Promise<RakazoDesktopPointAskSettings | null>;
  };
  /** Absent on older desktop releases or remote servers; manages explicit phone access for This computer. */
  phoneAccess?: RakazoDesktopPhoneAccess;
  /** macOS builds that can get notifications while closed. Absent elsewhere and on older releases. */
  push?: {
    /** The token for this app's server to push to; null when this build cannot get one. */
    token: () => Promise<string | null>;
    /** The chat a notification click opened the app for, once. */
    takeOpened: () => Promise<{
      botId: string;
      threadId: string;
      spaceId?: string;
      groupId?: string;
      externalConversationId?: string;
    } | null>;
  };
  /** Absent on older desktop releases. */
  server?: {
    /** Opens the desktop setup window to pick another Rakazo server. */
    change: () => Promise<void>;
    /** Origins of the other servers this app has used, most recent first. Absent on older releases. */
    saved?: () => Promise<string[]>;
    /** Opens one of `saved`; any other address is refused. Absent on older releases. */
    switch?: (serverUrl: string) => Promise<void>;
    /** Opens or focuses a saved server without replacing the current window. */
    openWindow?: (serverUrl: string) => Promise<void>;
  };
  /** Absent on older desktop releases, which have no Settings… menu item. */
  settings?: {
    onComputer?: (listener: () => void) => () => void;
    /** The app menu's Settings… item; the OS claims Cmd+, before any page keydown can. */
    onOpen: (listener: () => void) => () => void;
  };
  /**
   * The operating system's own speech recognition, so dictation needs no provider key.
   * Absent on platforms without one and on older desktop releases.
   */
  speech?: {
    /** Listens in `language` until stopped. False when refused; no events follow then. */
    start: (language: string, session: number) => Promise<boolean>;
    /** Ends the utterance: its final text and `end` still arrive. */
    stop: (session: number) => Promise<void>;
    abort: (session: number) => Promise<void>;
    onEvent: (listener: (event: RakazoDesktopSpeechEvent) => void) => () => void;
  };
  /**
   * The browser each MCP server signs in through. Every server gets its own
   * cookie jar, so one provider account never leaks into another server's
   * sign-in. Absent on older desktop releases, which share the app's session.
   */
  mcpBrowser?: {
    /** Empties that jar, cache included, so the next sign-in looks like a first visit. */
    clear: (serverId: string) => Promise<void>;
    /**
     * Opens the MCP sign-in in the user's default browser, returning via `rakazo://mcp-oauth`
     * or a temporary loopback listener. Absent where `rakazo://` links do not return to this
     * app or on older desktop releases, which sign in through an in-app popup.
     */
    open?: (serverId: string, authorizationUrl: string, sessionId: string) => Promise<void>;
    /** Ends an in-flight system-browser MCP sign-in attempt. */
    cancel?: (sessionId: string) => Promise<void>;
    /**
     * Codes captured from the system browser or a legacy per-server popup.
     * Returns an unsubscribe function.
     */
    onOAuthCallback: (listener: (callback: RakazoDesktopMcpOAuthCallback) => void) => () => void;
  };
  platform: string;
  /** Absent on older frameless releases, which still need in-app controls. */
  nativeWindowFrame?: boolean;
  /** Available in desktop releases with the macOS menu bar bot list. */
  tray?: {
    setRecentBots: (bots: DesktopRecentBot[]) => Promise<void>;
    onOpenBot: (listener: (botId: string) => void) => () => void;
  };
  window: {
    close: () => Promise<void>;
    minimize: () => Promise<void>;
    toggleMaximize: () => Promise<void>;
    state: () => Promise<{ minimized: boolean; maximized: boolean; fullScreen: boolean }>;
  };
  update: RakazoDesktopUpdate;
  oauth: {
    /**
     * Open system-browser auth. A redirect_uri must be HTTP loopback with state;
     * URLs without a redirect use backend polling. Optional for older desktops.
     */
    open?: (authorizationUrl: string) => Promise<void>;
    cancel?: (authorizationUrl: string) => Promise<void>;
    /**
     * Authorization codes captured from the system browser or a legacy popup.
     * Returns an unsubscribe function.
     */
    onCallback: (listener: (callback: RakazoDesktopOAuthCallback) => void) => () => void;
  };
  /**
   * Single sign-on through the user's browser, where an identity provider's passkey prompt can
   * complete: the in-app popup cannot serve a passkey for a domain other than Rakazo's own.
   * Absent when the app is not the default handler for rakazo:// links.
   */
  sso?: {
    /**
     * Starts a sign-in attempt. The app keeps the verifier that answers the challenge, so this page
     * cannot swap the one-time code the return carries for a session.
     */
    prepare: () => Promise<RakazoDesktopSsoAttempt>;
    /** Older desktop builds only signal completion after the session exchange. */
    onCallback?: (listener: (nonce: string) => void) => () => void;
    /** Opens the provider's sign-in in the default browser for a prepared attempt. The result arrives through `onComplete`. */
    open: (authorizationUrl: string, nonce: string) => Promise<void>;
    /** Ends this attempt (all in the calling window if omitted) and waits for cookie cleanup. */
    cancel: (nonce?: string) => Promise<void>;
    /** The browser returned to the app with the finished sign-in. Returns an unsubscribe function. */
    onComplete: (listener: (result: RakazoDesktopSsoResult) => void) => () => void;
  };
}

/**
 * How the desktop app was pointed at a Rakazo server during first-run setup.
 * `new` is the Docker Compose stack this app installs and runs on the same computer.
 */
export type DesktopInstanceMode = "new" | "existing";

export interface DesktopSetup {
  mode: DesktopInstanceMode;
  serverUrl: string;
  /** Sent with every request to an existing server, such as an access proxy's credentials. */
  headers?: Record<string, string>;
}

export interface DesktopSetupState {
  defaultLocalUrl: string;
  /** Hosted Rakazo origin, saved as an `existing` server when chosen. */
  cloudUrl: string;
  saved: DesktopSetup | null;
  /** Present when a saved or newly selected server could not be reopened. */
  error?: string;
}

export interface DesktopReachability {
  ok: boolean;
  /** HTTP status when the server answered, absent when it could not be reached. */
  status?: number;
  /** Normalized URL that was probed, absent when the input was not a usable URL. */
  url?: string;
  error?: string;
}

export interface DesktopStackProbeResponse {
  ok: true;
  imageTag: string;
}

/**
 * Lifecycle of the Docker Compose stack the desktop app manages for mode `new`.
 * `docker-missing` and `docker-not-running` wait for the person to act; `ready` and
 * `failed` are terminal until the next start.
 */
export type DesktopLocalStackPhase =
  | "idle"
  | "checking-docker"
  | "docker-missing"
  | "docker-not-running"
  | "preparing"
  | "pulling"
  | "starting"
  | "waiting-healthy"
  | "ready"
  | "failed";

export interface DesktopLocalStackState {
  phase: DesktopLocalStackPhase;
  /** One actionable sentence; null while the stack is progressing normally. */
  message: string | null;
  /** Bounded tail of docker output for the current attempt. */
  output: string[];
  /** Bytes pulled per image layer in the current attempt; the sum is the only progress Docker reports. */
  layerBytes: Record<string, number>;
  /** Full size of each download whose size is known in advance; Docker layers never have one. */
  layerTotals: Record<string, number>;
  /** Image tag this app launches (`v<app version>` for installed builds, `edge` otherwise). */
  imageTag: string;
}

/** The official Docker download for this platform (an installer, or Linux install docs). */
export type DesktopSetupLink = "docker-download";

/**
 * Bridge exposed only to the first-run setup window. The app window keeps the
 * narrower `rakazoDesktop` bridge so a connected server can never re-point the app.
 */
export interface RakazoSetup {
  /** Used only to reserve space for native window controls in the local setup UI. */
  platform: string;
  /** False where the app cannot run its own server, so setup offers only a remote one. */
  thisComputer: boolean;
  /** The page's language and its translations, keyed by the English text; empty for English. */
  locale: { lang: string; dir: "ltr" | "rtl"; messages: Readonly<Record<string, string>> };
  state: () => Promise<DesktopSetupState>;
  test: (url: string, headers?: Record<string, string>) => Promise<DesktopReachability>;
  save: (setup: DesktopSetup) => Promise<{ ok: boolean; error?: string }>;
  quit: () => Promise<void>;
  /** Opens the Docker download in the system browser; the person runs the installer. */
  openLink: (link: DesktopSetupLink) => Promise<void>;
  /** The Docker Compose stack this app installs and runs for mode `new`. */
  stack: {
    state: () => Promise<DesktopLocalStackState>;
    /** Starts (or retries) the stack; a no-op while a start is already in flight. */
    start: () => Promise<DesktopLocalStackState>;
    /** Fires on every state change so progress never depends on a renderer timer. */
    onChange: (listener: (state: DesktopLocalStackState) => void) => void;
  };
}
