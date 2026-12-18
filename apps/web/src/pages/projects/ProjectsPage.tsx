import { Trans, useLingui } from "@lingui/react/macro";
import { followStream } from "@rakazo/core";
import {
  Badge,
  BotAvatar,
  Button,
  Empty,
  EmptyContent,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Input,
  OptionSelect,
  SectionHeading,
  Spinner,
  toast,
} from "@rakazo/ui-web";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderGit2, Plus, Sparkles, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Notice } from "../../components/Notice";
import { WindowChrome } from "../../components/WindowChrome";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { spaceChanged } from "../../lib/query/space-changes";
import { errorText } from "../../lib/query/user-error";
import { useAppRail } from "../shell/app-rail";
import { CreateTaskDialog, OpenProjectDialog } from "./project-dialogs";
import { TaskThreadPane } from "./TaskThreadPane";
import { TaskWorkspaceInspector } from "./TaskWorkspaceInspector";

export function ProjectsPage() {
  const { t } = useLingui();
  const rail = useAppRail();
  const navigate = useNavigate();
  const { projectId, taskId } = useParams<{ projectId?: string; taskId?: string }>();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();

  const [openProjectOpen, setOpenProjectOpen] = useState(false);
  const [createTaskOpen, setCreateTaskOpen] = useState(false);
  const [prefLabel, setPrefLabel] = useState("");
  const [prefValue, setPrefValue] = useState("");
  const [showPrefs, setShowPrefs] = useState(false);

  const capabilitiesQuery = useQuery({
    ...queries.devWorkspace.capabilities.queryOptions(),
    refetchOnWindowFocus: "always",
  });
  const projectsQuery = useQuery({
    ...queries.devWorkspace.projects.list.queryOptions({ input: {} }),
    refetchOnWindowFocus: "always",
  });
  const botsQuery = useQuery(queries.bots.list.queryOptions());

  const projects = projectsQuery.data ?? [];
  const activeProject = projectId
    ? projects.find((project) => project.id === projectId)
    : projects[0];

  const tasksQuery = useQuery({
    ...queries.devWorkspace.tasks.list.queryOptions({
      input: activeProject ? { projectId: activeProject.id } : skipToken,
    }),
    refetchOnWindowFocus: "always",
  });
  const tasks = tasksQuery.data ?? [];
  const activeTaskSummary = taskId ? tasks.find((item) => item.id === taskId) : tasks[0];

  const taskDetailQuery = useQuery({
    ...queries.devWorkspace.tasks.get.queryOptions({
      input: activeTaskSummary ? { taskId: activeTaskSummary.id } : skipToken,
    }),
    refetchOnWindowFocus: "always",
  });

  useEffect(
    () =>
      followStream(
        (signal) => queries.notifications.subscribe.call(undefined, { signal }),
        (frame) => {
          if (frame.type === "projects") {
            void spaceChanged("projects", queryClient);
          }
        },
      ),
    [queries, queryClient],
  );

  const refreshWorkspace = useCallback(() => {
    void spaceChanged("projects", queryClient);
  }, [queryClient]);

  const promotePref = useSave({
    save: async (input: { projectId: string; label: string; value: string }, client) => {
      await client.devWorkspace.projects.promotePreference(input);
      setPrefLabel("");
      setPrefValue("");
      refreshWorkspace();
    },
    stale: [queries.devWorkspace.projects.list.key(), queries.devWorkspace.tasks.get.key()],
    onSaved: () => toast.success(t`Preference saved to project`),
    failed: t`Could not save project preference`,
  });

  const removePref = useSave({
    save: async (input: { projectId: string; preferenceId: string }, client) => {
      await client.devWorkspace.projects.removePreference(input);
      refreshWorkspace();
    },
    stale: [queries.devWorkspace.projects.list.key(), queries.devWorkspace.tasks.get.key()],
    onSaved: () => toast.success(t`Preference removed`),
    failed: t`Could not remove preference`,
  });

  const capabilities = capabilitiesQuery.data;
  const projectOptions = projects.map((project) => ({
    value: project.id,
    label: project.name,
  }));

  return (
    <div className="flex h-full min-h-0 min-w-0 bg-background">
      <aside
        aria-label={t`Projects and tasks`}
        className="flex w-72 shrink-0 flex-col border-e border-sidebar-border bg-sidebar"
      >
        {!rail ? <WindowChrome /> : null}
        <div className="space-y-3 border-b border-sidebar-border p-3">
          <div className="flex items-center justify-between gap-2">
            <SectionHeading variant="title">
              <Trans>Projects</Trans>
            </SectionHeading>
            <Button size="sm" variant="secondary" onClick={() => setOpenProjectOpen(true)}>
              <Plus className="size-3.5" data-icon="inline-start" />
              <Trans>Open</Trans>
            </Button>
          </div>

          {projects.length > 0 ? (
            <OptionSelect
              aria-label={t`Active project`}
              value={activeProject?.id ?? null}
              options={projectOptions}
              onValueChange={(nextProjectId) => {
                void navigate(`/app/projects/${nextProjectId}`);
              }}
            />
          ) : null}

          {activeProject ? (
            <div className="flex items-center justify-between gap-2 text-caption text-muted-foreground">
              <span className="truncate font-mono">
                {activeProject.defaultBaseRef} @ {activeProject.defaultBaseCommit.slice(0, 7)}
              </span>
              <Button size="xs" variant="ghost" onClick={() => setShowPrefs((prev) => !prev)}>
                <Sparkles className="size-3" data-icon="inline-start" />
                <Trans>Prefs ({activeProject.preferences.length})</Trans>
              </Button>
            </div>
          ) : null}

          {activeProject && showPrefs ? (
            <div className="space-y-2 rounded-xl border border-border bg-card p-2.5">
              {activeProject.preferences.map((pref) => (
                <div key={pref.id} className="flex items-start justify-between gap-2 text-caption">
                  <div className="min-w-0">
                    <p className="font-medium text-foreground">{pref.label}</p>
                    <p className="text-muted-foreground">{pref.value}</p>
                  </div>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={t`Remove preference`}
                    onClick={() =>
                      removePref.run({ projectId: activeProject.id, preferenceId: pref.id })
                    }
                  >
                    <Trash2 className="size-3.5 text-muted-foreground" />
                  </Button>
                </div>
              ))}
              <form
                className="space-y-1.5 pt-1"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!prefLabel.trim() || !prefValue.trim()) return;
                  promotePref.run({
                    projectId: activeProject.id,
                    label: prefLabel.trim(),
                    value: prefValue.trim(),
                  });
                }}
              >
                <Input
                  size="sm"
                  value={prefLabel}
                  onChange={(event) => setPrefLabel(event.target.value)}
                  placeholder={t`Preference name`}
                />
                <Input
                  size="sm"
                  value={prefValue}
                  onChange={(event) => setPrefValue(event.target.value)}
                  placeholder={t`Rule shared across tasks`}
                />
                <Button
                  type="submit"
                  size="sm"
                  variant="secondary"
                  className="w-full"
                  disabled={promotePref.pending || !prefLabel.trim() || !prefValue.trim()}
                >
                  <Trans>Save project preference</Trans>
                </Button>
              </form>
            </div>
          ) : null}
        </div>

        <div className="flex items-center justify-between px-3 py-2">
          <SectionHeading variant="label">
            <Trans>Tasks</Trans>
          </SectionHeading>
          {activeProject ? (
            <Button size="sm" variant="secondary" onClick={() => setCreateTaskOpen(true)}>
              <Plus className="size-3.5" data-icon="inline-start" />
              <Trans>New task</Trans>
            </Button>
          ) : null}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {projectsQuery.isPending || (activeProject && tasksQuery.isPending) ? (
            <div className="flex justify-center py-8">
              <Spinner />
            </div>
          ) : !activeProject ? (
            <p className="px-2 py-4 text-body-sm text-muted-foreground">
              <Trans>Open an authorized repository to create development tasks.</Trans>
            </p>
          ) : tasks.length === 0 ? (
            <p className="px-2 py-4 text-body-sm text-muted-foreground">
              <Trans>No tasks yet in {activeProject.name}.</Trans>
            </p>
          ) : (
            <ul className="space-y-1">
              {tasks.map((task) => {
                const selected = task.id === activeTaskSummary?.id;
                return (
                  <li key={task.id}>
                    <button
                      type="button"
                      onClick={() =>
                        void navigate(`/app/projects/${activeProject.id}/tasks/${task.id}`)
                      }
                      className={`flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-start transition-colors ${
                        selected ? "bg-accent text-foreground" : "hover:bg-accent/60"
                      }`}
                    >
                      <BotAvatar color={task.bot.color} avatarSet={task.bot.avatarSet} size={24} />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-body-sm font-medium text-foreground">
                          {task.title}
                        </p>
                        <div className="mt-1 flex flex-wrap items-center gap-1">
                          <Badge variant="secondary">{task.status}</Badge>
                          {task.hasPendingApproval ? (
                            <Badge variant="outline">
                              <Trans>Needs input</Trans>
                            </Badge>
                          ) : null}
                          {task.changedFileCount > 0 ? (
                            <span className="text-caption text-muted-foreground">
                              {task.changedFileCount}f
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </aside>

      <main className="flex min-h-0 min-w-0 flex-1">
        {capabilitiesQuery.error || projectsQuery.error ? (
          <div className="p-6">
            <Notice tone="error">
              {errorText(
                capabilitiesQuery.error ?? projectsQuery.error,
                t`Could not load projects`,
              )}
            </Notice>
          </div>
        ) : capabilities && !capabilities.spaceAllowed ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <Notice tone="warning">
              <Trans>Development workspaces are disabled by this Space policy.</Trans>
            </Notice>
          </div>
        ) : projectsQuery.isPending || (activeProject && tasksQuery.isPending) ? (
          <div className="m-auto">
            <Spinner />
          </div>
        ) : tasksQuery.error ? (
          <Notice tone="error">{errorText(tasksQuery.error, t`Could not load tasks`)}</Notice>
        ) : projectId && !activeProject ? (
          <Notice tone="warning">
            <Trans>Project unavailable</Trans>
          </Notice>
        ) : taskId && !activeTaskSummary ? (
          <Notice tone="warning">
            <Trans>Task unavailable</Trans>
          </Notice>
        ) : !activeProject ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <FolderGit2 />
                </EmptyMedia>
                <EmptyTitle>
                  <Trans>Open an authorized project</Trans>
                </EmptyTitle>
              </EmptyHeader>
              <EmptyContent>
                <p className="text-body-sm text-muted-foreground">
                  <Trans>
                    Work with your existing bots inside isolated task threads, reviewable plans,
                    exact diffs, and named checks.
                  </Trans>
                </p>
                <Button onClick={() => setOpenProjectOpen(true)}>
                  <Plus className="size-4" data-icon="inline-start" />
                  <Trans>Open project</Trans>
                </Button>
              </EmptyContent>
            </Empty>
          </div>
        ) : !activeTaskSummary ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <FolderGit2 />
                </EmptyMedia>
                <EmptyTitle>
                  <Trans>Create your first task in {activeProject.name}</Trans>
                </EmptyTitle>
              </EmptyHeader>
              <EmptyContent>
                <Button onClick={() => setCreateTaskOpen(true)}>
                  <Plus className="size-4" data-icon="inline-start" />
                  <Trans>New task</Trans>
                </Button>
              </EmptyContent>
            </Empty>
          </div>
        ) : taskDetailQuery.isPending ? (
          <div className="flex flex-1 items-center justify-center">
            <Spinner />
          </div>
        ) : taskDetailQuery.error || !taskDetailQuery.data ? (
          <div className="p-6">
            <Notice tone="error">
              {errorText(taskDetailQuery.error, t`Could not load task workspace`)}
            </Notice>
          </div>
        ) : (
          <>
            <TaskThreadPane
              key={taskDetailQuery.data.threadId}
              task={taskDetailQuery.data}
              onTaskUpdated={refreshWorkspace}
            />
            <TaskWorkspaceInspector
              key={taskDetailQuery.data.id}
              task={taskDetailQuery.data}
              onTaskUpdated={refreshWorkspace}
            />
          </>
        )}
      </main>

      <OpenProjectDialog
        open={openProjectOpen}
        onOpenChange={setOpenProjectOpen}
        repositories={capabilities?.authorizedRepositories ?? []}
        onCreated={(project) => {
          refreshWorkspace();
          void navigate(`/app/projects/${project.id}`);
        }}
      />

      {activeProject ? (
        <CreateTaskDialog
          key={activeProject.id}
          open={createTaskOpen}
          onOpenChange={setCreateTaskOpen}
          project={activeProject}
          bots={botsQuery.data ?? []}
          onCreated={(task) => {
            refreshWorkspace();
            void navigate(`/app/projects/${activeProject.id}/tasks/${task.id}`);
          }}
        />
      ) : null}
    </div>
  );
}
