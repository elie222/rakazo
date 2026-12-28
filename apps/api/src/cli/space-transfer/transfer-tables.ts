/**
 * Which rows of every table move with a set of Spaces. Selectors are SQL conditions over the
 * table's own columns with these parameters: `$1` the Space ids, `$2` the members' user ids,
 * `$3` the organizations that own the Spaces (in `organization` parts and `leaves`, during
 * `delete-source`, only those leaving whole), and for `REFERENCE_TARGETS` `$4` the ids moving
 * rows point at. Every table in the database must be listed here,
 * so a new table stops the transfer until someone decides where its rows go.
 *
 * A copied table names its rows by part: `space` and `organization` rows belong to what moves
 * and go from the source with `delete-source` (organization rows only when the organization
 * leaves whole); `user` rows are the members' own and stay on the source. `leaves` names rows
 * that do not move but go from the source with the Spaces, because they only make sense there.
 */

/** A column sealed with `ENCRYPTION_KEY`, and the record id its seal is bound to. */
export type SecretColumn = {
  column: string;
  recordId: (row: Record<string, unknown>) => string;
};

export type CopiedTable = {
  space?: string;
  organization?: string;
  user?: string;
  /** Sealed with the source's `ENCRYPTION_KEY`: opened and sealed again for the destination. */
  secrets?: readonly SecretColumn[];
  /** Columns written as null, for values only the source can use. */
  cleared?: readonly string[];
  /** Space keys: unwrapped with the source's master keys and wrapped with the destination's. */
  rewrap?: true;
  leaves?: string;
  /** Table has a deferred drop migration and may no longer exist once dropped. */
  optional?: true;
};

type SkippedTable = {
  skip: string;
  /** Rows of the moving Spaces or members left behind, counted for the report. */
  count?: string;
  leaves?: string;
  /** Created only on some installs, so a database without it is fine. */
  optional?: true;
};

type TablePlan = CopiedTable | SkippedTable;

export function isSkipped(plan: TablePlan): plan is SkippedTable {
  return "skip" in plan;
}

const IN_SPACES = `"spaceId" = ANY($1)`;
const OWN = `"userId" = ANY($2)`;
const bySpace = { space: IN_SPACES } as const;
const byUser = { user: OWN } as const;
const SPACE_BOTS = `SELECT b.id FROM bots b WHERE b."spaceId" = ANY($1)`;
const SPACE_THREADS = `SELECT th.id FROM threads th WHERE th."spaceId" = ANY($1)`;
const SPACE_COMPUTERS = `SELECT c.id FROM computers c WHERE c."spaceId" = ANY($1)`;
const SPACE_PAGES = `SELECT p.id FROM pages p WHERE p."spaceId" = ANY($1)`;
/** Plugins, servers and skills homed in a Space, shared with an organization, or a member's own. */
const SHARED_ITEM = {
  space: IN_SPACES,
  organization: `"spaceId" IS NULL AND "organizationId" = ANY($3)`,
  user: `"spaceId" IS NULL AND "organizationId" IS NULL AND ${OWN}`,
} as const;
const sharedItemIds = (table: string) =>
  `SELECT x.id FROM ${table} x WHERE x."spaceId" = ANY($1)
     OR (x."spaceId" IS NULL AND x."organizationId" = ANY($3))
     OR (x."spaceId" IS NULL AND x."organizationId" IS NULL AND x."userId" = ANY($2))`;
const rowId = (row: Record<string, unknown>) => String(row.id);
/** Counted for the report, and deleted from the source with the Spaces. */
const leftWith = (where: string) => ({ count: where, leaves: where });

const BILLING = "billing and usage belong to the install that charged them";
const AUDIT = "audit history stays with the install that recorded it";
const INSTALL = "install-level setting";
const TRANSIENT = "short-lived state of a flow in progress";
const SIGN_IN = "sign-in state bound to the source's domain and secrets; members sign in again";
const DEVICE = "a device registers again with the destination";
const QUEUED = "queued delivery; the destination does not carry over work in flight";

export const TABLE_PLANS: Readonly<Record<string, TablePlan>> = {
  // Organizations and members
  organization: { organization: `id = ANY($3)` },
  member: { organization: `"organizationId" = ANY($3) AND ${OWN}` },
  user: { user: `id = ANY($2) OR id = ANY($4)` },
  account: { user: OWN, cleared: ["accessToken", "refreshToken", "idToken"] },
  signup_surveys: byUser,
  email_sends: byUser,
  trusted_link_sites: byUser,
  user_model_credentials: byUser,
  user_voice_credentials: byUser,
  user_model_role_choices: byUser,
  user_model_preferences: byUser,
  user_voice_preferences: byUser,
  user_action_approval_rules: byUser,
  user_action_auto_review_preferences: byUser,
  spending_limits: byUser,
  payment_wallets: {
    user: OWN,
    secrets: [{ column: "ciphertext", recordId: (row) => `payment-wallet:${row.userId}` }],
  },
  organization_model_connections: {
    organization: `"organizationId" = ANY($3)`,
    secrets: [{ column: "ciphertext", recordId: (row) => String(row.secretId) }],
  },
  organization_logins: {
    organization: `"organizationId" = ANY($3)`,
    secrets: [{ column: "sessionCipher", recordId: rowId }],
  },
  organization_login_grants: {
    space: `"botId" IN (${SPACE_BOTS})`,
  },
  secrets: {
    ...SHARED_ITEM,
    user: `(${SHARED_ITEM.user}) OR id = ANY($4)`,
    secrets: [{ column: "ciphertext", recordId: rowId }],
  },
  space_keys: {
    space: `"spaceId" = ANY($1) OR "spaceId" IN (SELECT 'vault:' || s FROM unnest($1::text[]) s)`,
    user: `"spaceId" IN (SELECT 'user:' || u FROM unnest($2::text[]) u)`,
    rewrap: true,
  },

  // Spaces and their members
  spaces: { space: `id = ANY($1)` },
  space_members: bySpace,
  ai_data_decisions: bySpace,
  // compat-shim(after v0.46.0): the database projects decisions for older readers.
  ai_data_consents: { skip: "projected from AI decisions", leaves: IN_SPACES, optional: true },
  ai_data_declines: { skip: "projected from AI decisions", leaves: IN_SPACES, optional: true },
  action_approval_rules: bySpace,
  action_auto_review_preferences: bySpace,
  space_model_preferences: bySpace,
  space_voice_preferences: bySpace,
  space_model_role_choices: bySpace,
  space_setting_overrides: bySpace,
  notification_preferences: bySpace,
  space_memory_configs: bySpace,
  space_policies: bySpace,

  // Bots, chats and work
  bots: bySpace,
  bot_members: bySpace,
  bot_sections: bySpace,
  bot_deletions: bySpace,
  bot_email_addresses: { space: `"botId" IN (${SPACE_BOTS})` },
  bot_email_messages: bySpace,
  email_labels: bySpace,
  bot_email_message_labels: {
    space: `"messageId" IN (SELECT m.id FROM bot_email_messages m WHERE m."spaceId" = ANY($1))`,
  },
  bot_email_sends: { space: `"botId" IN (${SPACE_BOTS})` },
  bot_mcp_servers: bySpace,
  bot_secrets: { space: IN_SPACES, secrets: [{ column: "ciphertext", recordId: rowId }] },
  agent_connections: {
    space: `"requesterBotId" IN (${SPACE_BOTS}) AND "targetBotId" IN (${SPACE_BOTS})`,
    leaves: `("requesterBotId" IN (${SPACE_BOTS})) <> ("targetBotId" IN (${SPACE_BOTS}))`,
  },
  chat_groups: bySpace,
  chat_group_members: {
    space: `"groupId" IN (SELECT g.id FROM chat_groups g WHERE g."spaceId" = ANY($1))`,
  },
  threads: bySpace,
  thread_reads: bySpace,
  messages: { space: `"threadId" IN (${SPACE_THREADS})` },
  pruned_message_nonces: { space: `"threadId" IN (${SPACE_THREADS})` },
  events: bySpace,
  // compat-shim(after v0.46.0): imports disable the trigger that pairs each run with a task.
  tasks: { ...bySpace, optional: true },
  runs: bySpace,
  task_callbacks: bySpace,
  attempts: { space: `"runId" IN (SELECT r.id FROM runs r WHERE r."spaceId" = ANY($1))` },
  steering_messages: {
    space: `"messageId" IN (SELECT m.id FROM messages m WHERE m."threadId" IN (${SPACE_THREADS}))`,
  },
  routines: bySpace,
  external_effects: bySpace,
  native_calendar_requests: bySpace,
  cloud_agents: bySpace,
  scratchpad_items: bySpace,
  taught_skills: bySpace,
  agent_imports: bySpace,
  external_conversations: bySpace,
  external_messages: {
    space: `"externalConversationId" IN (SELECT e.id FROM external_conversations e WHERE e."spaceId" = ANY($1))`,
  },
  payments: { space: IN_SPACES, user: `"spaceId" IS NULL AND ${OWN}` },
  purchases: {
    space: IN_SPACES,
    secrets: [
      { column: "cardCiphertext", recordId: (row) => `purchase-card:${row.id}` },
      { column: "requestCiphertext", recordId: (row) => `purchase-request:${row.operationKey}` },
      { column: "tokenCiphertext", recordId: (row) => `purchase-token:${row.id}` },
    ],
  },

  // Memory, files and pages
  memory_documents: bySpace,
  memory_revisions: {
    space: `"documentId" IN (SELECT d.id FROM memory_documents d WHERE d."spaceId" = ANY($1))`,
  },
  member_memory_documents: bySpace,
  member_memory_revisions: {
    space: `"documentId" IN (SELECT d.id FROM member_memory_documents d WHERE d."spaceId" = ANY($1))`,
  },
  memory_suggestions: bySpace,
  artifacts: bySpace,
  pages: bySpace,
  sidebar_pins: bySpace,
  collections: bySpace,
  collection_records: bySpace,
  collection_record_keys: bySpace,
  collection_record_relations: bySpace,
  collection_record_activities: bySpace,
  page_versions: { space: `"pageId" IN (${SPACE_PAGES})` },
  page_images: { space: `"pageId" IN (${SPACE_PAGES})` },
  page_grants: { space: `"pageId" IN (${SPACE_PAGES})` },
  page_reader_states: { space: `"pageId" IN (${SPACE_PAGES})` },
  page_apps: { space: `"pageId" IN (${SPACE_PAGES})` },
  page_comments: { space: `"pageId" IN (${SPACE_PAGES})` },
  page_revision_requests: {
    space: `"commentId" IN (SELECT pc.id FROM page_comments pc WHERE pc."pageId" IN (${SPACE_PAGES}))`,
  },

  // Computers
  computers: bySpace,
  computer_updates: { space: `"computerId" IN (${SPACE_COMPUTERS})` },
  computer_home_versions: { space: `"computerId" IN (${SPACE_COMPUTERS})` },
  home_deletion_notices: { space: `"computerId" IN (${SPACE_COMPUTERS})` },
  computer_runs: bySpace,
  agent_homes: bySpace,
  browser_profiles: bySpace,

  // Connections, plugins and credentials
  connections: SHARED_ITEM,
  capability_installs: SHARED_ITEM,
  capability_install_spaces: {
    space: `${IN_SPACES} AND "installId" IN (${sharedItemIds("capability_installs")})`,
  },
  mcp_servers: SHARED_ITEM,
  mcp_server_spaces: {
    space: `${IN_SPACES} AND "serverId" IN (${sharedItemIds("mcp_servers")})`,
  },
  organization_mcp_server_spaces: bySpace,
  agent_skills: SHARED_ITEM,
  agent_skill_spaces: {
    space: `${IN_SPACES} AND "skillId" IN (${sharedItemIds("agent_skills")})`,
  },
  agent_secrets: bySpace,
  vault_credentials: {
    space: IN_SPACES,
    user: `"spaceId" IS NULL AND ${OWN}`,
    secrets: [{ column: "ciphertext", recordId: rowId }],
  },
  vault_credential_bots: bySpace,
  vault_credential_limits: bySpace,

  // Messaging and meetings
  messaging_installations: {
    space: IN_SPACES,
    secrets: [{ column: "ciphertext", recordId: rowId }],
  },
  messaging_identities: bySpace,
  messaging_channels: { space: `"threadId" IN (${SPACE_THREADS})` },
  messaging_channel_members: {
    space: `"channelId" IN (SELECT mc.id FROM messaging_channels mc WHERE mc."threadId" IN (${SPACE_THREADS}))`,
  },
  meeting_sessions: bySpace,
  meeting_allowance_uses: bySpace,
  meeting_calendar_connections: {
    ...bySpace,
    secrets: [{ column: "accountCiphertext", recordId: (row) => `meeting-calendar:${row.id}` }],
  },
  meeting_calendar_rules: {
    space: `"connectionId" IN (SELECT mcc.id FROM meeting_calendar_connections mcc WHERE mcc."spaceId" = ANY($1))`,
  },
  meeting_calendar_bookings: {
    space: `"connectionId" IN (SELECT mcc.id FROM meeting_calendar_connections mcc WHERE mcc."spaceId" = ANY($1))`,
  },
  external_trigger_accounts: {
    ...bySpace,
    secrets: [
      {
        column: "credentialsCiphertext",
        recordId: (row) => `app-trigger:${row.spaceId}:${row.userId}`,
      },
    ],
  },
  external_triggers: bySpace,

  // Left behind
  dev_sandboxes: {
    skip: "ephemeral dev sandboxes are bound to the source install's provider",
    ...leftWith(IN_SPACES),
  },
  dev_sandbox_templates: {
    skip: "dev sandbox template snapshots are bound to the source install's provider",
    ...leftWith(IN_SPACES),
  },
  session: { skip: SIGN_IN, count: OWN },
  passkey: { skip: "a passkey is bound to the source's domain", count: OWN },
  verification: { skip: SIGN_IN },
  jwks: { skip: SIGN_IN },
  api_keys: {
    skip: "API keys are issued again on the destination",
    count: `"referenceId" = ANY($2)`,
  },
  oauthClient: { skip: SIGN_IN, count: OWN },
  oauthResource: { skip: INSTALL },
  oauthClientResource: { skip: SIGN_IN },
  oauthRefreshToken: { skip: SIGN_IN, count: OWN },
  oauthAccessToken: { skip: SIGN_IN, count: OWN },
  oauthConsent: { skip: SIGN_IN, count: OWN },
  oauthClientAssertion: { skip: SIGN_IN },
  rateLimit: { skip: TRANSIENT },
  push_registrations: { skip: DEVICE, count: OWN },
  call_push_devices: { skip: DEVICE, count: OWN },
  desktop_push_devices: { skip: DEVICE, count: OWN },
  work_activity_tokens: { skip: DEVICE, count: OWN },
  work_activity_start_tokens: { skip: DEVICE, count: OWN },
  user_devices: { skip: DEVICE, count: OWN },
  user_device_connections: { skip: DEVICE },
  browser_sync_connections: { skip: DEVICE, ...leftWith(IN_SPACES) },
  browser_sync_sites: { skip: DEVICE, ...leftWith(IN_SPACES) },
  device_grants: { skip: DEVICE },
  device_invocations: { skip: QUEUED, ...leftWith(IN_SPACES) },
  cli_profile_cleanups: { skip: "pending profile deletions must run on the source" },
  scim_connection_bindings: { skip: INSTALL },
  scim_identity_tombstones: { skip: INSTALL, count: OWN },
  scim_subjects: { skip: INSTALL, count: OWN },
  scim_users: { skip: INSTALL, count: OWN },
  scim_projection_grants: { skip: INSTALL, count: OWN },
  scim_groups: { skip: INSTALL },
  scim_group_members: { skip: INSTALL },
  invitation: {
    skip: "pending invitations are sent again",
    ...leftWith(`"organizationId" = ANY($3)`),
  },
  space_invites: { skip: "invite links are sent again", ...leftWith(IN_SPACES) },
  // The numbers belong to the source deployment's phone account, and each call to one of them.
  phone_lines: { skip: "phone numbers belong to the source deployment", ...leftWith(IN_SPACES) },
  phone_calls: { skip: "phone numbers belong to the source deployment", ...leftWith(IN_SPACES) },
  mcp_oauth_sessions: { skip: TRANSIENT, ...leftWith(IN_SPACES) },
  model_oauth_sessions: { skip: TRANSIENT, ...leftWith(IN_SPACES) },
  messaging_install_sessions: {
    skip: TRANSIENT,
    ...leftWith(`${IN_SPACES} OR "botId" IN (${SPACE_BOTS})`),
  },
  messaging_link_codes: { skip: TRANSIENT, ...leftWith(IN_SPACES) },
  meeting_calendar_authorizations: { skip: TRANSIENT, ...leftWith(IN_SPACES) },
  messaging_outbound: { skip: QUEUED, ...leftWith(`"threadId" IN (${SPACE_THREADS})`) },
  messaging_delivery_receipts: { skip: TRANSIENT },
  computer_execution_leases: {
    skip: "a computer's lease ends with the run that held it",
    ...leftWith(`"computerId" IN (${SPACE_COMPUTERS})`),
  },
  leases: { skip: TRANSIENT },
  feedback_reports: {
    skip: "feedback was sent to the source's operator",
    ...leftWith(IN_SPACES),
  },
  billing_accounts: { skip: BILLING },
  referral_codes: { skip: BILLING },
  referrals: { skip: BILLING },
  partner_sales: { skip: BILLING },
  access_grants: { skip: BILLING },
  computer_allowance_grants: { skip: BILLING, optional: true },
  media_charges: { skip: BILLING },
  model_credit_accounts: { skip: BILLING },
  free_byok_tiers: { skip: BILLING },
  model_credit_entries: { skip: BILLING },
  model_credit_lots: { skip: BILLING },
  billing_audit_events: { skip: BILLING },
  usage_records: { skip: BILLING, count: IN_SPACES },
  speech_costs: { skip: BILLING },
  audit_events: { skip: AUDIT },
  audit_event_forwarding: { skip: AUDIT },
  security_events: { skip: AUDIT },
  deployment_settings: { skip: INSTALL },
  integration_provider_configs: { skip: INSTALL },
  plugin_submissions: { skip: INSTALL },
  bot_template_shares: {
    skip: "a shared template is listed by the admins who reviewed it; share again on the destination",
    ...leftWith(`"botId" IN (${SPACE_BOTS})`),
  },
  _prisma_migrations: { skip: INSTALL },
  // Made by the migration runner only once it holds back a deferred migration.
  _deferred_migrations: { skip: INSTALL, optional: true },
};

/** Tables that moving rows point at; their rows are read last, with `$4` the ids pointed at. */
export const REFERENCE_TARGETS = ["secrets", "user"] as const;

/** Columns that name a secret without a foreign key; user ids without one are found by name. */
export const SOFT_REFERENCES: ReadonlyArray<{ table: string; column: string; target: string }> = [
  { table: "user_model_credentials", column: "secretId", target: "secrets" },
  { table: "user_voice_credentials", column: "secretId", target: "secrets" },
  { table: "connections", column: "secretId", target: "secrets" },
  { table: "capability_installs", column: "secretId", target: "secrets" },
  { table: "browser_profiles", column: "secretId", target: "secrets" },
  { table: "bots", column: "webhookSecretId", target: "secrets" },
];

const SCOPES = ["space", "organization", "user"] as const;
export type Scope = (typeof SCOPES)[number];

/** The condition that selects a copied table's rows, for the given parts. */
export function selector(plan: CopiedTable, scopes: readonly Scope[] = SCOPES): string | null {
  const parts = scopes.flatMap((scope) => (plan[scope] ? [`(${plan[scope]})`] : []));
  return parts.length ? parts.join(" OR ") : null;
}

/** Tables in the database that this file does not place, which stop a transfer. */
export function unplannedTables(tables: readonly string[]): string[] {
  return tables.filter((table) => !Object.hasOwn(TABLE_PLANS, table)).sort();
}
