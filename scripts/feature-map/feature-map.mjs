// What a person can do in Autobots, and where each client has it. Areas and entries run in the order a
// daily user meets them. Places are ids, never labels:
//   web: a route from App.tsx, `settings:<section>`, `overlay:<kind>`, `panel:<right panel>`, or a
//        file under apps/web/src for something no route or section names.
//   mobile: an Expo route file under apps/mobile/app, without its extension.
// `mobileGap` is set only where mobile differs from web.

export const areas = [
  {
    area: "Sign-in and account",
    features: [
      {
        id: "sign-in-password",
        name: "Sign in with email and password",
        web: ["/sign-in", "/sign-in/email"],
        mobile: ["sign-in"],
      },
      {
        id: "server-address",
        name: "Choose the server",
        web: [],
        mobile: ["server", "index"],
      },
      {
        id: "sign-in-other",
        name: "Sign in with a social account, passkey or single sign-on",
        web: ["components/account/SocialSignInButtons.tsx", "components/account/PasskeySignIn.tsx"],
        mobile: ["sign-in"],
      },
      {
        id: "sign-up",
        name: "Create an account",
        web: ["/sign-up", "/sign-up/email"],
        mobile: ["sign-in"],
      },
      {
        id: "password-reset",
        name: "Reset a forgotten password",
        web: ["/forgot-password", "/reset-password"],
        mobile: ["sign-in"],
        mobileGap: "Sends the reset email; the new password is set on the web.",
      },
      {
        id: "onboarding",
        name: "Onboarding",
        web: ["/onboarding/:step?"],
        mobile: [],
      },
      {
        id: "invites",
        name: "Accept an invitation or redeem a code",
        web: ["/invite/:token", "/join/:invitationId", "/redeem/:code?"],
        mobile: [],
      },
      {
        id: "referral",
        name: "Share a referral link",
        web: ["components/spaces/InviteDialog.tsx"],
        mobile: ["invite"],
      },
    ],
  },
  {
    area: "Chat list and Spaces",
    features: [
      {
        id: "chat-list",
        name: "Chats of a Space, pinned then newest, kept live",
        web: ["/app"],
        mobile: ["index"],
      },
      {
        id: "unread",
        name: "Unread and working markers",
        web: ["/app"],
        mobile: ["index"],
      },
      {
        id: "chat-organize",
        name: "Pin, snooze, archive and sections in the chat list",
        web: ["pages/shell/chat/chat-context-menu.tsx", "pages/shell/sidebar/snoozed-chats.tsx"],
        mobile: ["index"],
      },
      {
        id: "switch-space",
        name: "Switch Space",
        web: ["/app"],
        mobile: ["index"],
      },
      {
        id: "spaces-manage",
        name: "Create and manage Spaces",
        web: ["settings:spaces"],
        mobile: ["(settings)/spaces", "new-space"],
      },
      {
        id: "search",
        name: "Search chats and messages",
        web: ["pages/shell/sidebar/use-sidebar-search.ts", "pages/shell/chat/chat-find-bar.tsx"],
        mobile: ["search"],
      },
      {
        id: "command-menu",
        name: "Command menu",
        web: ["pages/shell/command-palette.tsx"],
        mobile: [],
        mobileGap: "n/a on a phone.",
      },
    ],
  },
  {
    area: "Chat",
    features: [
      {
        id: "transcript",
        name: "Transcript kept live, with day stamps",
        web: ["/app/:botId"],
        mobile: ["thread"],
      },
      {
        id: "older-messages",
        name: "Load earlier messages",
        web: ["/app/:botId"],
        mobile: ["thread"],
      },
      {
        id: "markdown",
        name: "Markdown, code and tables in replies",
        web: ["/app/:botId"],
        mobile: ["thread"],
      },
      {
        id: "send",
        name: "Send a message",
        web: ["/app/:botId"],
        mobile: ["thread"],
      },
      {
        id: "stop",
        name: "Stop a run",
        web: ["/app/:botId"],
        mobile: ["thread"],
      },
      {
        id: "asks",
        name: "Questions and approvals",
        web: ["/app/:botId"],
        mobile: ["thread"],
      },
      {
        id: "team-chat-asks",
        name: "Answer what a team-chat conversation's run waits on",
        web: ["/app/c/:conversationId"],
        mobile: [],
        mobileGap: "The chat app's link opens the web page in the phone's browser.",
      },
      {
        id: "tool-steps",
        name: "Tool steps behind a reply",
        web: ["/app/:botId"],
        mobile: ["thread"],
      },
      {
        id: "failed-run",
        name: "Failed run and retry",
        web: ["/app/:botId"],
        mobile: ["thread"],
      },
      {
        id: "attachments",
        name: "Attach files and pictures",
        web: ["/app/:botId"],
        mobile: ["thread"],
      },
      {
        id: "pictures-files",
        name: "Pictures and files in the transcript",
        web: ["/app/:botId", "pages/shell/chat/image-gallery.tsx"],
        mobile: ["thread", "image"],
      },
      {
        id: "skip-image",
        name: "Keep a sent image in chat while skipping it in later model turns",
        web: ["pages/shell/chat/message-hover-actions.tsx"],
        mobile: ["thread"],
      },
      {
        id: "inline-video",
        name: "Preview and play MP4 attachments in the transcript",
        web: ["pages/shell/chat/message-view.tsx", "components/messages/ArtifactFileCard.tsx"],
        mobile: ["thread"],
      },
      {
        id: "rich-cards",
        name: "Rich cards: charts, products, apps, helpers, pages",
        web: ["pages/shell/chat/message-cards.tsx", "pages/shell/chat/message-view.tsx"],
        mobile: ["thread"],
      },
      {
        id: "message-actions",
        name: "Copy, reply, quote selected text, react and read aloud on a message",
        web: [
          "pages/shell/chat/message-hover-actions.tsx",
          "pages/shell/chat/quote-selection-button.tsx",
        ],
        mobile: ["thread"],
      },
      {
        id: "message-pins",
        name: "Pin messages and jump to them in a chat",
        web: ["pages/shell/chat/message-pins.tsx"],
        mobile: ["thread"],
      },
      {
        id: "chat-model",
        name: "Pick the model for a chat",
        web: ["pages/shell/composer/composer-model-picker.tsx"],
        mobile: ["chat-model"],
      },
      {
        id: "clear-export",
        name: "Clear or export a conversation",
        web: ["panel:settings"],
        mobile: ["bot-settings"],
      },
    ],
  },
  {
    area: "Bots",
    features: [
      {
        id: "new-bot",
        name: "Create a bot",
        web: ["pages/shell/bots/create-bot-dialog.tsx"],
        mobile: ["new-bot"],
      },
      {
        id: "bot-profile",
        name: "Bot name, avatar and email address",
        web: ["panel:settings"],
        mobile: ["bot-profile"],
      },
      {
        id: "bot-instructions",
        name: "Bot instructions",
        web: ["panel:settings"],
        mobile: ["bot-settings"],
      },
      {
        id: "bot-model",
        name: "Bot model",
        web: ["panel:settings"],
        mobile: ["bot-model"],
      },
      {
        id: "bot-options",
        name: "Bot switches: notifications, own computer, brief updates, read aloud, check-ins, other bots",
        web: ["panel:settings"],
        mobile: ["bot-settings"],
      },
      {
        id: "bot-knowledge",
        name: "Bot knowledge, description, tools and scratchpad",
        web: ["panel:settings"],
        mobile: ["bot-settings"],
      },
      {
        id: "bot-archive",
        name: "Archive or delete a bot",
        web: ["panel:settings"],
        mobile: ["bot-settings"],
      },
      {
        id: "archived-bots",
        name: "Browse and restore archived bots",
        web: ["pages/shell/sidebar/archived-chats.tsx"],
        mobile: ["(settings)/archived-bots"],
      },
      {
        id: "bot-conversations",
        name: "Conversations between bots",
        web: ["pages/settings/PeerMessagesOverlay.tsx"],
        mobile: ["peer-chat"],
      },
    ],
  },
  {
    area: "Groups",
    features: [
      {
        id: "group-chat",
        name: "Group chat with each bot named",
        web: ["/app/g/:groupId"],
        mobile: ["group-thread"],
      },
      {
        id: "mentions",
        name: "Mention a bot in the composer",
        web: ["pages/shell/composer/composer-mentions.tsx"],
        mobile: ["group-thread"],
      },
      {
        id: "group-manage",
        name: "Create a group and change its members",
        web: ["panel:create-group", "panel:group-settings"],
        mobile: ["new-group", "group-settings"],
        mobileGap: "Selecting a member opens its bot profile.",
      },
    ],
  },
  {
    area: "Computer",
    features: [
      {
        id: "computer-panel",
        name: "See a bot's computer and wake or stop it",
        web: ["pages/shell/computers/computer-panel.tsx"],
        mobile: ["computer"],
      },
      {
        id: "computer-settings",
        name: "Computer settings and devices",
        web: ["settings:computer", "COMPUTER_SIGN_IN_CALLBACK_PATH"],
        mobile: ["(settings)/computers", "(settings)/this-phone"],
      },
    ],
  },
  {
    area: "Routines",
    features: [
      {
        id: "routine-list",
        name: "A bot's routines",
        web: ["panel:routines"],
        mobile: ["routines"],
        mobileGap: "The routine list manages schedules. The bot chat can stop its current turn.",
      },
      {
        id: "routine-editor",
        name: "Create and edit a routine",
        web: ["panel:routine"],
        mobile: ["routine"],
      },
      {
        id: "routine-runs",
        name: "Routine run history",
        web: ["pages/routines/RoutineRunHistory.tsx"],
        mobile: ["routine-runs"],
      },
    ],
  },
  {
    area: "Pages and files",
    features: [
      {
        id: "pages",
        name: "A bot's pages",
        web: [
          "panel:pages",
          "/page/:pageId",
          "/page/:pageId/email",
          "/page/:pageId/print",
          "/page/:pageId/print/email",
        ],
        mobile: ["pages", "page"],
      },
      {
        id: "page-sharing",
        name: "Share, review and open shared pages",
        web: ["/p/:slugToken", "/review/:pageId?"],
        mobile: ["page-share", "page-review", "shared-pages"],
      },
      {
        id: "artifacts",
        name: "Files a bot made",
        web: ["/app/artifacts", "/app/artifacts/:artifactId"],
        mobile: ["artifacts", "artifact"],
      },
      {
        id: "board",
        name: "Board",
        web: ["/app/board"],
        mobile: ["board"],
      },
    ],
  },
  {
    area: "Voice and calls",
    features: [
      {
        id: "dictation",
        name: "Dictate a message",
        web: ["pages/shell/composer/hold-to-talk.tsx"],
        mobile: ["thread"],
      },
      {
        id: "calls",
        name: "Call a bot",
        web: ["components/call/CallWindow.tsx"],
        mobile: ["thread", "(settings)/ai-data-sharing"],
      },
      {
        id: "voice-settings",
        name: "Voice settings",
        web: ["settings:voice"],
        mobile: ["(settings)/voice"],
      },
    ],
  },
  {
    area: "Apps and tools",
    features: [
      {
        id: "connect-apps",
        name: "Connect and disconnect apps",
        web: ["overlay:integrations", "/integrations/setup"],
        mobile: ["(settings)/integrations", "(settings)/integration-setup"],
      },
      {
        id: "tool-servers",
        name: "Tool servers, plugins and tool sources",
        web: ["overlay:mcp"],
        mobile: ["(settings)/mcp-server", "(settings)/plugin", "(settings)/tool-source"],
      },
      {
        id: "skills",
        name: "Skills",
        web: ["overlay:skills"],
        mobile: ["(settings)/skills", "(settings)/skill"],
      },
      {
        id: "bot-templates",
        name: "Bot templates",
        web: ["overlay:templates"],
        mobile: ["(settings)/bot-templates", "(settings)/bot-template"],
      },
      {
        id: "agent-import",
        name: "Import an agent from elsewhere",
        web: ["overlay:import"],
        mobile: [],
        mobileGap: "No import screen.",
      },
      {
        id: "oauth-returns",
        name: "Sign-in returns for tool servers and messaging installs",
        web: ["MCP_OAUTH_CALLBACK_PATH", "BOT_MCP_CONSENT_PATH", "SLACK_INSTALL_CALLBACK_PATH"],
        mobile: ["+native-intent"],
      },
    ],
  },
  {
    area: "Settings",
    features: [
      {
        id: "account",
        name: "Account: name, password, passkeys, data",
        web: ["settings:general", "API_KEYS_PAGE_PATH"],
        mobile: ["(settings)/account", "(settings)/profile", "(settings)/change-password"],
      },
      {
        id: "preferences",
        name: "Appearance, language and chat preferences",
        web: ["settings:general"],
        mobile: ["(settings)/general", "(settings)/language", "(settings)/app-icon"],
      },
      {
        id: "space-settings",
        name: "Space settings and members",
        web: ["settings:space"],
        mobile: ["(settings)/space", "space-members"],
      },
      {
        id: "models",
        name: "Models and model connections",
        web: ["settings:models"],
        mobile: [
          "(settings)/models",
          "(settings)/model-picker",
          "(settings)/model-connection",
          "(settings)/model-settings",
        ],
      },
      {
        id: "memory",
        name: "Memory",
        web: ["settings:memory"],
        mobile: ["(settings)/memory", "(settings)/memory-note"],
      },
      {
        id: "approvals",
        name: "Approval rules",
        web: ["settings:confirmations"],
        mobile: ["(settings)/approvals", "(settings)/approval-rule-add"],
      },
      {
        id: "vault",
        name: "Vault",
        web: ["settings:vault"],
        mobile: ["(settings)/vault"],
      },
      {
        id: "messaging",
        name: "Messaging apps",
        web: ["settings:messaging"],
        mobile: ["(settings)/messaging", "(settings)/team-conversation"],
      },
      {
        id: "labs",
        name: "Labs",
        web: ["settings:labs"],
        mobile: ["(settings)/labs"],
      },
      {
        id: "ai-data-sharing",
        name: "AI data sharing",
        web: [],
        mobile: ["(settings)/ai-data-sharing"],
      },
    ],
  },
  {
    area: "Organization and billing",
    features: [
      {
        id: "usage",
        name: "Usage",
        web: ["settings:usage"],
        mobile: ["(settings)/account"],
        mobileGap: "Shown on the account screen.",
      },
      {
        id: "billing",
        name: "Plans and billing",
        web: ["settings:billing", "pages/auth/Paywall.tsx"],
        mobile: ["(settings)/billing", "paywall"],
      },
      {
        id: "wallet",
        name: "Wallet and spending limit",
        web: ["settings:wallet"],
        mobile: ["(settings)/wallet", "(settings)/spending-limit"],
      },
      {
        id: "organization",
        name: "Organization and its members",
        web: ["settings:organization"],
        mobile: [
          "(settings)/organization/index",
          "(settings)/organization/members",
          "(settings)/organization/models",
          "new-organization",
        ],
      },
      {
        id: "admin",
        name: "Server admin access",
        web: ["/admin", "/admin/access", "/admin/defaults"],
        mobile: [],
        mobileGap: "Web only.",
      },
    ],
  },
  {
    area: "Platform",
    features: [
      {
        id: "notifications",
        name: "Notifications",
        web: ["pages/shell/use-browser-notifications.ts"],
        mobile: ["(settings)/general"],
      },
      {
        id: "keyboard-shortcuts",
        name: "Keyboard shortcuts",
        web: ["pages/shell/keyboard-shortcuts-dialog.tsx"],
        mobile: [],
        mobileGap: "n/a on a phone.",
      },
      {
        id: "share-in",
        name: "Share into a chat from other apps",
        web: [],
        mobile: ["share"],
      },
      {
        id: "links",
        name: "Open links into the app",
        web: ["/app/x/:linkId"],
        mobile: ["+native-intent"],
      },
      {
        id: "client-updates",
        name: "Client updates",
        web: ["settings:updates"],
        mobile: [],
        mobileGap: "The stores update the app.",
      },
      {
        id: "public-pages",
        name: "Public pages",
        web: ["/", "*"],
        mobile: [],
        mobileGap: "Web only.",
      },
    ],
  },
];
