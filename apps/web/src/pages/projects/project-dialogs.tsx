import { Trans, useLingui } from "@lingui/react/macro";
import type { AuthorizedRepository, Bot, DevProject, DevTaskDetail } from "@rakazo/contracts";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldGroup,
  FieldLabel,
  Input,
  OptionSelect,
  Textarea,
  toast,
} from "@rakazo/ui-web";
import { useEffect, useState } from "react";
import { Notice } from "../../components/Notice";
import { useSave, useSpaceQueries } from "../../lib/query/query";

export function OpenProjectDialog({
  open,
  onOpenChange,
  repositories,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  repositories: readonly AuthorizedRepository[];
  onCreated: (project: DevProject) => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const firstRepo = repositories[0] ?? null;
  const [repositoryKey, setRepositoryKey] = useState<string | null>(
    firstRepo?.repositoryKey ?? null,
  );
  const [name, setName] = useState(firstRepo?.displayName ?? "");
  const [baseRef, setBaseRef] = useState(firstRepo?.defaultBaseRef ?? "HEAD");

  useEffect(() => {
    if (!open) return;
    const selected =
      repositories.find((repo) => repo.repositoryKey === repositoryKey) ?? repositories[0] ?? null;
    if (selected) {
      setRepositoryKey(selected.repositoryKey);
      setName((current) => current || selected.displayName);
      setBaseRef(selected.defaultBaseRef);
    }
  }, [open, repositories, repositoryKey]);

  const selectedRepo = repositories.find((repo) => repo.repositoryKey === repositoryKey) ?? null;

  const save = useSave({
    save: async (
      input: { name: string; repositoryKey: string; defaultBaseRef: string },
      client,
    ) => {
      const created = await client.devWorkspace.projects.create({
        name: input.name,
        repositoryKey: input.repositoryKey,
        defaultBaseRef: input.defaultBaseRef,
      });
      onCreated(created);
      onOpenChange(false);
    },
    stale: [queries.devWorkspace.projects.list.key()],
    onSaved: () => toast.success(t`Project opened`),
    failed: t`Could not open project`,
  });

  const repoOptions = repositories.map((repo) => ({
    value: repo.repositoryKey,
    label: `${repo.displayName} (${repo.defaultBaseRef} @ ${repo.defaultBaseCommit.slice(0, 7)})`,
  }));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>
            <Trans>Open project</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>
              Select an authorized repository to pin its base commit for isolated tasks.
            </Trans>
          </DialogDescription>
        </DialogHeader>
        {repositories.length === 0 ? (
          <Notice tone="warning">
            <Trans>
              No authorized repositories are configured on this server. Set RAKAZO_WORKSPACE_ROOTS
              in server configuration to authorize local Git repositories.
            </Trans>
          </Notice>
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!repositoryKey || !name.trim()) return;
              save.run({
                name: name.trim(),
                repositoryKey,
                defaultBaseRef: baseRef.trim() || "HEAD",
              });
            }}
          >
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="dev-project-repo">
                  <Trans>Authorized repository</Trans>
                </FieldLabel>
                <OptionSelect
                  id="dev-project-repo"
                  value={repositoryKey}
                  options={repoOptions}
                  placeholder={t`Choose a repository`}
                  onValueChange={(nextKey) => {
                    setRepositoryKey(nextKey);
                    const matched = repositories.find((repo) => repo.repositoryKey === nextKey);
                    if (matched) {
                      setName(matched.displayName);
                      setBaseRef(matched.defaultBaseRef);
                    }
                  }}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="dev-project-name">
                  <Trans>Project name</Trans>
                </FieldLabel>
                <Input
                  id="dev-project-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={t`Project name`}
                  required
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="dev-project-base">
                  <Trans>Default base ref</Trans>
                </FieldLabel>
                <Input
                  id="dev-project-base"
                  value={baseRef}
                  onChange={(event) => setBaseRef(event.target.value)}
                  placeholder="main"
                  required
                />
              </Field>
              {selectedRepo && selectedRepo.detectedChecks.length > 0 ? (
                <p className="text-caption text-muted-foreground">
                  <Trans>
                    Detected named checks:{" "}
                    {selectedRepo.detectedChecks.map((check) => check.name).join(", ")}
                  </Trans>
                </p>
              ) : null}
            </FieldGroup>
            <DialogFooter className="mt-6">
              <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
                <Trans>Cancel</Trans>
              </Button>
              <Button type="submit" disabled={save.pending || !repositoryKey || !name.trim()}>
                <Trans>Open project</Trans>
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function CreateTaskDialog({
  open,
  onOpenChange,
  project,
  bots,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project: DevProject;
  bots: readonly Bot[];
  onCreated: (task: DevTaskDetail) => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const activeBots = bots.filter((bot) => !bot.archivedAt);
  const [botId, setBotId] = useState<string | null>(activeBots[0]?.id ?? null);
  const [title, setTitle] = useState("");
  const [initialPrompt, setInitialPrompt] = useState("");

  useEffect(() => {
    if (!open) return;
    setTitle("");
    setInitialPrompt("");
    setBotId((current) =>
      current && activeBots.some((bot) => bot.id === current)
        ? current
        : (activeBots[0]?.id ?? null),
    );
  }, [open, activeBots]);

  const save = useSave({
    save: async (input: { botId: string; title: string; initialPrompt?: string }, client) => {
      const created = await client.devWorkspace.tasks.create({
        projectId: project.id,
        botId: input.botId,
        title: input.title,
        ...(input.initialPrompt ? { initialPrompt: input.initialPrompt } : {}),
      });
      onCreated(created);
      onOpenChange(false);
    },
    stale: [queries.devWorkspace.tasks.list.key()],
    onSaved: () => toast.success(t`Task created`),
    failed: t`Could not create task`,
  });

  const botOptions = activeBots.map((bot) => ({
    value: bot.id,
    label: bot.name,
  }));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>
            <Trans>New task in {project.name}</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>
              Assign an existing bot. The task gets its own thread, plan, checkout, and verification
              history without changing the bot's defaults.
            </Trans>
          </DialogDescription>
        </DialogHeader>
        {activeBots.length === 0 ? (
          <Notice tone="warning">
            <Trans>Create a bot in Chats first so you can assign it to this project.</Trans>
          </Notice>
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!botId || !title.trim()) return;
              save.run({
                botId,
                title: title.trim(),
                initialPrompt: initialPrompt.trim() || undefined,
              });
            }}
          >
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="dev-task-bot">
                  <Trans>Bot</Trans>
                </FieldLabel>
                <OptionSelect
                  id="dev-task-bot"
                  value={botId}
                  options={botOptions}
                  placeholder={t`Choose a bot`}
                  onValueChange={(nextBotId) => setBotId(nextBotId)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="dev-task-title">
                  <Trans>Task title</Trans>
                </FieldLabel>
                <Input
                  id="dev-task-title"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder={t`Add petabyte unit support`}
                  required
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="dev-task-prompt">
                  <Trans>Initial instruction (optional)</Trans>
                </FieldLabel>
                <Textarea
                  id="dev-task-prompt"
                  rows={4}
                  value={initialPrompt}
                  onChange={(event) => setInitialPrompt(event.target.value)}
                  placeholder={t`Inspect the repository and propose a plan before editing files.`}
                />
              </Field>
            </FieldGroup>
            <DialogFooter className="mt-6">
              <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
                <Trans>Cancel</Trans>
              </Button>
              <Button type="submit" disabled={save.pending || !botId || !title.trim()}>
                <Trans>Create task</Trans>
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
