import { Trans, useLingui } from "@lingui/react/macro";
import type {
  AnalyticsOnboardingChecklistAction,
  OnboardingChecklistStepId,
} from "@rakazo/contracts";
import { DOWNLOAD_URL, summarizeOnboardingChecklist } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import { Button, cn } from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, ChevronUp, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { analyticsSurface, desktopBridge } from "../../lib/platform/desktop";
import { useQueryUserId, useSpaceQueries } from "../../lib/query/query";
import { rpc } from "../../lib/query/rpc";
import { isOnboardingChecklistIncomplete } from "../../lib/query/space-changes";
import { useBilling } from "../billing/SubscriptionGate";

const DISMISSED_PREFIX = "rakazo:onboarding-checklist-dismissed:";
const COLLAPSED_PREFIX = "rakazo:onboarding-checklist-collapsed:";

function readFlag(key: string): boolean {
  try {
    return window.localStorage.getItem(key) !== null;
  } catch {
    return false;
  }
}

function writeFlag(key: string, value: boolean) {
  try {
    if (value) window.localStorage.setItem(key, "1");
    else window.localStorage.removeItem(key);
  } catch {
    // Storage can be unavailable; local state still updates for this session.
  }
}

function trackChecklist(
  action: AnalyticsOnboardingChecklistAction,
  step?: OnboardingChecklistStepId,
) {
  const capture = rpc.analytics?.onboardingChecklist;
  if (!capture) return;
  void bestEffort(
    "track onboarding checklist",
    Promise.resolve().then(() =>
      capture({ action, ...(step ? { step } : {}), surface: analyticsSurface() }),
    ),
  );
}

function focusComposer() {
  const composer = document.querySelector<HTMLTextAreaElement>(
    '[data-testid="composer-bar"] textarea',
  );
  composer?.focus();
}

export function OnboardingChecklist({
  onWriteMessage,
  onOpenIntegrations,
  onOpenRoutines,
  onCreateBot,
  onVisibleChange,
  shown = true,
}: {
  onWriteMessage: () => void;
  onOpenIntegrations: () => void;
  onOpenRoutines: () => void;
  onCreateBot: () => void;
  onVisibleChange?: (visible: boolean) => void;
  shown?: boolean;
}) {
  const { t } = useLingui();
  const userId = useQueryUserId();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const { refresh: refreshBilling } = useBilling();
  const dismissedKey = userId ? `${DISMISSED_PREFIX}${userId}` : null;
  const collapsedKey = userId ? `${COLLAPSED_PREFIX}${userId}` : null;
  const [dismissed, setDismissed] = useState(() => (dismissedKey ? readFlag(dismissedKey) : false));
  const [collapsed, setCollapsed] = useState(() => (collapsedKey ? readFlag(collapsedKey) : false));

  const checklist = useQuery({
    ...queries.onboarding.checklist.queryOptions(),
    enabled: !dismissed,
    staleTime: 30_000,
    refetchOnWindowFocus: (query) =>
      isOnboardingChecklistIncomplete(query.state.data) ? "always" : false,
    refetchOnReconnect: (query) =>
      isOnboardingChecklistIncomplete(query.state.data) ? "always" : false,
  });

  const data = checklist.data;
  const visible = Boolean(!dismissed && data?.eligible && data.steps.length);
  const loadingOrVisible = !dismissed && (checklist.isPending || visible);
  const viewedUserRef = useRef<string | null>(null);
  const lastEarnedRef = useRef(0);
  useEffect(() => {
    onVisibleChange?.(loadingOrVisible);
  }, [onVisibleChange, loadingOrVisible]);
  useEffect(() => {
    const earned = data?.earnedRewardCents ?? 0;
    if (earned <= lastEarnedRef.current) return;
    lastEarnedRef.current = earned;
    // Newly granted milestone credits land during the checklist read; refresh billing so
    // the account menu and Billing panel reflect the new balance immediately.
    refreshBilling?.();
    void queryClient.invalidateQueries({ queryKey: queries.billing.status.queryKey() });
  }, [data?.earnedRewardCents, queryClient, queries.billing.status, refreshBilling]);
  useEffect(() => {
    if (!visible || !shown || !userId || viewedUserRef.current === userId) return;
    viewedUserRef.current = userId;
    trackChecklist("viewed");
  }, [visible, shown, userId]);
  if (!visible || !data) return null;

  const { completedCount, totalCount, allDone, progressPercent } = summarizeOnboardingChecklist(
    data.steps,
  );
  const isDesktop = Boolean(desktopBridge());

  function dismiss() {
    if (dismissedKey) writeFlag(dismissedKey, true);
    setDismissed(true);
    trackChecklist("dismissed");
  }

  function toggleCollapsed() {
    const next = !collapsed;
    if (collapsedKey) writeFlag(collapsedKey, next);
    setCollapsed(next);
    trackChecklist(next ? "collapsed" : "expanded");
  }

  const labels: Record<OnboardingChecklistStepId, string> = {
    first_message: t`Write a message`,
    connect_app: t`Connect an app`,
    create_routine: t`Create a routine`,
    second_bot: t`Create a second bot`,
    get_app: isDesktop ? t`Get mobile app` : t`Get desktop app`,
  };

  function handleStepClick(stepId: OnboardingChecklistStepId) {
    trackChecklist("step_clicked", stepId);
    if (stepId === "first_message") {
      onWriteMessage();
      requestAnimationFrame(focusComposer);
    } else if (stepId === "connect_app") onOpenIntegrations();
    else if (stepId === "create_routine") onOpenRoutines();
    else if (stepId === "second_bot") onCreateBot();
    else if (stepId === "get_app") window.open(DOWNLOAD_URL, "_blank", "noopener,noreferrer");
  }

  return (
    <section
      data-testid="onboarding-checklist"
      className="mx-2.5 rounded-xl border border-border bg-card px-2.5 py-2.5 text-card-foreground"
    >
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          onClick={toggleCollapsed}
          aria-expanded={!collapsed}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-start"
        >
          <span className="truncate text-body font-medium">
            {allDone ? <Trans>All set</Trans> : <Trans>Get started</Trans>}
          </span>
          <span className="shrink-0 text-body-sm tabular-nums text-muted-foreground">
            {completedCount}/{totalCount}
          </span>
          {collapsed ? (
            <ChevronUp aria-hidden className="ms-auto size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronDown aria-hidden className="ms-auto size-3.5 shrink-0 text-muted-foreground" />
          )}
        </button>
        <Button
          variant="ghost"
          size="icon-xs"
          className="-me-1"
          aria-label={t`Dismiss`}
          onClick={dismiss}
        >
          <X className="size-3.5" />
        </Button>
      </div>

      <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full bg-foreground transition-[width] duration-300"
          style={{ width: `${progressPercent}%` }}
        />
      </div>

      {!collapsed ? (
        <ul className="mt-2 space-y-0.5">
          {data.steps.map((step) => (
            <li key={step.id}>
              <button
                type="button"
                disabled={step.completed}
                onClick={() => handleStepClick(step.id)}
                className={cn(
                  "-mx-1.5 flex w-[calc(100%+0.75rem)] items-center gap-2 rounded-lg px-1.5 py-1.5 text-start text-body-sm transition-colors",
                  step.completed
                    ? "cursor-default text-muted-foreground"
                    : "hover:bg-accent text-foreground",
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    "grid size-4 shrink-0 place-items-center rounded-full border",
                    step.completed
                      ? "border-transparent bg-success text-background"
                      : "border-muted-foreground/40",
                  )}
                >
                  {step.completed ? <Check className="size-2.5 stroke-[3]" /> : null}
                </span>
                <span className={cn("min-w-0 flex-1 truncate", step.completed && "line-through")}>
                  {labels[step.id]}
                </span>
                {step.rewardCents > 0 ? (
                  <span
                    className={cn(
                      "shrink-0 tabular-nums",
                      step.completed ? "font-medium text-success" : "text-muted-foreground",
                    )}
                  >
                    {t`+${step.rewardCents} credits`}
                  </span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
