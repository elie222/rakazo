import { splitMarkdown } from "../../../messaging/markdown-split.js";
import { defineMessagingPlatform } from "../../../messaging/messaging-platform-descriptor.js";
import { LazyLarkAdapter } from "./lazy-adapter.js";
import { larkPostContent } from "./post-content.js";
import { Domain } from "./thread-id.js";

/** Unset or blank is Feishu. Any other value must be feishu or lark, or startup fails. */
function larkDomain(setting: string | undefined): Domain {
  const value = setting?.trim().toLowerCase();
  if (!value || value === "feishu") return Domain.Feishu;
  if (value === "lark") return Domain.Lark;
  throw new Error("LARK_DOMAIN must be feishu or lark");
}

/**
 * Lark refuses a post request over 30 KB. The room below that is for the request's other fields
 * and for styled text, which Lark counts as longer than it is sent.
 */
const LARK_POST_BYTE_LIMIT = 28_000;

/** The splitter counts characters, so each UTF-8 byte of the content in the request is one. */
function larkPostBytes(markdown: string): string[] {
  return [Buffer.from(JSON.stringify(larkPostContent(markdown))).toString("latin1")];
}

/**
 * App ID, secret, and verification token are all required: without the token the adapter
 * accepts unsigned webhook posts. Encrypt key and domain are optional (event encryption /
 * open.feishu.cn vs open.larksuite.com).
 */
export const larkMessaging = defineMessagingPlatform({
  env: {
    larkAppId: { name: "LARK_APP_ID", required: true },
    larkAppSecret: { name: "LARK_APP_SECRET", required: true },
    larkVerificationToken: { name: "LARK_VERIFICATION_TOKEN", required: true },
    larkEncryptKey: { name: "LARK_ENCRYPT_KEY" },
    larkDomain: { name: "LARK_DOMAIN" },
  },
  mount(env, options) {
    // Webhook-only: ws/long-connection incoming would consume events so
    // the HTTP webhook at /api/v1/messaging/webhook/lark never sees them.
    const adapter = new LazyLarkAdapter({
      ...(options.larkTransport ? { httpInstance: options.larkTransport } : {}),
      appId: env.larkAppId,
      appSecret: env.larkAppSecret,
      verificationToken: env.larkVerificationToken,
      // Explicit defaults prevent the adapter from rereading untrimmed process.env values.
      encryptKey: env.larkEncryptKey ?? "",
      domain: larkDomain(env.larkDomain),
    });
    return {
      provider: "lark",
      // Lark posts the body as an md block.
      outbound: {
        markdown: true,
        split: (body) => splitMarkdown(body, { limit: LARK_POST_BYTE_LIMIT, sent: larkPostBytes }),
      },
      capabilities: { direct: true, groups: false, receipt: null },
      adapter,
      postOnce: (threadId, message, idempotencyKey) =>
        adapter.postMessage(threadId, message, idempotencyKey),
    };
  },
});
