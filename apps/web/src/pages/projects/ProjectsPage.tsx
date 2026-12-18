import { Trans, useLingui } from "@lingui/react/macro";
import type { DevProject, DevTaskDetail, DevTaskSummary } from "@rakazo/contracts";
import { followStream } from "@rakazo/core";
import {
  Badge,
  BotAvatar,
  Button,
  buttonVariants,
  Empty,
  EmptyContent,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Field,
  FieldLabel,
  FormActions,
  Input,
  OptionSelect,
  SectionHeading,
  Spinner,
  ToggleGroup,
  ToggleGroupItem,
  toast,
} from "@rakazo/ui-web";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, FolderGit2, Plus, Sparkles, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Notice } from "../../components/Notice";
import { WindowChrome } from "../../components/WindowChrome";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { spaceChanged } from "../../lib/query/space-changes";
import { errorText } from "../../lib/query/user-error";
import { useMemberLimits } from "../../lib/spaces/space-policy";
import { useAppRail } from "../shell/app-rail";
import { CreateTaskDialog, OpenProjectDialog } from "./project-dialogs";
import { formatTaskModelLabel, useProjectLabels } from "./project-labels";
import { TaskThreadPane } from "./TaskThreadPane";
import { TaskWorkspaceInspector } from "./TaskWorkspaceInspector";

type NarrowPane = "tasks" | "chat" | "review";

function taskDetailToSummary(detail: DevTaskDetail): DevTaskSummary {
  const {
    project: _project,
    pinnedSkills: _pinnedSkills,
    taskPreferences: _taskPreferences,
    effectiveModel: _effectiveModel,
    plans: _plans,
    grants: _grants,
    candidates: _candidates,
    activeCandidate: _activeCandidate,
    feedback: _feedback,
    checks: _checks,
    reconciliation: _reconciliation,
    ...summary
  } = detail;
  return summary;
}

export function ProjectsPage() {
  const { t } = useLingui();
  const labels = useProjectLabels();
  const rail = useAppRail();
  const navigate = useNavigate();
  const { projectId, taskId } = useParams<{ projectId?: string; taskId?: string }>();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();

  const [openProjectOpen, setOpenProjectOpen] = useState(false);
  const [createTaskOpen, setCreateTaskOpen] = useState(false);
  const [activePane, setActivePane] = useState<NarrowPane>(() => (taskId ? "chat" : "tasks"));
  const [pinnedProjectId, setPinnedProjectId] = useState<string | null>(null);
  const [pinnedTaskIdsByProject, setPinnedTaskIdsByProject] = useState<Record<string, string>>({});
  const [threadRefreshToken, setThreadRefreshToken] = useState(0);

  const capabilitiesQuery = useQuery({
    ...queries.devWorkspace.capabilities.queryOptions(),
    refetchOnWindowFocus: "always",
  });
  const projectsQuery = useQuery({
    ...queries.devWorkspace.projects.list.queryOptions({ input: {} }),
    enabled: capabilitiesQuery.data?.spaceAllowed === true,
    refetchOnWindowFocus: "always",
  });
  const botsQuery = useQuery(queries.bots.list.queryOptions());
  const modelCredentialsQuery = useQuery(queries.models.credentials.queryOptions());
  const modelCatalogQuery = useQuery(queries.models.list.queryOptions());
  const spacePolicyModel = useMemberLimits().model;

  const projects = projectsQuery.data ?? [];
  const activeProject = projectId
    ? projects.find((project) => project.id === projectId)
    : ((pinnedProjectId ? projects.find((project) => project.id === pinnedProjectId) : undefined) ??
      projects[0]);

  useEffect(() => {
    if (!projectId && activeProject && pinnedProjectId !== activeProject.id) {
      setPinnedProjectId(activeProject.id);
    }
  }, [projectId, activeProject, pinnedProjectId]);

  const tasksQuery = useQuery({
    ...queries.devWorkspace.tasks.list.queryOptions({
      input: activeProject ? { projectId: activeProject.id } : skipToken,
    }),
    refetchOnWindowFocus: "always",
  });
  const tasks = tasksQuery.data ?? [];
  const pinnedTaskId = activeProject ? pinnedTaskIdsByProject[activeProject.id] : undefined;
  const activeTaskSummary = taskId
    ? tasks.find((item) => item.id === taskId)
    : ((pinnedTaskId ? tasks.find((item) => item.id === pinnedTaskId) : undefined) ?? tasks[0]);

  useEffect(() => {
    if (!taskId && activeProject && activeTaskSummary && pinnedTaskId !== activeTaskSummary.id) {
      setPinnedTaskIdsByProject((current) =>
        current[activeProject.id] === activeTaskSummary.id
          ? current
          : { ...current, [activeProject.id]: activeTaskSummary.id },
      );
    }
  }, [taskId, activeProject, activeTaskSummary, pinnedTaskId]);

  const taskDetailQuery = useQuery({
    ...queries.devWorkspace.tasks.get.queryOptions({
      input: activeTaskSummary ? { taskId: activeTaskSummary.id } : skipToken,
    }),
    refetchOnWindowFocus: "always",
  });

  const activeTaskDetail =
    taskDetailQuery.data &&
    activeProject &&
    activeTaskSummary &&
    taskDetailQuery.data.id === activeTaskSummary.id &&
    taskDetailQuery.data.projectId === activeProject.id
      ? taskDetailQuery.data
      : null;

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

  const notifyThreadUpdated = useCallback(() => {
    setThreadRefreshToken((current) => current + 1);
  }, []);

  const capabilities = capabilitiesQuery.data;
  const modelCatalog = modelCatalogQuery.data ?? [];
  const modelCredentials = modelCredentialsQuery.data ?? [];
  const projectOptions = projects.map((project) => ({
    value: project.id,
    label: project.name,
  }));

  const activeTaskModelLabel = activeTaskDetail
    ? formatTaskModelLabel(
        activeTaskDetail.effectiveModel,
        modelCatalog,
        modelCredentials,
        labels.defaultModelLabel,
      )
    : labels.defaultModelLabel;

  const projectUnavailable =
    Boolean(projectId) && !activeProject && !projectsQuery.isPending && !projectsQuery.isFetching;
  const taskUnavailable =
    Boolean(taskId) && !activeTaskSummary && !tasksQuery.isPending && !tasksQuery.isFetching;

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-background">
      <nav
        aria-label={t`Projects navigation`}
        className="flex items-center justify-between gap-2 border-b border-border bg-sidebar px-3 py-2 lg:hidden"
      >
        <Link
          to="/app"
          aria-label={t`Back to chats`}
          className={buttonVariants({
            variant: "ghost",
            size: "sm",
            className: "gap-1 px-2 text-muted-foreground",
          })}
        >
          <ChevronLeft className="size-4" aria-hidden="true" />
          <Trans>Back to chats</Trans>
        </Link>
        <ToggleGroup
          variant="segmented"
          size="sm"
          spacing={1}
          value={[activePane]}
          onValueChange={(values) => {
            const next = values[0];
            if (next === "tasks" || next === "chat" || next === "review") {
              setActivePane(next);
            }
          }}
        >
          <ToggleGroupItem value="tasks">
            <Trans>Tasks</Trans>
          </ToggleGroupItem>
          <ToggleGroupItem value="chat">
            <Trans>Chat</Trans>
          </ToggleGroupItem>
          <ToggleGroupItem value="review">
            <Trans>Review</Trans>
          </ToggleGroupItem>
        </ToggleGroup>
      </nav>

      <div className="flex min-h-0 min-w-0 flex-1">
        <aside
          aria-label={t`Projects and tasks`}
          data-pane="tasks"
          data-pane-active={activePane === "tasks" ? "true" : "false"}
          className={`${activePane === "tasks" ? "flex w-full" : "hidden"} shrink-0 flex-col border-e border-sidebar-border bg-sidebar lg:flex lg:w-72`}
        >
          {!rail ? <WindowChrome /> : null}
          <div className="space-y-3 border-b border-sidebar-border p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1">
                {!rail ? (
                  <Link
                    to="/app"
                    aria-label={t`Back to chats`}
                    className={buttonVariants({
                      variant: "ghost",
                      size: "icon",
                      className: "hidden text-muted-foreground lg:inline-flex",
                    })}
                  >
                    <ChevronLeft className="size-4" aria-hidden="true" />
                  </Link>
                ) : null}
                <SectionHeading variant="title">
                  <Trans>Projects</Trans>
                </SectionHeading>
              </div>
              <Button size="sm" variant="secondary" onClick={() => setOpenProjectOpen(true)}>
                <Plus className="size-3.5" data-icon="inline-start" />
                <Trans>Open</Trans>
              </Button>
            </div>

            {projects.length > 0 ? (
              <Field>
                <FieldLabel htmlFor="active-project-select">
                  <Trans>Project</Trans>
                </FieldLabel>
                <OptionSelect
                  id="active-project-select"
                  aria-label={t`Active project`}
                  value={activeProject?.id ?? null}
                  options={projectOptions}
                  onValueChange={(nextProjectId) => {
                    setPinnedProjectId(nextProjectId);
                    setActivePane("tasks");
                    void navigate(`/app/projects/${nextProjectId}`);
                  }}
                />
              </Field>
            ) : null}

            {activeProject ? (
              <ProjectPreferencesPanel
                key={activeProject.id}
                project={activeProject}
                onUpdated={refreshWorkspace}
              />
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
                <Trans>Open a project to create tasks.</Trans>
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
                        aria-current={selected ? "page" : undefined}
                        onClick={() => {
                          setPinnedProjectId(activeProject.id);
                          setPinnedTaskIdsByProject((current) => ({
                            ...current,
                            [activeProject.id]: task.id,
                          }));
                          setActivePane("chat");
                          void navigate(`/app/projects/${activeProject.id}/tasks/${task.id}`);
                        }}
                        className={`flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-start transition-colors ${
                          selected ? "bg-accent text-foreground" : "hover:bg-accent/60"
                        }`}
                      >
                        <BotAvatar
                          color={task.bot.color}
                          avatarSet={task.bot.avatarSet}
                          size={24}
                        />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-body-sm font-medium text-foreground">
                            {task.title}
                          </p>
                          <div className="mt-1 flex flex-wrap items-center gap-1">
                            <Badge variant="secondary">{labels.taskStatusLabel(task.status)}</Badge>
                            {task.hasPendingApproval ? (
                              <Badge variant="outline">
                                <Trans>Needs input</Trans>
                              </Badge>
                            ) : null}
                            {task.changedFileCount > 0 ? (
                              <span className="text-caption text-muted-foreground">
                                {labels.changedFileCountLabel(task.changedFileCount)}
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

        <main
          className={`${activePane === "tasks" ? "hidden" : "flex"} min-h-0 min-w-0 flex-1 lg:flex`}
        >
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
          ) : projectsQuery.isPending ||
            (projectId && !activeProject && projectsQuery.isFetching) ||
            (activeProject && tasksQuery.isPending) ||
            (taskId && !activeTaskSummary && tasksQuery.isFetching) ? (
            <div className="m-auto">
              <Spinner />
            </div>
          ) : tasksQuery.error ? (
            <div className="p-6">
              <Notice tone="error">{errorText(tasksQuery.error, t`Could not load tasks`)}</Notice>
            </div>
          ) : projectUnavailable ? (
            <div className="p-6">
              <Notice tone="warning">
                <Trans>Project unavailable</Trans>
              </Notice>
            </div>
          ) : taskUnavailable ? (
            <div className="p-6">
              <Notice tone="warning">
                <Trans>Task unavailable</Trans>
              </Notice>
            </div>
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
          ) : taskDetailQuery.isPending || (!activeTaskDetail && !taskDetailQuery.error) ? (
            <div className="flex flex-1 items-center justify-center">
              <Spinner />
            </div>
          ) : taskDetailQuery.error || !activeTaskDetail ? (
            <div className="p-6">
              <Notice tone="error">
                {errorText(taskDetailQuery.error, t`Could not load task workspace`)}
              </Notice>
            </div>
          ) : (
            <>
              <TaskThreadPane
                key={`${activeTaskDetail.id}:${activeTaskDetail.threadId}`}
                task={activeTaskDetail}
                modelLabel={activeTaskModelLabel}
                refreshToken={threadRefreshToken}
                activeOnNarrow={activePane === "chat"}
                className={activePane === "chat" ? "flex" : "hidden lg:flex"}
                onTaskUpdated={refreshWorkspace}
              />
              <TaskWorkspaceInspector
                key={activeTaskDetail.id}
                task={activeTaskDetail}
                activeOnNarrow={activePane === "review"}
                className={
                  activePane === "review"
                    ? "flex w-full lg:w-[400px] xl:w-[460px]"
                    : "hidden lg:flex lg:w-[400px] xl:w-[460px]"
                }
                onTaskUpdated={refreshWorkspace}
                onThreadUpdated={notifyThreadUpdated}
                onShowChat={() => setActivePane("chat")}
              />
            </>
          )}
        </main>
      </div>

      <OpenProjectDialog
        open={openProjectOpen}
        onOpenChange={setOpenProjectOpen}
        repositories={capabilities?.authorizedRepositories ?? []}
        onCreated={(project) => {
          const projectsListKey = queries.devWorkspace.projects.list.queryKey({ input: {} });
          queryClient.setQueryData<DevProject[]>(projectsListKey, (current) =>
            current
              ? current.some((item) => item.id === project.id)
                ? current
                : [project, ...current]
              : [project],
          );
          setPinnedProjectId(project.id);
          setActivePane("tasks");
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
          credentials={modelCredentials}
          catalog={modelCatalog}
          spacePolicyModel={spacePolicyModel}
          onCreated={(createdTask) => {
            const taskListKey = queries.devWorkspace.tasks.list.queryKey({
              input: { projectId: createdTask.projectId },
            });
            const taskSummary = taskDetailToSummary(createdTask);
            queryClient.setQueryData<DevTaskSummary[]>(taskListKey, (current) =>
              current
                ? current.some((item) => item.id === taskSummary.id)
                  ? current
                  : [taskSummary, ...current]
                : [taskSummary],
            );
            const taskDetailKey = queries.devWorkspace.tasks.get.queryKey({
              input: { taskId: createdTask.id },
            });
            queryClient.setQueryData<DevTaskDetail>(taskDetailKey, createdTask);
            setPinnedProjectId(createdTask.projectId);
            setPinnedTaskIdsByProject((current) => ({
              ...current,
              [createdTask.projectId]: createdTask.id,
            }));
            setActivePane("chat");
            refreshWorkspace();
            void navigate(`/app/projects/${createdTask.projectId}/tasks/${createdTask.id}`);
          }}
        />
      ) : null}
    </div>
  );
}

function ProjectPreferencesPanel({
  project,
  onUpdated,
}: {
  project: DevProject;
  onUpdated: () => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [showPreferences, setShowPreferences] = useState(false);
  const [preferenceName, setPreferenceName] = useState("");
  const [preferenceRule, setPreferenceRule] = useState("");

  const promotePreference = useSave({
    save: async (input: { projectId: string; label: string; value: string }, client) => {
      await client.devWorkspace.projects.promotePreference(input);
      setPreferenceName("");
      setPreferenceRule("");
      onUpdated();
    },
    stale: [queries.devWorkspace.projects.list.key(), queries.devWorkspace.tasks.get.key()],
    onSaved: () => toast.success(t`Preference saved to project`),
    failed: t`Could not save project preference`,
  });

  const removePreference = useSave({
    save: async (input: { projectId: string; preferenceId: string }, client) => {
      await client.devWorkspace.projects.removePreference(input);
      onUpdated();
    },
    stale: [queries.devWorkspace.projects.list.key(), queries.devWorkspace.tasks.get.key()],
    onSaved: () => toast.success(t`Preference removed`),
    failed: t`Could not remove preference`,
  });

  return (
    <>
      <div className="flex items-center justify-between gap-2 text-caption text-muted-foreground">
        <span className="truncate font-mono">{project.defaultBaseRef}</span>
        <Button size="xs" variant="ghost" onClick={() => setShowPreferences((prev) => !prev)}>
          <Sparkles className="size-3" data-icon="inline-start" />
          {project.preferences.length > 0 ? (
            <Trans>Preferences ({project.preferences.length})</Trans>
          ) : (
            <Trans>Preferences</Trans>
          )}
        </Button>
      </div>

      {showPreferences ? (
        <div className="space-y-2 rounded-xl border border-border bg-card p-2.5">
          {project.preferences.map((preference) => (
            <div
              key={preference.id}
              className="flex items-start justify-between gap-2 text-caption"
            >
              <div className="min-w-0">
                <p className="font-medium text-foreground">{preference.label}</p>
                <p className="text-muted-foreground">{preference.value}</p>
              </div>
              <Button
                size="icon"
                variant="ghost"
                aria-label={t`Remove preference`}
                onClick={() =>
                  removePreference.run({ projectId: project.id, preferenceId: preference.id })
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
              if (!preferenceName.trim() || !preferenceRule.trim()) return;
              promotePreference.run({
                projectId: project.id,
                label: preferenceName.trim(),
                value: preferenceRule.trim(),
              });
            }}
          >
            <Input
              size="sm"
              aria-label={t`Preference name`}
              value={preferenceName}
              onChange={(event) => setPreferenceName(event.target.value)}
              placeholder={t`Preference name`}
            />
            <Input
              size="sm"
              aria-label={t`Rule shared across tasks`}
              value={preferenceRule}
              onChange={(event) => setPreferenceRule(event.target.value)}
              placeholder={t`Rule shared across tasks`}
            />
            <FormActions>
              <Button
                type="submit"
                size="sm"
                variant="secondary"
                disabled={
                  promotePreference.pending || !preferenceName.trim() || !preferenceRule.trim()
                }
              >
                <Trans>Save preference</Trans>
              </Button>
            </FormActions>
          </form>
        </div>
      ) : null}
    </>
  );
}
