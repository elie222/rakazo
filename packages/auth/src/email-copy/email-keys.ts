/**
 * The lifecycle emails whose wording a deployment supplies (deployment-copy.ts), each key's
 * `{placeholders}`. This repository holds no wording for them; adding an email or key starts here.
 */
export const EMAIL_COPY_KEYS = {
  welcome: {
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
  },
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
  services: {
    subject: [],
    intro: [],
    offer: [],
    closing: [],
    signature: [],
  },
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
  "tr",
  "uk",
  "zh-CN",
  "zh-TW",
] as const;

export type EmailCopyId = keyof typeof EMAIL_COPY_KEYS;
