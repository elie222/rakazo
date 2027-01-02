const note = { subject: [], body: [], signature: [] } as const;

/** The emails written as a plain-text note (note-email.ts); `body` holds every paragraph. */
export const NOTE_COPY_KEYS = {
  "first-job": note,
  "getting-started": note,
  "unfinished-checkout": note,
  "checkout-help": note,
  "went-quiet": note,
  "first-schedule": note,
  "two-weeks": note,
  "plan-ended": note,
} as const;

export const WELCOME_BASE_KEYS = {
  subject: [],
  intro: [],
  appsTitle: [],
  apps: ["platforms"],
  communityTitle: [],
  community: ["discord"],
  starTitle: [],
  star: ["star"],
  starLink: [],
  closing: [],
  signature: [],
} as const;

export const WELCOME_SERVICES_KEYS = {
  services: ["services", "booking"],
  servicesLink: [],
  bookingLink: [],
} as const;

/**
 * The lifecycle emails whose wording a deployment supplies (deployment-copy.ts), each key's
 * `{placeholders}`. This repository holds no wording for them; adding an email or key starts here.
 */
export const EMAIL_COPY_KEYS = {
  welcome: { ...WELCOME_BASE_KEYS, ...WELCOME_SERVICES_KEYS },
  referral: {
    subject: [],
    body: ["weeks"],
    link: [],
    afterLink: [],
    signature: [],
  },
  "model-credit": {
    subject: [],
    intro: [],
    button: [],
    connect: [],
  },
  "agent-import": {
    subject: [],
    intro: ["assistants"],
    other: [],
    button: [],
  },
  ...NOTE_COPY_KEYS,
  "plugin-approved": {
    subject: ["plugin_name"],
    thanks: ["plugin_name"],
    about: [],
    request: [],
    placement: [],
    promptIntro: [],
    prompt: ["plugin_name", "rakazo_integration_url"],
    share: ["x", "linkedin"],
    sharePost: ["plugin_name"],
    badge: [],
  },
} as const satisfies Record<string, Record<string, readonly string[]>>;

/** The app languages emails are written in; email.tsx has a catalog for each one but English. */
export const EMAIL_LOCALES = [
  "en",
  "ar",
  "de",
  "es",
  "fr",
  "he",
  "hi",
  "id",
  "it",
  "ja",
  "ko",
  "nl",
  "pl",
  "pt-BR",
  "ru",
  "th",
  "tr",
  "uk",
  "vi",
  "zh-CN",
  "zh-TW",
] as const;

export type EmailCopyId = keyof typeof EMAIL_COPY_KEYS;
