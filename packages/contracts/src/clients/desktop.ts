import type { PageAbility } from "../artifacts/page-abilities.js";
import type { AppIcon } from "./app-icons.js";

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
}

export interface RakazoDesktopOAuthCallback {
  code: string;
  state?: string;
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

/** What a Notch avatar needs to be drawn like the app's: `color` is the bot's avatar value, or a thumbnail of its photo. */
export interface DesktopNotchAvatar {
  id: string;
  color: string;
  avatarSet?: "organic" | "rakazo";
  /** The Pose the app resolves for this bot: idle, reading, writing, thinking, computer, working, waiting or error. */
  pose: string;
}

/** What the Notch shows, already in the page's language: the Notch window has no translations. */
export interface DesktopNotchState {
  /** Chats Working or Needs you, in every Space, not only the rows shown. */
  count: number;
  /** How many of them Need you. */
  waiting: number;
  /** One per chat, Needs you first, at most eight. */
  rows: {
    chatKey: string;
    /** The Space the chat is in, for opening it. */
    spaceId: string;
    title: string;
    line: string;
    status: "working" | "waiting";
    /** Only for chats in a Space other than the open one. */
    spaceName?: string;
    /** The bot, or the bot that speaks for a group. */
    avatar: DesktopNotchAvatar;
    /** A group's members, at most three. */
    members?: DesktopNotchAvatar[];
    /** The request, when the app knows it: not for other Spaces' chats. */
    prompt?: string;
    /** When it began or last changed (ISO), for the time it has been at work. */
    since?: string;
  }[];
  /** Chats beyond `rows`. */
  more?: number;
  /** The app's language, for the time the Notch writes itself. */
  locale?: string;
  /** The chat that just began to need the user; the Notch opens on it for a few seconds. */
  alert?: string;
}

/** Where the Notch hangs from, as main tells its page. */
export type DesktopNotchEdge =
  | { kind: "notch"; notch: { width: number; height: number } }
  | { kind: "plain" }
  | { kind: "windows" };

/** The chat a Notch click opens. */
export interface DesktopNotchChat {
  spaceId: string;
  chatKey: string;
}

/** What the Notch window's own page may do: listen to main, and say whether the pointer is over the shape. */
export interface RakazoNotch {
  onState: (listener: (state: DesktopNotchState | null) => void) => void;
  onEdge: (listener: (edge: DesktopNotchEdge) => void) => void;
  /** Only the shape takes the pointer; the rest of the window lets clicks through. */
  pointer: (inside: boolean) => Promise<void>;
  /** A click on a chat: the app window opens it. */
  open: (chat: DesktopNotchChat) => Promise<void>;
}

export interface RakazoDesktop {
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
  /** Optional for compatibility with older desktop releases. */
  badge?: {
    set: (count: number) => Promise<boolean>;
  };
  /** Absent on older desktop releases and on Linux. Null hides the Notch. */
  notch?: {
    set: (state: DesktopNotchState | null) => Promise<boolean>;
    /** Absent on older desktop releases: the Notch was not clickable then. */
    onOpenChat?: (listener: (chat: DesktopNotchChat) => void) => () => void;
  };
  computer?: {
    /** Native main persists host choice through its local capability, never a user session. */
    managesHostChoice?: boolean;
    requestAccess: () => Promise<boolean>;
    revokeAccess: () => Promise<void>;
    onConfigure: (listener: () => void) => () => void;
  };
  /** Optional for compatibility with older desktop releases. */
  device?: {
    /** Null when the app shows its own local server. */
    state: () => Promise<RakazoDesktopDevice | null>;
    /** Turning it on asks with a native prompt the page cannot answer. */
    setAllowed: (allowed: boolean) => Promise<RakazoDesktopDevice | null>;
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
  /** Optional for compatibility with older desktop releases. */
  passkeys?: {
    /** Relying parties this build is associated with for system passkeys (macOS); others fail. */
    rpIds: () => Promise<string[]>;
  };
  /** Absent on older desktop releases. */
  server?: {
    /** Opens the desktop setup window to pick another Rakazo server. */
    change: () => Promise<void>;
  };
  /** Absent on older desktop releases, which have no Settings… menu item. */
  settings?: {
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
     * Codes captured from that browser's redirect to the app callback, which has
     * no app session of its own. Returns an unsubscribe function.
     */
    onOAuthCallback: (listener: (callback: RakazoDesktopMcpOAuthCallback) => void) => () => void;
  };
  platform: string;
  /** Absent on older frameless releases, which still need in-app controls. */
  nativeWindowFrame?: boolean;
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
