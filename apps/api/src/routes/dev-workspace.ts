import {
  applyApprovedTaskEdit,
  approveDevPlanRevision,
  archiveDevProject,
  archiveDevTask,
  createDevProject,
  createDevTask,
  exportCandidatePatch,
  getDevProject,
  getDevTaskDetail,
  getDevWorkspaceCapabilities,
  listDevProjects,
  listDevTaskCandidates,
  listDevTaskChecks,
  listDevTasks,
  promoteProjectPreference,
  reconcileTaskWorkspace,
  recoverTaskWorkspace,
  removeProjectPreference,
  runDevTaskCheck,
  saveDevPlanRevision,
  submitCandidateFeedback,
  updateDevProject,
  updateDevTask,
  workspaceStateDir,
} from "@rakazo/adapters";
import { sendAsUser } from "../threads/thread-send.js";
import type { RouterContext } from "./context.js";

export function devWorkspaceRoutes(ctx: RouterContext) {
  const { deps, projectsEnabled, codexCatalog } = ctx;

  const workspaceDeps = () => ({
    prisma: deps.prisma,
    events: deps.events,
    jobs: deps.jobs,
    config: {
      authorizedRoots: deps.env.workspaceRoots ?? [],
      stateDir: deps.env.workspaceStateDir ?? workspaceStateDir(deps.dataDir),
      checkRunnerImage: deps.env.workspaceCheckImage,
    },
    deploymentModel: deps.env.deploymentModelConfigured
      ? { provider: deps.env.defaultProvider, model: deps.env.defaultModel }
      : null,
  });

  return {
    devWorkspace: {
      capabilities: projectsEnabled.devWorkspace.capabilities.handler(({ context }) =>
        getDevWorkspaceCapabilities(workspaceDeps(), context.actor),
      ),
      projects: {
        list: projectsEnabled.devWorkspace.projects.list.handler(({ context, input }) =>
          listDevProjects(workspaceDeps(), context.actor, input ?? {}),
        ),
        get: projectsEnabled.devWorkspace.projects.get.handler(({ context, input }) =>
          getDevProject(workspaceDeps(), context.actor, input.projectId),
        ),
        create: projectsEnabled.devWorkspace.projects.create.handler(({ context, input }) =>
          createDevProject(workspaceDeps(), context.actor, input),
        ),
        update: projectsEnabled.devWorkspace.projects.update.handler(({ context, input }) =>
          updateDevProject(workspaceDeps(), context.actor, input),
        ),
        promotePreference: projectsEnabled.devWorkspace.projects.promotePreference.handler(
          ({ context, input }) => promoteProjectPreference(workspaceDeps(), context.actor, input),
        ),
        removePreference: projectsEnabled.devWorkspace.projects.removePreference.handler(
          ({ context, input }) => removeProjectPreference(workspaceDeps(), context.actor, input),
        ),
        archive: projectsEnabled.devWorkspace.projects.archive.handler(({ context, input }) =>
          archiveDevProject(workspaceDeps(), context.actor, input.projectId, input.archived),
        ),
      },
      tasks: {
        list: projectsEnabled.devWorkspace.tasks.list.handler(({ context, input }) =>
          listDevTasks(workspaceDeps(), context.actor, input ?? {}),
        ),
        get: projectsEnabled.devWorkspace.tasks.get.handler(({ context, input }) =>
          getDevTaskDetail(workspaceDeps(), context.actor, input.taskId),
        ),
        create: projectsEnabled.devWorkspace.tasks.create.handler(async ({ context, input }) => {
          const created = await createDevTask(workspaceDeps(), context.actor, {
            projectId: input.projectId,
            botId: input.botId,
            title: input.title,
            clientNonce: input.clientNonce,
            baseRef: input.baseRef,
            modelProvider: input.modelProvider,
            modelId: input.modelId,
            thinkingLevel: input.thinkingLevel,
            taskPreferences: input.taskPreferences,
          });
          if (input.initialPrompt?.trim()) {
            await sendAsUser({ ...deps, codexCatalog }, context.actor, {
              devTaskId: created.id,
              text: input.initialPrompt.trim(),
              clientNonce: input.clientNonce ?? `dev-task-init:${created.id}`,
            });
          }
          return getDevTaskDetail(workspaceDeps(), context.actor, created.id);
        }),
        update: projectsEnabled.devWorkspace.tasks.update.handler(({ context, input }) =>
          updateDevTask(workspaceDeps(), context.actor, input),
        ),
        archive: projectsEnabled.devWorkspace.tasks.archive.handler(({ context, input }) =>
          archiveDevTask(workspaceDeps(), context.actor, input.taskId, input.archived),
        ),
      },
      plans: {
        save: projectsEnabled.devWorkspace.plans.save.handler(({ context, input }) =>
          saveDevPlanRevision(workspaceDeps(), context.actor, {
            ...input,
            createdByActor: "user",
          }),
        ),
        approve: projectsEnabled.devWorkspace.plans.approve.handler(({ context, input }) =>
          approveDevPlanRevision(workspaceDeps(), context.actor, input),
        ),
      },
      workspace: {
        reconcile: projectsEnabled.devWorkspace.workspace.reconcile.handler(({ context, input }) =>
          reconcileTaskWorkspace(workspaceDeps(), context.actor, input.taskId),
        ),
        recover: projectsEnabled.devWorkspace.workspace.recover.handler(({ context, input }) =>
          recoverTaskWorkspace(workspaceDeps(), context.actor, input),
        ),
        applyEdit: projectsEnabled.devWorkspace.workspace.applyEdit.handler(({ context, input }) =>
          applyApprovedTaskEdit(workspaceDeps(), context.actor, input),
        ),
      },
      candidates: {
        list: projectsEnabled.devWorkspace.candidates.list.handler(({ context, input }) =>
          listDevTaskCandidates(workspaceDeps(), context.actor, input.taskId),
        ),
        exportPatch: projectsEnabled.devWorkspace.candidates.exportPatch.handler(
          ({ context, input }) => exportCandidatePatch(workspaceDeps(), context.actor, input),
        ),
      },
      feedback: {
        submit: projectsEnabled.devWorkspace.feedback.submit.handler(async ({ context, input }) => {
          const feedback = await submitCandidateFeedback(workspaceDeps(), context.actor, {
            taskId: input.taskId,
            candidateId: input.candidateId,
            path: input.path,
            side: input.side,
            lineStart: input.lineStart,
            lineEnd: input.lineEnd,
            selectedText: input.selectedText,
            comment: input.comment,
            clientNonce: input.clientNonce,
          });
          if (input.sendToThread && !feedback.threadMessageId) {
            const lineLabel =
              input.lineStart === input.lineEnd
                ? `L${input.lineStart}`
                : `L${input.lineStart}-L${input.lineEnd}`;
            const nonce = `dev-feedback:${feedback.id}`;
            const text = [
              `Review feedback on ${input.path} (${lineLabel}, ${input.side}, candidate ${input.candidateId.slice(0, 8)}):`,
              `> ${input.selectedText.split("\n").join("\n> ")}`,
              "",
              input.comment.trim(),
            ].join("\n");
            await sendAsUser({ ...deps, codexCatalog }, context.actor, {
              devTaskId: input.taskId,
              text,
              clientNonce: nonce,
            });
            const task = await deps.prisma.devTask.findUnique({
              where: { id: input.taskId },
              select: { threadId: true },
            });
            if (task) {
              const message = await deps.prisma.message.findFirst({
                where: { threadId: task.threadId, clientNonce: nonce },
                select: { id: true },
              });
              if (message) {
                await deps.prisma.devTaskFeedback.update({
                  where: { id: feedback.id },
                  data: { threadMessageId: message.id },
                });
                return { ...feedback, threadMessageId: message.id };
              }
            }
          }
          return feedback;
        }),
      },
      checks: {
        run: projectsEnabled.devWorkspace.checks.run.handler(({ context, input }) =>
          runDevTaskCheck(workspaceDeps(), context.actor, input),
        ),
        list: projectsEnabled.devWorkspace.checks.list.handler(({ context, input }) =>
          listDevTaskChecks(workspaceDeps(), context.actor, input),
        ),
      },
    },
  };
}
