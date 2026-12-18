import { Trans, useLingui } from "@lingui/react/macro";
import type {
  DevCandidateFile,
  DevFeedbackSide,
  DevPlanRevision,
  DevTaskDetail,
} from "@rakazo/contracts";
import {
  Badge,
  Button,
  Empty,
  EmptyHeader,
  EmptyTitle,
  FormActions,
  SectionHeading,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
  toast,
} from "@rakazo/ui-web";
import { useQueryClient } from "@tanstack/react-query";
import {
  Download,
  FileDiff,
  ListChecks,
  MessageSquarePlus,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Notice } from "../../components/Notice";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import {
  applyApprovedPlanToTaskDetail,
  approvedCurrentPlan,
  hasActiveGrant,
  planApprovalKey,
  useRetryKeyPool,
} from "./inspector-helpers";
import { useProjectLabels } from "./project-labels";
import { TaskPlanTab } from "./TaskPlanTab";

interface DiffDisplayLine {
  side: DevFeedbackSide;
  lineNumber: number;
  text: string;
  raw: string;
}

interface FeedbackDraft {
  candidateId: string;
  path: string;
  line: DiffDisplayLine;
  comment: string;
}

function parseDiffDisplayLines(patch: string): DiffDisplayLine[] {
  const lines = patch.split("\n");
  const result: DiffDisplayLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (const line of lines) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      oldLine = Number.parseInt(hunk[1]!, 10);
      newLine = Number.parseInt(hunk[2]!, 10);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) {
      result.push({ side: "add", lineNumber: newLine, text: line.slice(1), raw: line });
      newLine += 1;
    } else if (line.startsWith("-")) {
      result.push({ side: "del", lineNumber: oldLine, text: line.slice(1), raw: line });
      oldLine += 1;
    } else if (line.startsWith(" ")) {
      result.push({ side: "context", lineNumber: newLine, text: line.slice(1), raw: line });
      oldLine += 1;
      newLine += 1;
    }
  }
  return result;
}

export function TaskWorkspaceInspector({
  task,
  activeOnNarrow = true,
  className = "flex w-[400px] xl:w-[460px]",
  onTaskUpdated,
  onThreadUpdated,
  onShowChat,
}: {
  task: DevTaskDetail;
  activeOnNarrow?: boolean;
  className?: string;
  onTaskUpdated: () => void;
  onThreadUpdated: () => void;
  onShowChat: () => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [confirmReset, setConfirmReset] = useState(false);
  const recoveryKeys = useRetryKeyPool();

  const reconcile = useSave({
    save: async (_: undefined, client) => {
      await client.devWorkspace.workspace.reconcile({ taskId: task.id });
      onTaskUpdated();
    },
    stale: [queries.devWorkspace.tasks.get.key()],
    failed: t`Could not reconcile workspace`,
  });

  const recover = useSave({
    save: async (action: "capture_drift" | "reset_to_base" | "clear_interruption", client) => {
      const slot = `${task.id}:${task.version}:${task.workspaceGeneration}:${action}`;
      const operationKey = recoveryKeys.obtain(slot, `recover:${action}`);
      await client.devWorkspace.workspace.recover({
        taskId: task.id,
        action,
        operationKey,
      });
      recoveryKeys.release(slot);
      onTaskUpdated();
    },
    stale: [queries.devWorkspace.tasks.get.key(), queries.devWorkspace.tasks.list.key()],
    onSaved: () => toast.success(t`Workspace reconciled`),
    failed: t`Could not recover workspace`,
  });

  return (
    <aside
      aria-label={t`Task workspace`}
      data-pane="review"
      data-pane-active={activeOnNarrow ? "true" : "false"}
      className={`${className} min-h-0 shrink-0 flex-col bg-background`}
    >
      {task.reconciliation.driftDetected || task.reconciliation.interrupted ? (
        <div className="space-y-2 border-b border-border p-3">
          <Notice tone="warning">
            <span>
              {task.reconciliation.interrupted ? (
                <Trans>Previous workspace operation was interrupted</Trans>
              ) : (
                <Trans>Workspace files diverged from the saved candidate</Trans>
              )}
            </span>
            {task.reconciliation.interruptionReason ? (
              <span className="mt-1 block text-caption text-muted-foreground">
                {task.reconciliation.interruptionReason}
              </span>
            ) : null}
          </Notice>
          <FormActions
            destructive={
              <Button
                size="sm"
                variant="destructive-secondary"
                disabled={recover.pending}
                onClick={() => setConfirmReset(true)}
              >
                <RotateCcw className="size-3.5" data-icon="inline-start" />
                <Trans>Reset to base</Trans>
              </Button>
            }
          >
            {task.reconciliation.driftDetected ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={recover.pending}
                onClick={() => recover.run("capture_drift")}
              >
                <Trans>Capture drift as candidate</Trans>
              </Button>
            ) : null}
            {task.reconciliation.interrupted ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={recover.pending}
                onClick={() => recover.run("clear_interruption")}
              >
                <Trans>Clear interruption</Trans>
              </Button>
            ) : null}
          </FormActions>
        </div>
      ) : null}

      <Tabs defaultValue="plan" className="flex min-h-0 flex-1 flex-col">
        <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
          <TabsList>
            <TabsTrigger value="plan">
              <ShieldCheck className="size-3.5" />
              <Trans>Plan</Trans>
            </TabsTrigger>
            <TabsTrigger value="changes">
              <FileDiff className="size-3.5" />
              <Trans>Changes ({task.changedFileCount})</Trans>
            </TabsTrigger>
            <TabsTrigger value="checks">
              <ListChecks className="size-3.5" />
              <Trans>Checks</Trans>
            </TabsTrigger>
          </TabsList>
          <Button
            size="icon"
            variant="ghost"
            aria-label={t`Reconcile workspace`}
            disabled={reconcile.pending}
            onClick={() => reconcile.run(undefined)}
          >
            <RefreshCw className="size-4" />
          </Button>
        </div>

        <TabsContent value="plan" className="min-h-0 flex-1 overflow-y-auto p-4">
          <TaskPlanTab
            task={task}
            onTaskUpdated={onTaskUpdated}
            onThreadUpdated={onThreadUpdated}
            onShowChat={onShowChat}
          />
        </TabsContent>

        <TabsContent value="changes" className="min-h-0 flex-1 overflow-y-auto p-4">
          <DiffReviewTab
            task={task}
            onTaskUpdated={onTaskUpdated}
            onThreadUpdated={onThreadUpdated}
          />
        </TabsContent>

        <TabsContent value="checks" className="min-h-0 flex-1 overflow-y-auto p-4">
          <ChecksTab task={task} onTaskUpdated={onTaskUpdated} />
        </TabsContent>
      </Tabs>

      <ConfirmDialog
        open={confirmReset}
        onCancel={() => setConfirmReset(false)}
        title={t`Reset task workspace?`}
        description={t`This discards uncommitted working tree changes, starts a fresh worktree generation from the pinned base commit, and invalidates existing plan approvals.`}
        confirmLabel={t`Reset workspace`}
        variant="destructive"
        onConfirm={() => {
          recover.run("reset_to_base");
          setConfirmReset(false);
        }}
      />
    </aside>
  );
}

function DiffReviewTab({
  task,
  onTaskUpdated,
  onThreadUpdated,
}: {
  task: DevTaskDetail;
  onTaskUpdated: () => void;
  onThreadUpdated: () => void;
}) {
  const { t } = useLingui();
  const labels = useProjectLabels();
  const queries = useSpaceQueries();
  const candidate = task.activeCandidate;
  const feedbackKeys = useRetryKeyPool();

  const [selectedPath, setSelectedPath] = useState<string | null>(
    candidate?.changedFiles[0]?.path ?? null,
  );
  const [feedbackDraft, setFeedbackDraft] = useState<FeedbackDraft | null>(null);

  useEffect(() => {
    setSelectedPath((current) =>
      candidate?.changedFiles.some((file) => file.path === current)
        ? current
        : (candidate?.changedFiles[0]?.path ?? null),
    );
    setFeedbackDraft(null);
    feedbackKeys.clear();
  }, [candidate?.id]);

  const activeFile: DevCandidateFile | null = useMemo(
    () => candidate?.changedFiles.find((file) => file.path === selectedPath) ?? null,
    [candidate, selectedPath],
  );
  const displayLines = useMemo(
    () => (activeFile ? parseDiffDisplayLines(activeFile.patch) : []),
    [activeFile],
  );

  const activeFeedbackDraft =
    feedbackDraft &&
    candidate &&
    activeFile &&
    feedbackDraft.candidateId === candidate.id &&
    feedbackDraft.path === activeFile.path
      ? feedbackDraft
      : null;

  const submitFeedback = useSave({
    save: async (
      input: {
        taskId: string;
        candidateId: string;
        path: string;
        side: DevFeedbackSide;
        lineStart: number;
        lineEnd: number;
        selectedText: string;
        comment: string;
      },
      client,
    ) => {
      const slot = `${input.taskId}:${input.candidateId}:${input.path}:${input.side}:${input.lineStart}:${input.lineEnd}:${input.comment}`;
      const clientNonce = feedbackKeys.obtain(slot, "feedback");
      await client.devWorkspace.feedback.submit({
        ...input,
        sendToThread: true,
        clientNonce,
      });
      feedbackKeys.release(slot);
      setFeedbackDraft(null);
      onThreadUpdated();
      onTaskUpdated();
    },
    stale: [queries.devWorkspace.tasks.get.key()],
    onSaved: () => toast.success(t`Line feedback sent to task thread`),
    failed: t`Could not submit feedback`,
  });

  const exportPatch = useSave({
    save: async (_: undefined, client) => {
      const exported = await client.devWorkspace.candidates.exportPatch({
        taskId: task.id,
        candidateId: candidate?.id,
      });
      const blob = new Blob([exported.patchText], { type: "text/x-diff;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = exported.filename;
      anchor.click();
      URL.revokeObjectURL(url);
    },
    onSaved: () => toast.success(t`Patch exported`),
    failed: t`Could not export patch`,
  });

  if (!candidate || candidate.changedFiles.length === 0) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyTitle>
            <Trans>No file changes yet</Trans>
          </EmptyTitle>
        </EmptyHeader>
        <p className="text-body-sm text-muted-foreground">
          <Trans>Approve a plan and let the bot edit files to review patches here.</Trans>
        </p>
      </Empty>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <SectionHeading variant="title">
          <Trans>Candidate #{candidate.sequence}</Trans>
        </SectionHeading>
        <Button
          size="sm"
          variant="secondary"
          disabled={exportPatch.pending}
          onClick={() => exportPatch.run(undefined)}
        >
          <Download className="size-3.5" data-icon="inline-start" />
          <Trans>Export patch</Trans>
        </Button>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {candidate.changedFiles.map((file) => (
          <Button
            key={file.path}
            size="sm"
            variant={file.path === selectedPath ? "secondary" : "ghost"}
            onClick={() => {
              if (file.path !== selectedPath) {
                setSelectedPath(file.path);
                setFeedbackDraft(null);
                feedbackKeys.clear();
              }
            }}
          >
            <span className="font-mono text-caption">{file.path}</span>
            <span className="ms-1 text-caption text-muted-foreground">
              +{file.additions}/-{file.deletions}
            </span>
          </Button>
        ))}
      </div>

      {activeFile ? (
        <div className="overflow-x-auto rounded-xl border border-border bg-card font-mono text-caption">
          {displayLines.map((line, index) => {
            const isAnchored =
              activeFeedbackDraft?.line.side === line.side &&
              activeFeedbackDraft?.line.lineNumber === line.lineNumber &&
              activeFeedbackDraft?.line.raw === line.raw;
            return (
              <button
                key={`${line.side}-${line.lineNumber}-${index}`}
                type="button"
                onClick={() => {
                  if (isAnchored) return;
                  feedbackKeys.clear();
                  setFeedbackDraft({
                    candidateId: candidate.id,
                    path: activeFile.path,
                    line,
                    comment: "",
                  });
                }}
                className={`flex w-full items-start gap-2 px-2.5 py-0.5 text-start hover:bg-accent ${
                  isAnchored
                    ? "bg-accent"
                    : line.side === "add"
                      ? "text-foreground"
                      : line.side === "del"
                        ? "text-muted-foreground line-through"
                        : "text-muted-foreground"
                }`}
              >
                <span className="w-8 shrink-0 select-none text-end text-faint-foreground">
                  {line.lineNumber}
                </span>
                <span className="whitespace-pre-wrap break-all">{line.raw}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      {activeFeedbackDraft ? (
        <form
          className="space-y-2.5 rounded-xl border border-border bg-card p-3"
          onSubmit={(event) => {
            event.preventDefault();
            const trimmedComment = activeFeedbackDraft.comment.trim();
            if (!trimmedComment) return;
            submitFeedback.run({
              taskId: task.id,
              candidateId: activeFeedbackDraft.candidateId,
              path: activeFeedbackDraft.path,
              side: activeFeedbackDraft.line.side,
              lineStart: activeFeedbackDraft.line.lineNumber,
              lineEnd: activeFeedbackDraft.line.lineNumber,
              selectedText: activeFeedbackDraft.line.text || activeFeedbackDraft.line.raw,
              comment: trimmedComment,
            });
          }}
        >
          <div className="flex items-center gap-1.5 text-caption font-medium text-foreground">
            <MessageSquarePlus className="size-3.5" />
            <Trans>
              Feedback on {activeFeedbackDraft.path}, line {activeFeedbackDraft.line.lineNumber} (
              {labels.feedbackSideLabel(activeFeedbackDraft.line.side)})
            </Trans>
          </div>
          <Textarea
            rows={2}
            aria-label={t`Line feedback comment`}
            value={activeFeedbackDraft.comment}
            onChange={(event) => {
              const nextComment = event.target.value;
              setFeedbackDraft((current) =>
                current &&
                current.candidateId === activeFeedbackDraft.candidateId &&
                current.path === activeFeedbackDraft.path
                  ? { ...current, comment: nextComment }
                  : current,
              );
            }}
            placeholder={t`Request a change on this line...`}
            required
          />
          <FormActions>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => {
                setFeedbackDraft(null);
                feedbackKeys.clear();
              }}
            >
              <Trans>Cancel</Trans>
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={submitFeedback.pending || !activeFeedbackDraft.comment.trim()}
            >
              <Trans>Send feedback</Trans>
            </Button>
          </FormActions>
        </form>
      ) : null}

      {task.feedback.length > 0 ? (
        <div className="space-y-2">
          <SectionHeading variant="label">
            <Trans>Submitted feedback</Trans>
          </SectionHeading>
          {task.feedback.map((item) => (
            <div
              key={item.id}
              className="rounded-lg border border-border bg-card p-2.5 text-body-sm"
            >
              <p className="font-mono text-caption text-muted-foreground">
                <Trans>
                  {item.path}, line {item.lineStart} ({labels.feedbackSideLabel(item.side)})
                </Trans>
              </p>
              <p className="mt-1 text-foreground">{item.comment}</p>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function ChecksTab({ task, onTaskUpdated }: { task: DevTaskDetail; onTaskUpdated: () => void }) {
  const { t } = useLingui();
  const labels = useProjectLabels();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const candidate = task.activeCandidate;
  const checkKeys = useRetryKeyPool();

  useEffect(() => {
    checkKeys.clear();
  }, [candidate?.id]);

  const approvedPlan = approvedCurrentPlan(task);
  const approvedCheckNames = new Set(approvedPlan?.namedChecks ?? []);
  const hasCheckGrant = hasActiveGrant(task, approvedPlan, "workspace.check");

  const approveChecks = useSave({
    save: async (plan: DevPlanRevision, client) => {
      const operationKey = planApprovalKey(
        plan.version,
        task.workspaceGeneration,
        "workspace.check",
      );
      const approved = await client.devWorkspace.plans.approve({
        taskId: task.id,
        planVersion: plan.version,
        workspaceGeneration: task.workspaceGeneration,
        operation: "workspace.check",
        operationKey,
      });
      const taskDetailKey = queries.devWorkspace.tasks.get.queryKey({
        input: { taskId: task.id },
      });
      queryClient.setQueryData<DevTaskDetail>(taskDetailKey, (current) =>
        applyApprovedPlanToTaskDetail(
          current,
          approved.plan,
          approved.grant,
          "workspace.check",
          operationKey,
        ),
      );
      onTaskUpdated();
    },
    stale: [queries.devWorkspace.tasks.get.key(), queries.devWorkspace.tasks.list.key()],
    onSaved: () => toast.success(t`Named checks approved for this plan`),
    failed: t`Could not approve checks`,
  });

  const runCheck = useSave({
    save: async (checkName: string, client) => {
      if (!candidate) return;
      const slot = `${task.id}:${candidate.id}:${checkName}`;
      const operationKey = checkKeys.obtain(slot, `check:${candidate.id}:${checkName}`);
      await client.devWorkspace.checks.run({
        taskId: task.id,
        candidateId: candidate.id,
        checkName,
        operationKey,
      });
      checkKeys.release(slot);
      onTaskUpdated();
    },
    stale: [queries.devWorkspace.tasks.get.key(), queries.devWorkspace.tasks.list.key()],
    onSaved: () => toast.success(t`Check finished`),
    failed: t`Could not run check`,
  });

  return (
    <div className="space-y-4">
      <SectionHeading variant="title">
        <Trans>Named checks</Trans>
      </SectionHeading>

      {task.project.checkCommands.length === 0 ? (
        <Notice tone="warning">
          <Trans>No named checks are configured on this project.</Trans>
        </Notice>
      ) : (
        <>
          {!approvedPlan ? (
            <Notice tone="warning">
              <Trans>
                Approve a plan for generation {task.workspaceGeneration} that names the checks you
                want to run.
              </Trans>
            </Notice>
          ) : approvedPlan.namedChecks.length === 0 ? (
            <Notice tone="warning">
              <Trans>
                Plan v{approvedPlan.version} names no checks. Revise the plan to include checks.
              </Trans>
            </Notice>
          ) : !hasCheckGrant ? (
            <div className="space-y-2">
              <Notice tone="warning">
                <Trans>
                  Checks for plan v{approvedPlan.version} (generation {task.workspaceGeneration})
                  may require explicit check approval before running.
                </Trans>
              </Notice>
              <FormActions>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={approveChecks.pending}
                  onClick={() => approveChecks.run(approvedPlan)}
                >
                  <ListChecks className="size-3.5" data-icon="inline-start" />
                  <Trans>Approve checks</Trans>
                </Button>
              </FormActions>
            </div>
          ) : (
            <p className="text-caption text-muted-foreground">
              <Trans>
                Check approval active for plan v{approvedPlan.version} (generation{" "}
                {task.workspaceGeneration}).
              </Trans>
            </p>
          )}

          <div className="space-y-2">
            {task.project.checkCommands.map((check) => {
              const excludedByApprovedPlan = Boolean(
                approvedPlan && !approvedCheckNames.has(check.name),
              );
              return (
                <div
                  key={check.name}
                  className="flex items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2.5"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="truncate text-body-sm font-medium text-foreground">
                        {check.name}
                      </p>
                      {excludedByApprovedPlan ? (
                        <Badge variant="outline">
                          <Trans>Not in approved plan</Trans>
                        </Badge>
                      ) : null}
                    </div>
                    <p className="truncate font-mono text-caption text-muted-foreground">
                      {[check.command, ...check.args].join(" ")}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!candidate || runCheck.pending || excludedByApprovedPlan}
                    onClick={() => runCheck.run(check.name)}
                  >
                    <Play className="size-3.5" data-icon="inline-start" />
                    <Trans>Run</Trans>
                  </Button>
                </div>
              );
            })}
          </div>
        </>
      )}

      {task.checks.length > 0 ? (
        <div className="space-y-2">
          <SectionHeading variant="label">
            <Trans>Check receipts</Trans>
          </SectionHeading>
          {task.checks.map((receipt) => {
            const isCurrentCandidate = candidate?.id === receipt.candidateId;
            return (
              <div
                key={receipt.id}
                className="space-y-1.5 rounded-xl border border-border bg-card p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-body-sm font-medium text-foreground">
                    {receipt.checkName}
                  </span>
                  <div className="flex items-center gap-1.5">
                    {!isCurrentCandidate ? (
                      <Badge variant="outline">
                        <Trans>Superseded</Trans>
                      </Badge>
                    ) : null}
                    <Badge variant={receipt.status === "passed" ? "default" : "secondary"}>
                      {labels.checkStatusLabel(receipt.status)}
                    </Badge>
                  </div>
                </div>
                {receipt.output ? (
                  <pre className="max-h-40 overflow-auto rounded-lg bg-muted p-2 font-mono text-caption text-muted-foreground">
                    {receipt.output}
                  </pre>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
