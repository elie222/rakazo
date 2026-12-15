import { Trans, useLingui } from "@lingui/react/macro";
import { useSkillImport } from "@rakazo/chat-ui/skill-import";
import type { SkillPreview } from "@rakazo/contracts";
import { Button, Field, FieldDescription, FieldLabel, FormActions, Input } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useRef } from "react";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import type { RpcClient } from "../../lib/query/rpc";
import { errorDetails } from "../../lib/query/user-error";
import { ErrorNotice } from "../ErrorNotice";

async function readZip(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.readAsDataURL(file);
  });
}

export function SkillImport({
  action,
  save,
}: {
  action: string;
  save: (rpc: RpcClient, content: string) => Promise<unknown>;
}) {
  const { t } = useLingui();
  const state = useSkillImport();
  const picker = useRef<HTMLInputElement>(null);
  const queries = useSpaceQueries();
  const stores = useQuery(queries.agentSkills.stores.queryOptions());
  const preview = useSave({
    save: async (file: File | undefined, rpc) => {
      return rpc.agentSkills.preview(
        file
          ? await state.archive(file.size, () => readZip(file), t`Choose a ZIP up to 8 MB.`)
          : state.source(),
      );
    },
    onSaved: state.show,
  });
  const bookmark = useSave({
    save: (saved: boolean, rpc) => rpc.agentSkills.setStore({ url: state.url, saved }),
    stale: [queries.agentSkills.stores.key()],
    onSaved: state.didBookmark,
  });
  const add = useSave({
    save: (skill: SkillPreview, rpc) => save(rpc, skill.content),
    stale: [queries.agentSkills.key()],
    onSaved: (_, skill) => state.markAdded(skill.name),
  });
  const { busy, failure, saved, change } = state.controls(stores.data, preview, bookmark, add);
  return (
    <div className="min-w-0 space-y-4">
      {state.skills.length ? (
        <>
          <Button
            variant="text"
            disabled={busy}
            onClick={() => {
              add.reset();
              state.show([]);
            }}
          >
            <Trans>Change source</Trans>
          </Button>
          {state.skills.length > 1 &&
            state.skills.map((skill) => (
              <Button
                key={skill.name}
                className="h-auto w-full justify-start whitespace-normal break-all py-2"
                variant={state.selected === skill ? "secondary" : "ghost"}
                disabled={busy || state.added.includes(skill.name)}
                onClick={() => {
                  add.reset();
                  state.select(skill);
                }}
              >
                {skill.name}
                {state.added.includes(skill.name) ? t` (added)` : null}
              </Button>
            ))}
          {state.selected ? (
            <>
              <p className="text-body-sm">
                <Trans>
                  Only add instructions you trust. They can guide how agents use your tools and
                  data.
                </Trans>
              </p>
              <pre
                dir="auto"
                className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-body-sm"
              >
                {state.selected.content}
              </pre>
              <FormActions>
                <Button
                  disabled={busy}
                  onClick={() => {
                    if (state.selected) add.run(state.selected);
                  }}
                >
                  {action}
                </Button>
              </FormActions>
            </>
          ) : state.added.length === state.skills.length ? (
            <p role="status">
              <Trans>Skills added</Trans>
            </p>
          ) : null}
        </>
      ) : (
        <>
          {stores.data?.length ? (
            <Field>
              <FieldLabel>
                <Trans>Saved stores</Trans>
              </FieldLabel>
              {stores.data.map((url) => (
                <Button
                  key={url}
                  variant="secondary"
                  className="max-w-full justify-start"
                  disabled={busy}
                  onClick={() => change(url)}
                >
                  <span className="truncate">{url}</span>
                </Button>
              ))}
            </Field>
          ) : null}
          {stores.error ? (
            <ErrorNotice error={errorDetails(stores.error, t`Could not load stores.`)}>
              <Button variant="text" onClick={() => void stores.refetch()}>
                <Trans>Retry</Trans>
              </Button>
            </ErrorNotice>
          ) : null}
          <Field>
            <FieldLabel htmlFor="skill-source">
              <Trans>GitHub, GitLab or store URL</Trans>
            </FieldLabel>
            <Input
              id="skill-source"
              type="url"
              autoComplete="off"
              placeholder="https://gitlab.com/group/skills"
              value={state.url}
              disabled={busy}
              maxLength={2048}
              onChange={(event) => change(event.target.value)}
            />
            <FieldDescription>
              <Trans>Use a repository, a ZIP link or a JSON skill catalog.</Trans>
            </FieldDescription>
          </Field>
          {state.url.trim() ? (
            <Field>
              <FieldLabel htmlFor="skill-token">
                <Trans>Access token (optional)</Trans>
              </FieldLabel>
              <Input
                id="skill-token"
                autoComplete="new-password"
                type="password"
                value={state.token}
                disabled={busy}
                maxLength={4096}
                onChange={(event) => state.setToken(event.target.value)}
              />
              <FieldDescription>
                <Trans>Sent once to the source. Only the URL is saved when you save a store.</Trans>
              </FieldDescription>
            </Field>
          ) : null}
          <input
            ref={picker}
            hidden
            type="file"
            accept=".zip,application/zip"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) preview.run(file);
            }}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" disabled={busy} onClick={() => picker.current?.click()}>
              <Trans>Upload ZIP</Trans>
            </Button>
            {state.url.trim() ? (
              <>
                <Button
                  variant="ghost"
                  disabled={busy || !stores.data}
                  onClick={() => bookmark.run(!saved)}
                >
                  {saved ? t`Forget store` : t`Save store`}
                </Button>
                <Button className="ms-auto" disabled={busy} onClick={() => preview.run(undefined)}>
                  <Trans>Preview</Trans>
                </Button>
              </>
            ) : null}
          </div>
        </>
      )}
      {preview.pending ? (
        <p role="status">
          <Trans>Reading skills…</Trans>
        </p>
      ) : null}
      {failure ? <ErrorNotice error={errorDetails(failure, t`Could not import skills.`)} /> : null}
    </div>
  );
}
