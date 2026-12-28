import { installConsoleLogger } from "@rakazo/logging/console-logger";
import type { Answer, Overlay, Sources } from "../app.contract.d.ts";
import { KEPT } from "./api/client.ts";
import { appDetailSources } from "./apps/app-detail.ts";
import { appsSources } from "./apps/apps.ts";
import { mcpServerSources } from "./apps/mcp-servers.ts";
import { mcpSignInSources } from "./apps/mcp-sign-in.ts";
import { ownedSources } from "./apps/owned.ts";
import { pluginSources } from "./apps/plugins.ts";
import { toolPermissionSources } from "./apps/tool-permissions.ts";
import { localHostSources, localStatus } from "./auth/local-host.ts";
import { forgetSession, sessionSources } from "./auth/session.ts";
import { billingSources } from "./billing/billing.ts";
import { referralSources } from "./billing/referral.ts";
import { walletSources } from "./billing/wallet.ts";
import { agentImportSources } from "./bots/agent-import.ts";
import { avatarSources } from "./bots/avatar.ts";
import { avatarPhotoSources, prepareBotPhoto } from "./bots/avatar-photo.ts";
import { botModelSources } from "./bots/bot-model.ts";
import { botSettingsSources } from "./bots/bot-settings.ts";
import { newBotSources } from "./bots/new-bot.ts";
import { commandSources } from "./commands/commands.ts";
import { computersSources } from "./computers/computers.ts";
import { phoneSources } from "./computers/phones.ts";
import { computerProviderSources } from "./computers/provider.ts";
import { artifactSources } from "./files/artifacts.ts";
import { groupSources } from "./groups/groups.ts";
import { activitySources } from "./inbox/activity.ts";
import { archivedSources } from "./inbox/archived.ts";
import { workspaceCalendarSources } from "./inbox/calendar.ts";
import { inboxSources } from "./inbox/inbox.ts";
import { fieldSources } from "./inbox/list-fields.ts";
import { listSources } from "./inbox/list-records.ts";
import { mailSources } from "./inbox/mail.ts";
import { archivedOverlay, inboxOverlay, organizeSources } from "./inbox/organize.ts";
import { searchSources } from "./inbox/search.ts";
import { workspaceSources } from "./inbox/workspace.ts";
import { inviteSources } from "./invites/invites.ts";
import { memorySources } from "./knowledge/memory.ts";
import { memoryProviderSources } from "./knowledge/memory-provider.ts";
import { openWorkSources } from "./knowledge/open-work.ts";
import { skillSources } from "./knowledge/skills.ts";
import { calendarSources } from "./meetings/calendar.ts";
import { calendarSignInSources } from "./meetings/calendar-sign-in.ts";
import { meetingSources } from "./meetings/meetings.ts";
import { connectionSources } from "./models/connection.ts";
import { modelOptionsSources } from "./models/model-options.ts";
import { modelsSources } from "./models/models.ts";
import { onboardingSources } from "./onboarding/onboarding.ts";
import { organizationActivitySources } from "./organizations/activity.ts";
import { organizationModelSources } from "./organizations/model-connections.ts";
import { organizationSources } from "./organizations/organizations.ts";
import { organizationVaultSources } from "./organizations/shared-logins.ts";
import { pageActionSources } from "./pages/page-actions.ts";
import { pagePreviewSources } from "./pages/page-previews.ts";
import { pageViewSources } from "./pages/page-view.ts";
import { pagesSources } from "./pages/pages.ts";
import { panelSources } from "./panel/panel.ts";
import { routineAppSources } from "./routines/routine-app-events.ts";
import { routineInboundSources } from "./routines/routine-inbound.ts";
import { routineMcpSources } from "./routines/routine-mcp-events.ts";
import { routineRunSources } from "./routines/routine-runs.ts";
import { routineSources } from "./routines/routines.ts";
import { accountSources } from "./settings/account.ts";
import { accountExportSources } from "./settings/account-export.ts";
import { requestAccountIdentityCode } from "./settings/account-identity.ts";
import { apiKeySources } from "./settings/api-keys.ts";
import { appIconChoices } from "./settings/app-icons.ts";
import { approvalSources } from "./settings/approvals.ts";
import { generalSources } from "./settings/general.ts";
import { messagingSources } from "./settings/messaging.ts";
import { messagingRoomSources } from "./settings/messaging-rooms.ts";
import { settingsSources } from "./settings/settings.ts";
import { voiceSources } from "./settings/voice.ts";
import { spaceBotExportSources } from "./spaces/bot-export.ts";
import { spaceSources } from "./spaces/spaces.ts";
import { templateSources } from "./templates/templates.ts";
import { attachmentSources } from "./thread/attachments.ts";
import { chartSources } from "./thread/chart-frames.ts";
import { conversationRequestSources } from "./thread/conversation-requests.ts";
import { deviceDictationSources } from "./thread/device-dictation.ts";
import { dictationSources } from "./thread/dictation.ts";
import { draftSources } from "./thread/drafts.ts";
import { incomingShareSources } from "./thread/incoming-share.ts";
import { mcpAppFrameSources } from "./thread/mcp-app-frames.ts";
import { mentionSources } from "./thread/mentions.ts";
import { menuSources } from "./thread/menu-chat.ts";
import { messagePinSources } from "./thread/message-pins.ts";
import { pointSources } from "./thread/point-ask.ts";
import { readAloudSources } from "./thread/read-aloud.ts";
import { systemCallSources } from "./thread/system-calls.ts";
import { threadOverlay, threadSources } from "./thread/thread.ts";
import { voiceCallSources } from "./thread/voice-call.ts";
import { usageSources } from "./usage/usage.ts";
import { vaultSources } from "./vault/vault.ts";
import { vaultImportSources } from "./vault/vault-import.ts";

// A person names their own server at run time, so any HTTPS host is allowed, and plain HTTP only
// to this machine (a local server in development). The kept names are KEPT's, in api/client.ts.
// A chat's pictures are kept in the cache to show them, and a picked file is read to send it.
// Unsent drafts are kept in the app's data.
// The displays are read to centre the Mac's Settings window. Alerts show as notifications.
export const grants = [
  "device.notifications purpose.notifications",
  "device.calls purpose.calls",
  "device.calls-push",
  "device.microphone purpose.dictation",
  "device.speech-recognition purpose.deviceRecognition",
  "fs.read app:/cache/artifacts",
  "fs.write app:/cache/artifacts",
  "fs.read app:/cache/files",
  "fs.write app:/cache/files",
  "fs.read app:/cache/dictation",
  "fs.write app:/cache/dictation",
  "fs.read app:/tmp/picked",
  "fs.read app:/tmp/shared",
  "fs.read app:/data/shared-attachments",
  "fs.write app:/data/shared-attachments",
  "fs.read doc:/",
  "fs.read app:/data/composer-drafts.json",
  "fs.write app:/data/composer-drafts.json",
  "fs.write app:/data/composer-drafts.lock",
  "fs.read app:/tmp/audit-exports",
  "fs.write app:/tmp/audit-exports",
  "fs.read app:/data/voice-calls",
  "fs.write app:/data/voice-calls",
  "device.window-management",
  "net.fetch https:",
  "net.fetch loopback",
  "secret.keep session.token",
  "secret.keep session.hosted",
  "secret.keep voice-call.lifecycle",
  "secret.keep voice-call.sounds",
  "secret.keep voice-call.waiting-sound",
  "secret.keep voice-call.greeting",
  "secret.keep voice-call.auto-language",
  "secret.keep device-voice.bots",
  "secret.keep session.server",
  "secret.keep session.profile",
  "secret.keep session.space",
  "secret.keep session.chats",
  "secret.keep session.organization-spaces",
  "secret.keep session.provider-sign-in",
  "secret.keep session.calendar-sign-in",
  "secret.keep session.mcp-sign-ins",
].join("\n");

installConsoleLogger("exact");

const sources: Sources = {
  appIconChoices,
  ...sessionSources,
  ...localHostSources,
  ...menuSources,
  ...pointSources,
  ...billingSources,
  ...walletSources,
  ...referralSources,
  ...inboxSources,
  ...inviteSources,
  ...organizeSources,
  ...archivedSources,
  ...searchSources,
  ...activitySources,
  ...commandSources,
  ...newBotSources,
  ...agentImportSources,
  ...groupSources,
  ...threadSources,
  ...chartSources,
  ...mcpAppFrameSources,
  ...conversationRequestSources,
  ...messagePinSources,
  ...mentionSources,
  ...draftSources,
  ...incomingShareSources,
  ...attachmentSources,
  ...dictationSources,
  ...deviceDictationSources,
  ...readAloudSources,
  ...voiceCallSources,
  ...systemCallSources,
  ...panelSources,
  ...computersSources,
  ...phoneSources,
  ...computerProviderSources,
  ...routineSources,
  ...routineMcpSources,
  ...routineAppSources,
  ...routineInboundSources,
  ...routineRunSources,
  ...appsSources,
  ...appDetailSources,
  ...ownedSources,
  ...mcpServerSources,
  ...mcpSignInSources,
  ...pluginSources,
  ...toolPermissionSources,
  ...settingsSources,
  ...messagingSources,
  ...voiceSources,
  ...meetingSources,
  ...calendarSources,
  ...messagingRoomSources,
  ...calendarSignInSources,
  ...spaceBotExportSources,
  ...spaceSources,
  ...organizationSources,
  ...organizationActivitySources,
  ...organizationVaultSources,
  ...organizationModelSources,
  ...onboardingSources,
  ...approvalSources,
  ...accountSources,
  ...accountExportSources,
  requestAccountIdentityCode,
  ...apiKeySources,
  ...usageSources,
  ...generalSources,
  ...botSettingsSources,
  ...avatarSources,
  ...avatarPhotoSources,
  prepareBotPhoto,
  ...botModelSources,
  ...skillSources,
  ...memorySources,
  ...memoryProviderSources,
  ...openWorkSources,
  ...templateSources,
  ...modelsSources,
  ...connectionSources,
  ...modelOptionsSources,
  ...pagesSources,
  ...pageViewSources,
  ...pagePreviewSources,
  ...pageActionSources,
  ...artifactSources,
  ...fieldSources,
  ...listSources,
  ...mailSources,
  ...workspaceCalendarSources,
  ...workspaceSources,
  ...vaultSources,
  ...vaultImportSources,
};

export const answer: Answer = (source, args, store, storage, native) => {
  // A managed loopback origin belongs to the companion's lifetime. A new
  // process on that port must never receive a kept token after an app restart.
  const hosted = store.get(KEPT.hosted);
  if (hosted && localStatus(native).server !== hosted) {
    return forgetSession(store, storage).then(() => sources[source](args, store, storage, native));
  }
  return sources[source](args, store, storage, native);
};

export const overlay: Overlay = (source, args, answer, writes) =>
  threadOverlay(source, args, answer, writes) ??
  inboxOverlay(source, args, answer, writes) ??
  archivedOverlay(source, args, answer, writes);
