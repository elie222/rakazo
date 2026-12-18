import { Trans, useLingui } from "@lingui/react/macro";
import type { DevTaskDetail } from "@rakazo/contracts";
import {
  Badge,
  Button,
  Checkbox,
  Field,
  FieldGroup,
  FieldLabel,
  FormActions,
  SectionHeading,
  Textarea,
  toast,
} from "@rakazo/ui-web";
import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, ListChecks, Send } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import {
  applyApprovedPlanToTaskDetail,
  hasActiveGrant,
  latestPlanRevision,
  planApprovalKey,
  useRetryKeyPool,
} from "./inspector-helpers";
import { useProjectLabels } from "./project-labels";

export function TaskPlanTab({
  task,
  onTaskUpdated,
  onThreadUpdated,
  onShowChat,
}: {
  task: DevTaskDetail;
  onTaskUpdated: () => void;
  onThreadUpdated: () => void;
  onShowChat: () => void;
}) {
  const { t } = useLingui();
  const labels = useProjectLabels();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const latestPlan = latestPlanRevision(task);
  const continueKeys = useRetryKeyPool();

  const [editing, setEditing] = useState(!latestPlan);
  const [dirty, setDirty] = useState(false);
  const [summary, setSummary] = useState(() => latestPlan?.summary ?? "");
  const [stepsText, setStepsText] = useState(
    () => latestPlan?.planSteps.map((step) => step.title).join("\n") ?? "",
  );
  const [scopeText, setScopeText] = useState(() => latestPlan?.writeScope.join("\n") ?? "");
  const [selectedChecks, setSelectedChecks] = useState<string[]>(
    () => latestPlan?.namedChecks ?? task.project.checkCommands.map((check) => check.name),
  );
  const previousPlanIdRef = useRef<string | null>(latestPlan?.id ?? null);

  useEffect(() => {
    const nextPlanId = latestPlan?.id ?? null;
    if (previousPlanIdRef.current === nextPlanId) return;
    previousPlanIdRef.current = nextPlanId;
    if (!dirty && latestPlan) {
      setEditing(false);
      setSummary(latestPlan.summary);
      setStepsText(latestPlan.planSteps.map((step) => step.title).join("\n"));
      setScopeText(latestPlan.writeScope.join("\n"));
      setSelectedChecks(latestPlan.namedChecks);
    }
  }, [latestPlan, dirty]);

  const openEditor = () => {
    setSummary(latestPlan?.summary ?? "");
    setStepsText(latestPlan?.planSteps.map((step) => step.title).join("\n") ?? "");
    setScopeText(latestPlan?.writeScope.join("\n") ?? "");
    setSelectedChecks(
      latestPlan?.namedChecks ?? task.project.checkCommands.map((check) => check.name),
    );
    setDirty(false);
    setEditing(true);
  };

  const savePlan = useSave({
    save: async (
      input: {
        taskId: string;
        summary: string;
        planSteps: Array<{ id: string; title: string }>;
        writeScope: string[];
        namedChecks: string[];
      },
      client,
    ) => {
      const saved = await client.devWorkspace.plans.save(input);
      const taskDetailKey = queries.devWorkspace.tasks.get.queryKey({
        input: { taskId: input.taskId },
      });
      queryClient.setQueryData<DevTaskDetail>(taskDetailKey, (current) => {
        if (!current) return current;
        const supersededPlans = current.plans.map((plan) =>
          plan.status === "draft" || plan.status === "approved"
            ? { ...plan, status: "superseded" as const }
            : plan,
        );
        const invalidatedGrants = current.grants.map((grant) =>
          grant.status === "granted" ? { ...grant, status: "invalidated" as const } : grant,
        );
        return {
          ...current,
          activePlanVersion: saved.version,
          approvedPlanVersion: null,
          approvedWorkspaceGeneration: null,
          plans: [saved, ...supersededPlans.filter((plan) => plan.id !== saved.id)],
          grants: invalidatedGrants,
        };
      });
      previousPlanIdRef.current = saved.id;
      setDirty(false);
      setEditing(false);
      onTaskUpdated();
    },
    stale: [queries.devWorkspace.tasks.get.key(), queries.devWorkspace.tasks.list.key()],
    onSaved: () => toast.success(t`Plan revision saved`),
    failed: t`Could not save plan`,
  });

  const approvePlan = useSave({
    save: async (
      input: {
        taskId: string;
        planVersion: number;
        workspaceGeneration: number;
        operation: "workspace.write" | "workspace.check";
      },
      client,
    ) => {
      const operationKey = planApprovalKey(
        input.planVersion,
        input.workspaceGeneration,
        input.operation,
      );
      const approved = await client.devWorkspace.plans.approve({
        ...input,
        operationKey,
      });
      const taskDetailKey = queries.devWorkspace.tasks.get.queryKey({
        input: { taskId: input.taskId },
      });
      queryClient.setQueryData<DevTaskDetail>(taskDetailKey, (current) =>
        applyApprovedPlanToTaskDetail(
          current,
          approved.plan,
          approved.grant,
          input.operation,
          operationKey,
        ),
      );
      onTaskUpdated();
      return input.operation;
    },
    stale: [queries.devWorkspace.tasks.get.key(), queries.devWorkspace.tasks.list.key()],
    onSaved: (operation) =>
      toast.success(
        operation === "workspace.check"
          ? t`Named checks approved for this plan`
          : t`Plan approved for workspace writes`,
      ),
    failed: t`Could not approve plan`,
  });

  const continueImplementing = useSave({
    save: async (
      input: {
        taskId: string;
        threadId: string;
        planVersion: number;
        workspaceGeneration: number;
      },
      client,
    ) => {
      const slot = `${input.taskId}:continue:v${input.planVersion}:g${input.workspaceGeneration}`;
      const clientNonce = continueKeys.obtain(slot, "continue");
      await client.threads.send({
        devTaskId: input.taskId,
        expectedThreadId: input.threadId,
        text: t`Plan v${input.planVersion} is approved. Continue implementing the approved plan.`,
        clientNonce,
      });
      continueKeys.release(slot);
      onThreadUpdated();
      onTaskUpdated();
      onShowChat();
    },
    onSaved: () => toast.success(t`Sent implementation request to task thread`),
    failed: t`Could not start implementation`,
  });

  const hasWriteApproval = Boolean(
    latestPlan &&
      latestPlan.status === "approved" &&
      hasActiveGrant(task, latestPlan, "workspace.write") &&
      task.approvedPlanVersion === latestPlan.version &&
      task.approvedWorkspaceGeneration === task.workspaceGeneration,
  );
  const hasCheckGrant = hasActiveGrant(task, latestPlan, "workspace.check");
  const canContinueImplementing =
    hasWriteApproval && !task.reconciliation.driftDetected && !task.reconciliation.interrupted;

  if (editing || !latestPlan) {
    return (
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          const steps = stepsText
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
            .map((title, index) => ({ id: `step-${index + 1}`, title }));
          const writeScope = scopeText
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean);
          const validProjectCheckNames = new Set(
            task.project.checkCommands.map((check) => check.name),
          );
          const namedChecks = selectedChecks.filter((name) => validProjectCheckNames.has(name));
          if (!summary.trim() || steps.length === 0) return;
          savePlan.run({
            taskId: task.id,
            summary: summary.trim(),
            planSteps: steps,
            writeScope,
            namedChecks,
          });
        }}
      >
        <SectionHeading variant="title">
          {latestPlan ? <Trans>Revise plan</Trans> : <Trans>Draft plan</Trans>}
        </SectionHeading>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="plan-summary">
              <Trans>Summary</Trans>
            </FieldLabel>
            <Textarea
              id="plan-summary"
              rows={2}
              value={summary}
              onChange={(event) => {
                setSummary(event.target.value);
                setDirty(true);
              }}
              placeholder={t`What this task will change`}
              required
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="plan-steps">
              <Trans>Steps (one per line)</Trans>
            </FieldLabel>
            <Textarea
              id="plan-steps"
              rows={4}
              value={stepsText}
              onChange={(event) => {
                setStepsText(event.target.value);
                setDirty(true);
              }}
              placeholder={t`Update formatter\nAdd unit test`}
              required
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="plan-scope">
              <Trans>Allowed write paths (one per line)</Trans>
            </FieldLabel>
            <Textarea
              id="plan-scope"
              rows={2}
              value={scopeText}
              onChange={(event) => {
                setScopeText(event.target.value);
                setDirty(true);
              }}
              placeholder="src/"
            />
          </Field>
          <Field>
            <FieldLabel>
              <Trans>Named checks</Trans>
            </FieldLabel>
            {task.project.checkCommands.length === 0 ? (
              <p className="text-caption text-muted-foreground">
                <Trans>No checks are configured on this project.</Trans>
              </p>
            ) : (
              <div className="space-y-2 rounded-xl border border-border bg-card p-3">
                {task.project.checkCommands.map((check) => {
                  const checked = selectedChecks.includes(check.name);
                  const checkboxId = `plan-check-${check.name}`;
                  return (
                    <Field key={check.name} orientation="horizontal">
                      <Checkbox
                        id={checkboxId}
                        checked={checked}
                        onCheckedChange={(nextChecked) => {
                          setSelectedChecks((current) =>
                            nextChecked
                              ? current.includes(check.name)
                                ? current
                                : [...current, check.name]
                              : current.filter((item) => item !== check.name),
                          );
                          setDirty(true);
                        }}
                      />
                      <FieldLabel
                        htmlFor={checkboxId}
                        className="min-w-0 cursor-pointer flex-col items-start gap-0.5"
                      >
                        <span className="text-body-sm font-medium text-foreground">
                          {check.name}
                        </span>
                        <span className="truncate font-mono text-caption font-normal text-muted-foreground">
                          {[check.command, ...check.args].join(" ")}
                        </span>
                      </FieldLabel>
                    </Field>
                  );
                })}
              </div>
            )}
          </Field>
        </FieldGroup>
        <FormActions>
          {latestPlan ? (
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                setDirty(false);
                setEditing(false);
              }}
            >
              <Trans>Cancel</Trans>
            </Button>
          ) : null}
          <Button type="submit" disabled={savePlan.pending || !summary.trim() || !stepsText.trim()}>
            <Trans>Save plan</Trans>
          </Button>
        </FormActions>
      </form>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="flex flex-wrap items-baseline gap-2">
            <SectionHeading variant="title">
              <Trans>Plan v{latestPlan.version}</Trans>
            </SectionHeading>
            <span className="text-caption text-muted-foreground">
              <Trans>Generation {latestPlan.workspaceGeneration}</Trans>
            </span>
          </div>
          <p className="mt-1 text-body-sm text-foreground">{latestPlan.summary}</p>
        </div>
        <Badge variant={hasWriteApproval ? "default" : "secondary"}>
          {hasWriteApproval ? <Trans>Approved</Trans> : labels.planStatusLabel(latestPlan.status)}
        </Badge>
      </div>

      <ol className="list-decimal space-y-1.5 ps-5 text-body-sm text-foreground">
        {latestPlan.planSteps.map((step) => (
          <li key={step.id}>{step.title}</li>
        ))}
      </ol>

      <div className="space-y-1.5 rounded-xl border border-border bg-card p-3 text-caption">
        <p className="font-medium text-foreground">
          <Trans>Write scope</Trans>
        </p>
        <p className="font-mono text-muted-foreground">
          {latestPlan.writeScope.length > 0
            ? latestPlan.writeScope.join(", ")
            : t`Read-only (no write paths)`}
        </p>
        {latestPlan.namedChecks.length > 0 ? (
          <>
            <p className="pt-1 font-medium text-foreground">
              <Trans>Named checks</Trans>
            </p>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-muted-foreground">{latestPlan.namedChecks.join(", ")}</p>
              <Badge variant={hasCheckGrant ? "default" : "outline"}>
                {hasCheckGrant ? (
                  <Trans>Checks approved</Trans>
                ) : (
                  <Trans>Checks not approved</Trans>
                )}
              </Badge>
            </div>
          </>
        ) : null}
      </div>

      <FormActions>
        <Button type="button" variant="secondary" onClick={openEditor}>
          <Trans>Revise plan</Trans>
        </Button>
        {hasWriteApproval && latestPlan.namedChecks.length > 0 && !hasCheckGrant ? (
          <Button
            type="button"
            variant="secondary"
            disabled={approvePlan.pending}
            onClick={() =>
              approvePlan.run({
                taskId: task.id,
                planVersion: latestPlan.version,
                workspaceGeneration: task.workspaceGeneration,
                operation: "workspace.check",
              })
            }
          >
            <ListChecks className="size-4" data-icon="inline-start" />
            <Trans>Approve checks</Trans>
          </Button>
        ) : null}
        {!hasWriteApproval ? (
          <Button
            type="button"
            disabled={approvePlan.pending}
            onClick={() =>
              approvePlan.run({
                taskId: task.id,
                planVersion: latestPlan.version,
                workspaceGeneration: task.workspaceGeneration,
                operation: "workspace.write",
              })
            }
          >
            <CheckCircle2 className="size-4" data-icon="inline-start" />
            <Trans>Approve plan v{latestPlan.version}</Trans>
          </Button>
        ) : canContinueImplementing ? (
          <Button
            type="button"
            disabled={continueImplementing.pending}
            onClick={() =>
              continueImplementing.run({
                taskId: task.id,
                threadId: task.threadId,
                planVersion: latestPlan.version,
                workspaceGeneration: task.workspaceGeneration,
              })
            }
          >
            <Send className="size-4" data-icon="inline-start" />
            <Trans>Continue implementing</Trans>
          </Button>
        ) : null}
      </FormActions>
    </div>
  );
}
