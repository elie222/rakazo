import type { AiDataUse, RpcPath } from "@rakazo/contracts";
import { aiConsentTargets, ensureAiDataConsent } from "@rakazo/core";
import { promptAiConsent, promptPageRevisionConsent } from "../settings/ai-consent";
import type { ApiRequestContext } from "./api";

export async function ensureMobileRequestConsent(
  rpc: typeof import("./api").rpc,
  allowPromptedAiConsent: typeof import("./api").allowPromptedAiConsent,
  proc: RpcPath,
  body: unknown,
  uses: AiDataUse[],
  consentContext?: ApiRequestContext,
  consentSignal?: AbortSignal,
  coalesceKey?: string,
) {
  consentSignal?.throwIfAborted();
  for (const consentTarget of aiConsentTargets(body, proc)) {
    await ensureAiDataConsent({
      uses,
      status: () =>
        rpc(
          "aiConsent/status",
          { uses, ...consentTarget },
          { requestContext: consentContext, signal: consentSignal },
        ),
      prompt: consentSignal
        ? (recipient) => {
            consentSignal.throwIfAborted();
            return promptAiConsent(recipient);
          }
        : consentTarget.pageId
          ? promptPageRevisionConsent
          : promptAiConsent,
      allow: (input) => {
        consentSignal?.throwIfAborted();
        return allowPromptedAiConsent(
          {
            ...input,
            pageId: consentTarget.pageId,
            settingsScope: consentTarget.settingsScope,
            routineId: consentTarget.routineId,
          },
          consentContext,
          consentSignal,
        );
      },
      decline: (input) => {
        consentSignal?.throwIfAborted();
        return rpc(
          "aiConsent/decline",
          {
            ...input,
            botId: consentTarget.botId,
            groupId: consentTarget.groupId,
            routineId: consentTarget.routineId,
          },
          { requestContext: consentContext, signal: consentSignal },
        );
      },
      coalesceKey,
    });
  }
  consentSignal?.throwIfAborted();
}
