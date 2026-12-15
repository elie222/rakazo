import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ROW_SECURITY_MODELS } from "./row-security.js";

/**
 * Every Prisma model must be accounted for exactly once: either protected by the row-security
 * extension (`ROW_SECURITY_MODELS`) or listed here as intentionally outside tenant scoping.
 * A new model that is added to the schema without either decision fails this test, so tenant
 * data can never silently miss the findUnique rewrite and the missing-context log.
 */
const INTENTIONALLY_UNSCOPED: Record<string, true> = {
  // Better Auth / OAuth core: looked up by unguessable token or identifier, never by tenant.
  User: true,
  Session: true,
  Account: true,
  Verification: true,
  Passkey: true,
  OauthClient: true,
  OauthResource: true,
  OauthClientResource: true,
  OauthRefreshToken: true,
  OauthAccessToken: true,
  OauthConsent: true,
  OauthClientAssertion: true,
  Jwks: true,
  ApiKey: true,
  RateLimit: true,
  // Deployment identity: the one organization a self-hosted install manages.
  Organization: true,
  Member: true,
  Invitation: true,
  DeploymentSettings: true,
  // Singleton/system tables with no tenant key of their own.
  AuditEventForwarding: true,
  Lease: true,
  IntegrationProviderConfig: true,
  // Signup attribution and referral bookkeeping, keyed by user or organization globally.
  SignupSurvey: true,
  BillingAccount: true,
  ReferralCode: true,
  Referral: true,
  PartnerSale: true,
  AccessGrant: true,
  // Tenant-owned tables whose migrations do not enable row-level security yet. They stay
  // outside the extension set on purpose: listing them would break the postgres roll-call
  // that holds the set to the tables migrations actually protect. Scoping them is a
  // migration decision, tracked here so a new table cannot join this list silently.
  AiDataConsent: true,
  AiDataDecline: true,
  UserDevice: true,
  UserDeviceConnection: true,
  ScimIdentityTombstone: true,
  ScimSubject: true,
  ScimUser: true,
  ScimProjectionGrant: true,
  ScimGroup: true,
  ScimGroupMember: true,
  PluginSubmission: true,
  ActionAutoReviewPreference: true,
  SpaceKey: true,
  SpaceInvite: true,
  SpaceModelPreference: true,
  SpaceVoicePreference: true,
  BotSection: true,
  BotDeletion: true,
  ChatGroup: true,
  ChatGroupMember: true,
  Attempt: true,
  CloudAgent: true,
  DeviceGrant: true,
  ExternalEffect: true,
  BotEmailAddress: true,
  BotTemplateShare: true,
  AgentHome: true,
  BrowserProfile: true,
  ComputerUpdate: true,
  ComputerExecutionLease: true,
  NotificationPreference: true,
  SpaceMemoryConfig: true,
  MessagingChannel: true,
  MessagingChannelMember: true,
  MessagingLinkCode: true,
  AgentConnection: true,
  ModelCreditAccount: true,
  FreeByokTier: true,
  ModelCreditEntry: true,
  ModelCreditLot: true,
  ScimConnectionBinding: true,
  // The deployment’s own spaces: membership is resolved before any tenant context exists.
  Space: true,
  SpaceMember: true,
};
function schemaModelNames(): string[] {
  const schemaPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "prisma", "schema.prisma");
  const schema = readFileSync(schemaPath, "utf8");
  return [...schema.matchAll(/^\s*model\s+(\w+)\s*\{/gm)].map((match) => match[1]!);
}


describe("ROW_SECURITY_MODELS coverage", () => {
  it("accounts for every schema model exactly once", () => {
    const models = schemaModelNames();
    const unaccounted = models.filter(
      (model) => !ROW_SECURITY_MODELS.has(model) && INTENTIONALLY_UNSCOPED[model] !== true,
    );
    expect(unaccounted).toEqual([]);
  });

  it("keeps no stale entries in either set", () => {
    const models = new Set(schemaModelNames());
    const unscopedNames = Object.keys(INTENTIONALLY_UNSCOPED);
    expect([...ROW_SECURITY_MODELS].filter((model) => !models.has(model))).toEqual([]);
    expect(unscopedNames.filter((model) => !models.has(model))).toEqual([]);
    expect(unscopedNames.filter((model) => ROW_SECURITY_MODELS.has(model))).toEqual([]);
  });
});
