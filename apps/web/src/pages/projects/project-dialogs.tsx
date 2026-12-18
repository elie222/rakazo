import { Trans, useLingui } from "@lingui/react/macro";
import type {
  AuthorizedRepository,
  Bot,
  DevProject,
  DevTaskDetail,
  ModelCatalogEntry,
  ModelCredential,
} from "@rakazo/contracts";
import { credentialForModel, modelDefaultThinkingLevel, modelThinkingLevels } from "@rakazo/core";
import { thinkingLevelLabel } from "@rakazo/i18n/thinking-level";
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  Input,
  OptionSelect,
  Textarea,
  toast,
} from "@rakazo/ui-web";
import { useEffect, useMemo, useRef, useState } from "react";
import { Notice } from "../../components/Notice";
import { connectedModelOptions, parseModelOptionKey } from "../../lib/models/model-catalog";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { useRetryKeyPool } from "./inspector-helpers";
import { formatTaskModelLabel, useProjectLabels } from "./project-labels";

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
  const wasOpenRef = useRef(false);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!open) return;

    const currentMatch = repositories.find((repo) => repo.repositoryKey === repositoryKey) ?? null;
    if (justOpened || !currentMatch) {
      const nextRepo = currentMatch ?? repositories[0] ?? null;
      setRepositoryKey(nextRepo?.repositoryKey ?? null);
      if (nextRepo) {
        setName(nextRepo.displayName);
        setBaseRef(nextRepo.defaultBaseRef);
      } else {
        setName("");
        setBaseRef("HEAD");
      }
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
    label: `${repo.displayName} (${repo.defaultBaseRef})`,
  }));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>
            <Trans>Open project</Trans>
          </DialogTitle>
        </DialogHeader>
        {repositories.length === 0 ? (
          <Notice tone="warning">
            <Trans>No authorized repositories are configured on this server.</Trans>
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
                  <Trans>Repository</Trans>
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
                  <Trans>Default base branch</Trans>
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
                    Detected checks:{" "}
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
  credentials,
  catalog,
  spacePolicyModel,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project: DevProject;
  bots: readonly Bot[];
  credentials: readonly ModelCredential[];
  catalog: readonly ModelCatalogEntry[];
  spacePolicyModel: { provider: string; modelId: string } | null;
  onCreated: (task: DevTaskDetail) => void;
}) {
  const { t } = useLingui();
  const labels = useProjectLabels();
  const queries = useSpaceQueries();
  const creationKeys = useRetryKeyPool();
  const activeBots = useMemo(() => bots.filter((bot) => !bot.archivedAt), [bots]);
  const [selectedBotId, setBotId] = useState<string | null>(null);
  const selectedBot = activeBots.find((bot) => bot.id === selectedBotId) ?? activeBots[0] ?? null;
  const botId = selectedBot?.id ?? null;
  const [title, setTitle] = useState("");
  const [initialPrompt, setInitialPrompt] = useState("");
  const [modelKey, setModelKey] = useState("");
  const [thinkingLevel, setThinkingLevel] = useState("");
  const wasOpenRef = useRef(false);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!justOpened) return;
    setTitle("");
    setInitialPrompt("");
    setModelKey("");
    setThinkingLevel("");
  }, [open]);

  const modelOptions = useMemo(
    () => connectedModelOptions([...credentials], [...catalog]),
    [credentials, catalog],
  );
  const selectedModel = modelKey ? parseModelOptionKey(modelKey) : null;
  const selectedCatalogEntry = selectedModel
    ? catalog.find(
        (entry) => entry.provider === selectedModel.provider && entry.id === selectedModel.modelId,
      )
    : undefined;
  const selectedCredential = credentialForModel(
    credentials,
    selectedModel?.provider,
    selectedModel?.modelId,
  );
  const thinkingOptions = selectedModel
    ? modelThinkingLevels(selectedCredential, selectedCatalogEntry, selectedModel.modelId).filter(
        (level) => level !== "off",
      )
    : [];
  const defaultThinkingLevel = selectedModel
    ? modelDefaultThinkingLevel(selectedCredential, selectedModel.modelId, thinkingOptions)
    : "medium";

  const botDefaultModelLabel = selectedBot?.modelId
    ? formatTaskModelLabel(
        { provider: selectedBot.modelProvider, modelId: selectedBot.modelId },
        catalog,
        credentials,
        labels.defaultModelLabel,
      )
    : null;
  const lockedModelLabel = spacePolicyModel
    ? formatTaskModelLabel(spacePolicyModel, catalog, credentials, labels.defaultModelLabel)
    : null;

  const save = useSave({
    save: async (
      input: {
        botId: string;
        title: string;
        initialPrompt?: string;
        modelProvider?: string;
        modelId?: string;
        thinkingLevel?: string;
      },
      client,
    ) => {
      const slot = JSON.stringify([project.id, input]);
      const created = await client.devWorkspace.tasks.create({
        clientNonce: creationKeys.obtain(slot, "task"),
        projectId: project.id,
        botId: input.botId,
        title: input.title,
        ...(input.initialPrompt ? { initialPrompt: input.initialPrompt } : {}),
        ...(input.modelProvider && input.modelId
          ? { modelProvider: input.modelProvider, modelId: input.modelId }
          : {}),
        ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
      });
      creationKeys.clear();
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

  const pickerModelOptions = [
    {
      value: "",
      label: botDefaultModelLabel ? t`Bot default (${botDefaultModelLabel})` : t`Bot default`,
    },
    ...modelOptions.map((option) => ({ value: option.key, label: option.label })),
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>
            <Trans>New task in {project.name}</Trans>
          </DialogTitle>
        </DialogHeader>
        {activeBots.length === 0 ? (
          <Notice tone="warning">
            <Trans>Create a bot in Chats first to assign it to a task.</Trans>
          </Notice>
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!botId || !title.trim()) return;
              const override = !spacePolicyModel && modelKey ? parseModelOptionKey(modelKey) : null;
              save.run({
                botId,
                title: title.trim(),
                initialPrompt: initialPrompt.trim() || undefined,
                ...(override
                  ? {
                      modelProvider: override.provider,
                      modelId: override.modelId,
                      ...(thinkingLevel ? { thinkingLevel } : {}),
                    }
                  : {}),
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
                <FieldLabel htmlFor="dev-task-model">
                  <Trans>Model</Trans>
                </FieldLabel>
                {spacePolicyModel ? (
                  <>
                    <OptionSelect
                      id="dev-task-model"
                      value="space-policy"
                      disabled
                      options={[
                        {
                          value: "space-policy",
                          label: lockedModelLabel ?? labels.defaultModelLabel,
                        },
                      ]}
                      onValueChange={() => undefined}
                    />
                    <FieldDescription>
                      <Trans>Locked by Space policy</Trans>
                    </FieldDescription>
                  </>
                ) : (
                  <OptionSelect
                    id="dev-task-model"
                    value={modelKey}
                    options={pickerModelOptions}
                    onValueChange={(nextKey) => {
                      setModelKey(nextKey);
                      setThinkingLevel("");
                    }}
                  />
                )}
              </Field>
              {!spacePolicyModel && selectedModel && thinkingOptions.length > 0 ? (
                <Field>
                  <FieldLabel htmlFor="dev-task-thinking">
                    <Trans>Thinking</Trans>
                  </FieldLabel>
                  <OptionSelect
                    id="dev-task-thinking"
                    value={thinkingLevel}
                    onValueChange={(nextLevel) => setThinkingLevel(nextLevel)}
                    options={[
                      {
                        value: "",
                        label: t`Default (${thinkingLevelLabel(defaultThinkingLevel)})`,
                      },
                      ...thinkingOptions.map((level) => ({
                        value: level,
                        label: thinkingLevelLabel(level),
                      })),
                    ]}
                  />
                </Field>
              ) : null}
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
