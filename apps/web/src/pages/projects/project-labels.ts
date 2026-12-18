import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type {
  DevFeedbackSide,
  DevPlanRevision,
  DevTaskCheck,
  DevTaskSummary,
  ModelCatalogEntry,
  ModelCredential,
} from "@rakazo/contracts";
import { resolveSelectableModelId } from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { connectedModelOptions } from "../../lib/models/model-catalog";

export function formatTaskModelLabel(
  model:
    | { provider: string | null | undefined; modelId: string | null | undefined }
    | null
    | undefined,
  catalog: readonly ModelCatalogEntry[],
  credentials: readonly ModelCredential[],
  fallbackLabel: string,
): string {
  const modelId = model?.modelId?.trim();
  if (!modelId) return fallbackLabel;
  const provider = model?.provider ?? null;
  const localizedCatalog = catalog.map(localizeModelEntry);
  const directMatch = localizedCatalog.find(
    (entry) =>
      (provider ? entry.provider === provider : true) &&
      (entry.id === modelId ||
        resolveSelectableModelId(localizedCatalog, entry.provider, entry.id) === modelId),
  );
  if (directMatch) return directMatch.label;

  if (credentials.length > 0) {
    const connectedChoice = connectedModelOptions([...credentials], [...catalog]).find(
      (choice) => (provider ? choice.provider === provider : true) && choice.modelId === modelId,
    );
    if (connectedChoice) return connectedChoice.modelLabel ?? connectedChoice.label;
  }

  return modelId;
}

export function useProjectLabels() {
  const { t } = useLingui();

  const taskStatusLabels: Record<DevTaskSummary["status"], string> = {
    planning: t`Planning`,
    ready: t`Ready`,
    running: t`Working`,
    waiting_approval: t`Waiting for approval`,
    review: t`In review`,
    verified: t`Verified`,
    interrupted: t`Interrupted`,
    drifted: t`Drifted`,
    archived: t`Archived`,
  };

  const planStatusLabels: Record<DevPlanRevision["status"], string> = {
    draft: t`Draft`,
    approved: t`Approved`,
    superseded: t`Superseded`,
    invalidated: t`Invalidated`,
  };

  const checkStatusLabels: Record<DevTaskCheck["status"], string> = {
    queued: t`Queued`,
    running: t`Running`,
    passed: t`Passed`,
    failed: t`Failed`,
    interrupted: t`Interrupted`,
  };

  const feedbackSideLabels: Record<DevFeedbackSide, string> = {
    add: t`Added`,
    del: t`Removed`,
    context: t`Context`,
  };

  return {
    taskStatusLabel: (status: DevTaskSummary["status"]) => taskStatusLabels[status],
    planStatusLabel: (status: DevPlanRevision["status"]) => planStatusLabels[status],
    checkStatusLabel: (status: DevTaskCheck["status"]) => checkStatusLabels[status],
    feedbackSideLabel: (side: DevFeedbackSide) => feedbackSideLabels[side],
    changedFileCountLabel: (count: number) =>
      t`${plural(count, { one: "# file", other: "# files" })}`,
    defaultModelLabel: t`Default model`,
  };
}
