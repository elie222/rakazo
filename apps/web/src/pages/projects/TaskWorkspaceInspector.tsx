import { Trans, useLingui } from "@lingui/react/macro";
import type { DevCandidateFile, DevFeedbackSide, DevTaskDetail } from "@rakazo/contracts";
import {
  Badge,
  Button,
  Empty,
  EmptyHeader,
  EmptyTitle,
  Field,
  FieldGroup,
  FieldLabel,
  Input,
  SectionHeading,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
  toast,
} from "@rakazo/ui-web";
import {
  CheckCircle2,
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

interface DiffDisplayLine {
  side: DevFeedbackSide;
  lineNumber: number;
  text: string;
  raw: string;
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
  onTaskUpdated,
}: {
  task: DevTaskDetail;
  onTaskUpdated: () => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [confirmReset, setConfirmReset] = useState(false);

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
      await client.devWorkspace.workspace.recover({
        taskId: task.id,
        action,
        operationKey: `recover:${action}:${Date.now()}`,
      });
      onTaskUpdated();
    },
    stale: [queries.devWorkspace.tasks.get.key(), queries.devWorkspace.tasks.list.key()],
    onSaved: () => toast.success(t`Workspace reconciled`),
    failed: t`Could not recover workspace`,
  });

  return (
    <aside
      aria-label={t`Task workspace`}
      className="flex min-h-0 w-[440px] shrink-0 flex-col bg-background xl:w-[500px]"
    >
      {task.reconciliation.driftDetected || task.reconciliation.interrupted ? (
        <div className="space-y-2 border-b border-border p-3">
          <Notice tone="warning">
            {task.reconciliation.interrupted ? (
              <Trans>Previous workspace operation was interrupted</Trans>
            ) : (
              <Trans>Workspace files diverged from the saved candidate</Trans>
            )}
            {task.reconciliation.interruptionReason
              ? ` (${task.reconciliation.interruptionReason})`
              : ""}
          </Notice>
          <div className="flex flex-wrap gap-2">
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
            <Button
              size="sm"
              variant="destructive-secondary"
              disabled={recover.pending}
              onClick={() => setConfirmReset(true)}
            >
              <RotateCcw className="size-3.5" data-icon="inline-start" />
              <Trans>Reset to base</Trans>
            </Button>
          </div>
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
          <PlanTab task={task} onTaskUpdated={onTaskUpdated} />
        </TabsContent>

        <TabsContent value="changes" className="min-h-0 flex-1 overflow-y-auto p-4">
          <DiffReviewTab task={task} onTaskUpdated={onTaskUpdated} />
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

function PlanTab({ task, onTaskUpdated }: { task: DevTaskDetail; onTaskUpdated: () => void }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const latestPlan = task.plans[0] ?? null;
  const [editing, setEditing] = useState(!latestPlan);
  const [summary, setSummary] = useState(latestPlan?.summary ?? "");
  const [stepsText, setStepsText] = useState(
    latestPlan?.planSteps.map((step) => step.title).join("\n") ?? "",
  );
  const [scopeText, setScopeText] = useState(latestPlan?.writeScope.join("\n") ?? "");
  const [checksText, setChecksText] = useState(
    latestPlan?.namedChecks.join(", ") ??
      task.project.checkCommands.map((check) => check.name).join(", "),
  );

  useEffect(() => {
    setEditing(!latestPlan);
    setSummary(latestPlan?.summary ?? "");
    setStepsText(latestPlan?.planSteps.map((step) => step.title).join("\n") ?? "");
    setScopeText(latestPlan?.writeScope.join("\n") ?? "");
    setChecksText(
      latestPlan?.namedChecks.join(", ") ??
        task.project.checkCommands.map((check) => check.name).join(", "),
    );
  }, [task.id, latestPlan?.id, task.project.checkCommands]);

  const savePlan = useSave({
    save: async (
      input: {
        summary: string;
        planSteps: Array<{ id: string; title: string }>;
        writeScope: string[];
        namedChecks: string[];
      },
      client,
    ) => {
      await client.devWorkspace.plans.save({
        taskId: task.id,
        ...input,
      });
      setEditing(false);
      onTaskUpdated();
    },
    stale: [queries.devWorkspace.tasks.get.key(), queries.devWorkspace.tasks.list.key()],
    onSaved: () => toast.success(t`Plan revision saved`),
    failed: t`Could not save plan`,
  });

  const approvePlan = useSave({
    save: async (_: undefined, client) => {
      if (!latestPlan) return;
      await client.devWorkspace.plans.approve({
        taskId: task.id,
        planVersion: latestPlan.version,
        workspaceGeneration: task.workspaceGeneration,
        operation: "workspace.write",
        operationKey: `approve:v${latestPlan.version}:g${task.workspaceGeneration}:${Date.now()}`,
      });
      onTaskUpdated();
    },
    stale: [queries.devWorkspace.tasks.get.key(), queries.devWorkspace.tasks.list.key()],
    onSaved: () => toast.success(t`Plan approved for workspace writes`),
    failed: t`Could not approve plan`,
  });

  const isApproved = Boolean(
    latestPlan &&
      latestPlan.status === "approved" &&
      task.approvedPlanVersion === latestPlan.version &&
      task.approvedWorkspaceGeneration === task.workspaceGeneration,
  );

  if (editing) {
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
          const namedChecks = checksText
            .split(",")
            .map((entry) => entry.trim())
            .filter(Boolean);
          if (!summary.trim() || steps.length === 0) return;
          savePlan.run({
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
              onChange={(event) => setSummary(event.target.value)}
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
              onChange={(event) => setStepsText(event.target.value)}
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
              onChange={(event) => setScopeText(event.target.value)}
              placeholder="src/"
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="plan-checks">
              <Trans>Named checks (comma-separated)</Trans>
            </FieldLabel>
            <Input
              id="plan-checks"
              value={checksText}
              onChange={(event) => setChecksText(event.target.value)}
              placeholder={task.project.checkCommands.map((c) => c.name).join(", ")}
            />
          </Field>
        </FieldGroup>
        <div className="flex justify-end gap-2">
          {latestPlan ? (
            <Button type="button" variant="secondary" onClick={() => setEditing(false)}>
              <Trans>Cancel</Trans>
            </Button>
          ) : null}
          <Button type="submit" disabled={savePlan.pending || !summary.trim() || !stepsText.trim()}>
            <Trans>Save plan</Trans>
          </Button>
        </div>
      </form>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="flex flex-wrap items-baseline gap-2">
            <SectionHeading variant="title">
              <Trans>Plan v{latestPlan!.version}</Trans>
            </SectionHeading>
            <span className="text-caption text-muted-foreground">
              <Trans>gen {latestPlan!.workspaceGeneration}</Trans>
            </span>
          </div>
          <p className="mt-1 text-body-sm text-foreground">{latestPlan!.summary}</p>
        </div>
        <Badge variant={isApproved ? "default" : "secondary"}>
          {isApproved ? <Trans>Approved</Trans> : latestPlan!.status}
        </Badge>
      </div>

      <ol className="list-decimal space-y-1.5 ps-5 text-body-sm text-foreground">
        {latestPlan!.planSteps.map((step) => (
          <li key={step.id}>{step.title}</li>
        ))}
      </ol>

      <div className="space-y-1 rounded-xl border border-border bg-card p-3 text-caption">
        <p className="font-medium text-foreground">
          <Trans>Write scope</Trans>
        </p>
        <p className="font-mono text-muted-foreground">
          {latestPlan!.writeScope.length > 0
            ? latestPlan!.writeScope.join(", ")
            : t`Read-only (no write paths)`}
        </p>
        {latestPlan!.namedChecks.length > 0 ? (
          <>
            <p className="pt-1 font-medium text-foreground">
              <Trans>Named checks</Trans>
            </p>
            <p className="text-muted-foreground">{latestPlan!.namedChecks.join(", ")}</p>
          </>
        ) : null}
      </div>

      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="secondary" onClick={() => setEditing(true)}>
          <Trans>Revise plan</Trans>
        </Button>
        {!isApproved ? (
          <Button disabled={approvePlan.pending} onClick={() => approvePlan.run(undefined)}>
            <CheckCircle2 className="size-4" data-icon="inline-start" />
            <Trans>Approve plan v{latestPlan!.version}</Trans>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function DiffReviewTab({
  task,
  onTaskUpdated,
}: {
  task: DevTaskDetail;
  onTaskUpdated: () => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const candidate = task.activeCandidate;
  const [selectedPath, setSelectedPath] = useState<string | null>(
    candidate?.changedFiles[0]?.path ?? null,
  );
  const [anchorLine, setAnchorLine] = useState<DiffDisplayLine | null>(null);
  const [feedbackComment, setFeedbackComment] = useState("");

  useEffect(() => {
    setSelectedPath((current) =>
      candidate?.changedFiles.some((file) => file.path === current)
        ? current
        : (candidate?.changedFiles[0]?.path ?? null),
    );
    setAnchorLine(null);
    setFeedbackComment("");
  }, [candidate?.id]);

  const activeFile: DevCandidateFile | null = useMemo(
    () => candidate?.changedFiles.find((file) => file.path === selectedPath) ?? null,
    [candidate, selectedPath],
  );
  const displayLines = useMemo(
    () => (activeFile ? parseDiffDisplayLines(activeFile.patch) : []),
    [activeFile],
  );

  const submitFeedback = useSave({
    save: async (
      input: {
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
      await client.devWorkspace.feedback.submit({
        taskId: task.id,
        ...input,
        sendToThread: true,
      });
      setAnchorLine(null);
      setFeedbackComment("");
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
          <Trans>Approve a plan and let the bot edit files to review exact patches here.</Trans>
        </p>
      </Empty>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div>
          <SectionHeading variant="title">
            <Trans>Candidate #{candidate.sequence}</Trans>
          </SectionHeading>
          <p className="font-mono text-caption text-muted-foreground">
            {candidate.treeDigest.slice(0, 12)}
          </p>
        </div>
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
              setSelectedPath(file.path);
              setAnchorLine(null);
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
          {displayLines.map((line, index) => (
            <button
              key={`${line.side}-${line.lineNumber}-${index}`}
              type="button"
              onClick={() => setAnchorLine(line)}
              className={`flex w-full items-start gap-2 px-2.5 py-0.5 text-start hover:bg-accent ${
                anchorLine === line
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
          ))}
        </div>
      ) : null}

      {anchorLine && activeFile ? (
        <form
          className="space-y-2.5 rounded-xl border border-border bg-card p-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!feedbackComment.trim()) return;
            submitFeedback.run({
              candidateId: candidate.id,
              path: activeFile.path,
              side: anchorLine.side,
              lineStart: anchorLine.lineNumber,
              lineEnd: anchorLine.lineNumber,
              selectedText: anchorLine.text || anchorLine.raw,
              comment: feedbackComment.trim(),
            });
          }}
        >
          <div className="flex items-center gap-1.5 text-caption font-medium text-foreground">
            <MessageSquarePlus className="size-3.5" />
            <Trans>
              Feedback on {activeFile.path}:L{anchorLine.lineNumber} ({anchorLine.side})
            </Trans>
          </div>
          <Textarea
            rows={2}
            value={feedbackComment}
            onChange={(event) => setFeedbackComment(event.target.value)}
            placeholder={t`Request a change on this line...`}
            required
          />
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="secondary" onClick={() => setAnchorLine(null)}>
              <Trans>Cancel</Trans>
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={submitFeedback.pending || !feedbackComment.trim()}
            >
              <Trans>Send feedback</Trans>
            </Button>
          </div>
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
                {item.path}:L{item.lineStart} ({item.side})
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
  const queries = useSpaceQueries();
  const candidate = task.activeCandidate;

  const runCheck = useSave({
    save: async (checkName: string, client) => {
      if (!candidate) return;
      await client.devWorkspace.checks.run({
        taskId: task.id,
        candidateId: candidate.id,
        checkName,
        operationKey: `check:${candidate.id}:${checkName}:${Date.now()}`,
      });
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
        <div className="space-y-2">
          {task.project.checkCommands.map((check) => (
            <div
              key={check.name}
              className="flex items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2.5"
            >
              <div className="min-w-0">
                <p className="truncate text-body-sm font-medium text-foreground">{check.name}</p>
                <p className="truncate font-mono text-caption text-muted-foreground">
                  {[check.command, ...check.args].join(" ")}
                </p>
              </div>
              <Button
                size="sm"
                variant="secondary"
                disabled={!candidate || runCheck.pending}
                onClick={() => runCheck.run(check.name)}
              >
                <Play className="size-3.5" data-icon="inline-start" />
                <Trans>Run</Trans>
              </Button>
            </div>
          ))}
        </div>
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
                      {receipt.status}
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
