# Projects

Look for `devWorkspace` in the [RPC contract](../../packages/contracts/src/dev-workspace/dev-workspace-rpc.ts).
[API routes](../../apps/api/src/routes/dev-workspace.ts) and
[agent tools](../../packages/adapters/src/runs/tools/run-tools-dev-workspace.ts) share the
[workspace services](../../packages/adapters/src/dev-workspace/workspace-service.ts).

## Connections across modules

- **Access.** For missing projects, check [operator setup](../self-host-configuration.md#projects-for-local-git-repositories)
  and the [Labs gate](../../apps/api/src/routes/context.ts). For private task access, compare
  [thread targeting](../../apps/api/src/threads/thread-target.ts),
  [run assembly](../../packages/adapters/src/runs/assembly/run-assembly-records.ts) and
  [`assertAuthorizedDevTask`](../../packages/adapters/src/dev-workspace/workspace-service-shared.ts).
- **Approvals.** [Edits](../../packages/adapters/src/dev-workspace/workspace-execution-service.ts)
  and [checks](../../packages/adapters/src/dev-workspace/workspace-checks-service.ts)
  use the same [grant policy](../../packages/adapters/src/dev-workspace/workspace-plan-grants.ts)
  with distinct operations.
- **Candidate history.** Approved edits and drift capture both
  [publish a snapshot](../../packages/adapters/src/dev-workspace/workspace-candidates.ts).
- **Helper permissions.** Compare what [tool selection](../../packages/adapters/src/runs/tools/run-tool-selection.ts)
  offers with what the agent tool handlers allow on direct calls.
- **Interrupted checks.** [Task reconciliation](../../packages/adapters/src/dev-workspace/workspace-tasks-service.ts)
  and the [backup job](../../packages/adapters/src/runs/wakeups/background-job-handlers.ts)
  share [`recoverOrphanedChecks`](../../packages/adapters/src/dev-workspace/workspace-check-recovery.ts).
- **Stale web or desktop state.** Follow the `projects` signal from
  [ProjectsPage](../../apps/web/src/pages/projects/ProjectsPage.tsx) to
  [query invalidation](../../apps/web/src/lib/query/space-changes.ts).

## Focused verification

- Git, checks and tool access — `pnpm exec vitest run packages/adapters/src/dev-workspace run-tools-dev-workspace`.
  For container isolation, follow the [offline image instructions](../../infra/sandboxes/workspace-checks/README.md).
- Approvals, drift and recovery — `pnpm test:integration --spec=dev-workspace.postgres.test.ts`.
- Thread privacy — `pnpm test:integration --spec=dev-task-privacy.postgres.test.ts`.
- Web and desktop — `pnpm exec vitest run ProjectsPage.test.tsx`. Leave the
  [two-task restart journey](../../apps/web/e2e/projects/two-task-journey.spec.ts) to CI.
