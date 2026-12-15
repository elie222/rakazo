import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { CapabilityInstall, PluginMarketplaceEntry } from "@rakazo/contracts";
import {
  BUILD_A_PLUGIN_DOCS_URL,
  browseSkillPacks,
  filterSkillDirectoryResults,
  installedPluginSelection,
  pluginSkillCount,
  SKILL_DIRECTORY_DEBOUNCE_MS,
  skillDirectoryQuery,
  skillPacks,
} from "@rakazo/core";
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Field,
  FieldDescription,
  FieldLabel,
  Input,
  SectionHeading,
  Spinner,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, LayoutTemplate, Plus, Sparkles } from "lucide-react";
import { useState } from "react";
import { useSpaceQueries } from "../../lib/query/query";
import { AgentSkills } from "../../pages/space/KnowledgeSection";
import { OverlayDialog } from "../OverlayDialog";
import type { PluginSelection } from "./plugin-marketplace";
import { PluginDetail, PluginRow, pluginSelection } from "./plugin-marketplace";
import { SkillImport } from "./SkillImport";

const NO_ENTRIES: PluginMarketplaceEntry[] = [];
const NO_SERVERS: never[] = [];
const NOT_ASSIGNED = new Set<string>();

/** Your skills in this space, the skills plugins added, and skill packs to browse. */
export function SkillsDialog({
  onClose,
  onOpenTemplates,
  onCreateWithChat,
}: {
  onClose: () => void;
  onOpenTemplates?: () => void;
  onCreateWithChat?: () => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [directoryTerm, setDirectoryTerm] = useState("");
  const [selection, setSelection] = useState<PluginSelection | null>(null);
  const [importing, setImporting] = useState<"plugin" | "skills" | null>(null);
  const [gitSource, setGitSource] = useState("");
  const [createRequest, setCreateRequest] = useState(0);
  const catalog = useQuery({
    ...queries.marketplace.catalog.queryOptions({ input: { query: "" } }),
    staleTime: (q) => (q.state.data?.unavailableRegistries.length ? 0 : 60_000),
    refetchOnMount: true,
  });
  const directorySearch = skillDirectoryQuery(query, directoryTerm);
  useTimeout(
    () => setDirectoryTerm(directorySearch.term),
    directorySearch.eligible && !directorySearch.requested ? SKILL_DIRECTORY_DEBOUNCE_MS : null,
    directorySearch.term,
  );
  const directory = useQuery({
    ...queries.marketplace.skillDirectorySearch.queryOptions({
      input: { query: directorySearch.term },
    }),
    enabled: directorySearch.requested,
    staleTime: 60_000,
    retry: false,
  });
  const installs = useQuery(queries.capabilities.list.queryOptions());
  const packs = skillPacks(catalog.data?.entries ?? NO_ENTRIES, query);
  const localSources = new Set(packs.map((entry) => entry.installedSource.toLowerCase()));
  const directoryResults = directorySearch.requested
    ? filterSkillDirectoryResults(directory.data?.results ?? [], localSources)
    : [];
  const waitingForDirectory =
    directorySearch.eligible &&
    (!directorySearch.requested || directory.isPending || directory.isFetching);
  const pluginInstalls = (installs.data ?? []).filter((row) => row.kind === "plugin");
  const skillSets = pluginInstalls.filter((row) => pluginSkillCount(row) !== 0);
  const installedSkillSources = new Set(skillSets.map((row) => row.source.toLowerCase()));
  const browsePacks = browseSkillPacks(packs, installedSkillSources, query);
  const catalogEntries = catalog.data?.entries ?? NO_ENTRIES;
  function installedSelection(install: CapabilityInstall): PluginSelection {
    return installedPluginSelection(install, catalogEntries);
  }

  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queries.capabilities.key() }),
      queryClient.invalidateQueries({ queryKey: queries.agentSkills.key() }),
    ]);
  }

  function back(onBack: () => void) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="-ms-2 text-muted-foreground"
        aria-label={t`Back`}
        onClick={onBack}
      >
        <ArrowLeft className="rtl:rotate-180" />
      </Button>
    );
  }

  function content() {
    if (selection)
      return (
        <PluginDetail
          key={selection.installId ?? selection.installedSource}
          selection={selection}
          installs={pluginInstalls}
          servers={NO_SERVERS}
          assigned={NOT_ASSIGNED}
          skillsOnly
          onBack={() => setSelection(null)}
          onChanged={refresh}
        />
      );
    if (importing === "skills")
      return (
        <div className="max-w-xl space-y-6">
          <div className="flex items-center gap-2">
            {back(() => setImporting(null))}
            <SectionHeading as="h2" variant="heading">
              <Trans>Import skills</Trans>
            </SectionHeading>
          </div>
          <SkillImport
            action={t`Add skill`}
            save={(rpc, content) => rpc.agentSkills.create({ content })}
          />
        </div>
      );
    if (importing)
      return (
        <div data-testid="skills-git-import" className="max-w-xl space-y-6">
          <div className="flex items-center gap-2">
            {back(() => setImporting(null))}
            <SectionHeading as="h2" variant="heading">
              <Trans>GitHub plugin</Trans>
            </SectionHeading>
          </div>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              const source = gitSource.trim().replace(/\/$/, "");
              if (!source) return;
              setSelection({
                source,
                installedSource: source,
                name: source.split("/").pop() ?? source,
              });
            }}
          >
            <Field>
              <FieldLabel htmlFor="skills-git-url">
                <Trans>Plugin GitHub URL</Trans>
              </FieldLabel>
              <Input
                id="skills-git-url"
                aria-describedby="skills-git-url-description"
                value={gitSource}
                onChange={(event) => setGitSource(event.target.value)}
                placeholder="https://github.com/owner/plugin"
                maxLength={2048}
                autoFocus
              />
              <FieldDescription id="skills-git-url-description">
                <Trans>
                  Public GitHub repository or subfolder with a plugin.json (Agent Plugins, Claude,
                  or Cursor) or SKILL.md files.{" "}
                  <a
                    href={BUILD_A_PLUGIN_DOCS_URL}
                    target="_blank"
                    rel="noreferrer"
                    className="underline"
                  >
                    Plugin format
                  </a>
                </Trans>
              </FieldDescription>
            </Field>
            <Button type="submit" disabled={!gitSource.trim()}>
              <Trans>Preview</Trans>
            </Button>
          </form>
        </div>
      );
    return (
      <div className="space-y-8">
        <section data-testid="your-skills">
          <SectionHeading variant="label" className="mb-2">
            <Trans>Your skills</Trans>
          </SectionHeading>
          {skillSets.length ? (
            <div data-testid="plugin-skill-sets">
              {skillSets.map((install) => {
                const set = installedSelection(install);
                const count = pluginSkillCount(install);
                const description = set.description?.trim();
                return (
                  <Button
                    key={install.id}
                    variant="ghost"
                    type="button"
                    data-testid="plugin-skill-set"
                    onClick={() => setSelection(set)}
                    className="-mx-2.5 block h-auto w-[calc(100%+1.25rem)] justify-start whitespace-normal px-2.5 py-2.5 text-start"
                  >
                    <span className="flex w-full items-center justify-between gap-3">
                      <span
                        className="min-w-0 truncate text-body font-normal text-foreground"
                        dir="auto"
                      >
                        {set.name}
                      </span>
                      <span className="flex shrink-0 items-center gap-2">
                        {install.organization ? (
                          <span className="text-body-sm text-muted-foreground">
                            <Trans>Organization</Trans>
                          </span>
                        ) : description && count && count > 1 ? (
                          <Badge
                            variant="secondary"
                            className="rounded-full px-1.5 py-0 text-caption font-normal text-muted-foreground"
                          >
                            <Plural value={count} one="# skill" other="# skills" />
                          </Badge>
                        ) : null}
                      </span>
                    </span>
                    {description ? (
                      <span
                        className="mt-0.5 block truncate text-body-sm text-muted-foreground"
                        dir="auto"
                      >
                        {description}
                      </span>
                    ) : count !== null ? (
                      <span className="mt-0.5 block truncate text-body-sm text-muted-foreground">
                        <Plural value={count} one="# skill" other="# skills" />
                      </span>
                    ) : null}
                  </Button>
                );
              })}
            </div>
          ) : null}
          <AgentSkills
            onCreateWithChat={onCreateWithChat}
            hideCreateButton
            hasExternalSkills={skillSets.length > 0}
            createRequest={createRequest}
          />
          {installs.isLoadingError ? (
            <div
              role="alert"
              className="mt-2 flex flex-wrap items-center gap-3 text-body text-muted-foreground"
            >
              <Trans>Could not load installed skill packs.</Trans>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void installs.refetch({ cancelRefetch: false })}
              >
                <Trans>Retry</Trans>
              </Button>
            </div>
          ) : null}
        </section>
        <section data-testid="skill-packs-section">
          <SectionHeading variant="label" className="mb-2">
            <Trans>Browse</Trans>
          </SectionHeading>
          <Input
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setDirectoryTerm("");
            }}
            aria-label={t`Search skills`}
            placeholder={t`Search skills`}
            maxLength={200}
            size="xl"
            className="mb-4"
          />
          {catalog.isPending ? (
            <div className="grid place-items-center py-10">
              <Spinner className="size-5 text-muted-foreground" aria-label={t`Loading…`} />
            </div>
          ) : null}
          {catalog.error || catalog.data?.unavailableRegistries.length ? (
            <div
              role="alert"
              className="mb-4 flex items-center gap-3 text-body text-muted-foreground"
            >
              <Trans>Some plugins could not be loaded.</Trans>
              <Button variant="outline" size="sm" onClick={() => void catalog.refetch()}>
                <Trans>Retry</Trans>
              </Button>
            </div>
          ) : null}
          {browsePacks.length ? (
            <div data-testid="skill-packs" className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {browsePacks.map((entry) => {
                const pack = pluginSelection(entry);
                return (
                  <PluginRow
                    key={entry.id}
                    name={entry.displayName}
                    description={entry.description}
                    logo={entry.logo}
                    site={pack.site}
                    category={entry.category}
                    fallbackIcon="skill"
                    installed={installedSkillSources.has(entry.installedSource.toLowerCase())}
                    onOpen={() => setSelection(pack)}
                  />
                );
              })}
            </div>
          ) : (
            <div data-testid="skill-packs" />
          )}
          {!catalog.isPending &&
          !catalog.error &&
          !catalog.data?.unavailableRegistries.length &&
          directorySearch.term !== "" &&
          packs.length === 0 &&
          directoryResults.length === 0 &&
          !waitingForDirectory &&
          !(directorySearch.requested && directory.isError) ? (
            <p role="status" className="text-muted-foreground/80">
              <Trans>No skills match your search.</Trans>
            </p>
          ) : null}
          {directorySearch.requested && directory.isError && !waitingForDirectory ? (
            <div
              role="alert"
              className="mt-4 flex items-center justify-center gap-3 text-body text-muted-foreground"
            >
              <Trans>Could not search skills.sh.</Trans>
              <Button variant="outline" size="sm" onClick={() => void directory.refetch()}>
                <Trans>Retry</Trans>
              </Button>
            </div>
          ) : null}
          {directoryResults.length ? (
            <div data-testid="skill-directory-results" className="mt-6">
              <SectionHeading as="h4" className="mb-1">
                skills.sh
              </SectionHeading>
              <p className="mb-2 text-body-sm text-muted-foreground">
                <Trans>Not reviewed by Rakazo. Review the source before adding.</Trans>
              </p>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {directoryResults.map((entry) => {
                  const existing = skillSets.find(
                    (row) => row.source.toLowerCase() === entry.source.toLowerCase(),
                  );
                  return (
                    <PluginRow
                      key={entry.id}
                      name={entry.name}
                      description={entry.repository}
                      fallbackIcon="skill"
                      installed={Boolean(existing)}
                      onOpen={() =>
                        setSelection(
                          existing
                            ? installedSelection(existing)
                            : {
                                source: entry.source,
                                installedSource: entry.source,
                                name: entry.name,
                              },
                        )
                      }
                    />
                  );
                })}
              </div>
            </div>
          ) : null}
          {waitingForDirectory ? (
            <div className="mt-4 flex justify-center">
              <Spinner className="size-4 text-muted-foreground" aria-label={t`Searching…`} />
            </div>
          ) : null}
        </section>
      </div>
    );
  }

  return (
    <OverlayDialog
      onClose={onClose}
      size="xl"
      headerBorder
      title={<Trans>Skills</Trans>}
      closeLabel={t`Close skills`}
      bodyClassName="pt-5 pb-8"
      headerActions={
        !selection && !importing ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button variant="secondary" size="sm" data-testid="skills-add-menu">
                  <Plus />
                  <Trans>Add</Trans>
                </Button>
              }
            />
            <DropdownMenuContent align="end" className="w-48">
              {onCreateWithChat ? (
                <DropdownMenuItem onClick={onCreateWithChat}>
                  <Sparkles />
                  <Trans>Create in chat</Trans>
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem onClick={() => setCreateRequest((count) => count + 1)}>
                {onCreateWithChat ? <Trans>Write manually</Trans> : <Trans>New skill</Trans>}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setImporting("skills")}>
                <Trans>Import skills</Trans>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setImporting("plugin")}>
                <Trans>GitHub plugin</Trans>
              </DropdownMenuItem>
              {onOpenTemplates ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem data-testid="open-bot-templates" onClick={onOpenTemplates}>
                    <LayoutTemplate />
                    <Trans>Bot templates</Trans>
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null
      }
    >
      {content()}
    </OverlayDialog>
  );
}
