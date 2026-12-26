import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { AgentSkillEdit } from "@rakazo/contracts";
import { skillEditorName } from "@rakazo/i18n/skill-editor";
import {
  Button,
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
  SectionHeading,
  Skeleton,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { Notice } from "../../components/Notice";
import { formatRelativeTime } from "../../lib/locale/relative-time";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorCode, errorText } from "../../lib/query/user-error";

const LINE_VARIANTS = {
  same: "default",
  added: "added",
  removed: "removed",
  gap: "highlighted",
} as const;

/** Each edit to a skill, with roll back or redo on the bot's latest one. */
export function SkillHistory({ skillId, onBack }: { skillId: string; onBack: () => void }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const history = useQuery({
    ...queries.agentSkills.history.queryOptions({ input: { skillId } }),
    refetchOnMount: "always",
  });
  const skill = useQuery({
    ...queries.agentSkills.get.queryOptions({ input: { skillId } }),
    refetchOnMount: "always",
  });
  const deleted = errorCode(skill.error) === "NOT_FOUND";
  const edits = deleted ? undefined : history.data;
  const toggle = useSave({
    save: (edit: AgentSkillEdit, rpc) =>
      rpc.agentSkills.setEditUndone({ skillId, editId: edit.id, undone: !edit.undone }),
    stale: [queries.agentSkills.key()],
    failed: t`Could not change this skill`,
    onFailed: () => {
      void history.refetch();
      void skill.refetch();
    },
  });

  return (
    <div className="space-y-4" data-testid="skill-history">
      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="-ms-2 text-muted-foreground"
          aria-label={t`Back`}
          disabled={toggle.pending}
          onClick={onBack}
        >
          <ArrowLeft className="rtl:rotate-180" />
        </Button>
        <SectionHeading as="h3" variant="heading">
          <Trans>Changes</Trans>
        </SectionHeading>
        <span className="min-w-0 truncate text-body text-muted-foreground" dir="auto">
          {skill.data?.name}
        </span>
      </div>
      {deleted ? (
        <p className="text-body text-muted-foreground">
          <Trans>This skill no longer exists</Trans>
        </p>
      ) : null}
      {history.isPending && !deleted ? <Skeleton className="h-10 w-full" /> : null}
      {history.isError && !deleted ? (
        <Notice tone="error">
          <div className="flex items-center justify-between gap-2">
            <span>{errorText(history.error, t`Could not load changes`)}</span>
            <Button
              variant="outline"
              size="xs"
              type="button"
              disabled={history.isFetching}
              onClick={() => void history.refetch()}
            >
              <Trans>Retry</Trans>
            </Button>
          </div>
        </Notice>
      ) : null}
      {edits?.length === 0 ? (
        <p className="text-body text-muted-foreground">
          <Trans>No changes yet</Trans>
        </p>
      ) : null}
      {edits?.map((edit) => (
        <div key={edit.id} className="space-y-1.5">
          <div className="flex min-h-7 flex-wrap items-center gap-x-2 text-body-sm text-muted-foreground">
            <span className="text-foreground" dir="auto">
              {skillEditorName(edit)}
            </span>
            <time dateTime={edit.createdAt}>{formatRelativeTime(edit.createdAt)}</time>
            {edit.undone ? (
              <span>
                <Trans>Rolled back</Trans>
              </span>
            ) : null}
            {edit.hiddenChanges ? (
              <span>
                <Plural
                  value={edit.hiddenChanges}
                  one="# changed line not shown"
                  other="# changed lines not shown"
                />
              </span>
            ) : null}
          </div>
          <CodeBlock size="sm">
            <CodeBlockHeader>
              <CodeBlockTitle>{edit.path ?? "SKILL.md"}</CodeBlockTitle>
              {edit.canToggle ? (
                <CodeBlockActions>
                  <Button
                    variant="secondary"
                    size="xs"
                    type="button"
                    disabled={toggle.pending}
                    onClick={() => toggle.run(edit)}
                  >
                    {edit.undone ? <Trans>Redo</Trans> : <Trans>Roll back</Trans>}
                  </Button>
                </CodeBlockActions>
              ) : null}
            </CodeBlockHeader>
            <CodeBlockContent wrap className="data-wrap:wrap-anywhere">
              {edit.lines.length === 0 ? (
                <CodeBlockLine className="text-muted-foreground">
                  <Trans>Empty file</Trans>
                </CodeBlockLine>
              ) : null}
              {edit.lines.map((line, index) => (
                <CodeBlockLine key={index} variant={LINE_VARIANTS[line.kind]}>
                  {line.kind === "gap" ? "…" : line.text}
                </CodeBlockLine>
              ))}
            </CodeBlockContent>
          </CodeBlock>
        </div>
      ))}
    </div>
  );
}
