import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { McpOAuthClientSummary } from "@rakazo/contracts";
import { mcpSavedOAuthClientUpdate } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import {
  Button,
  Checkbox,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Empty,
  EmptyDescription,
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  Input,
  toast,
} from "@rakazo/ui-web";
import { Ellipsis } from "lucide-react";
import { useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { useSave } from "../../lib/query/query";

type EditDraft = {
  id: string;
  name: string;
  clientSecret: string;
  clearSecret: boolean;
  hasSecret: boolean;
  serverCount: number;
};

/** Manage personal saved OAuth clients: rename, rotate or clear secret, and delete. */
export function McpSavedOAuthClients({
  clients,
  onChanged,
}: {
  clients: McpOAuthClientSummary[];
  onChanged: () => Promise<void>;
}) {
  const { t } = useLingui();
  const [editing, setEditing] = useState<EditDraft | null>(null);
  const [deleting, setDeleting] = useState<McpOAuthClientSummary | null>(null);

  const updateClient = useSave({
    save: async (draft: EditDraft, client) => {
      await client.mcp.oauthClients.update(mcpSavedOAuthClientUpdate(draft));
      // The change is saved; a failed re-read must not report it as failed.
      void bestEffort("refresh saved OAuth clients", onChanged());
    },
    onSaved: () => {
      setEditing(null);
      toast.success(t`Saved`);
    },
    failed: t`Could not update OAuth client`,
  });

  const deleteClient = useSave({
    save: async (target: McpOAuthClientSummary, client) => {
      await client.mcp.oauthClients.remove({ id: target.id });
      void bestEffort("refresh saved OAuth clients", onChanged());
    },
    onSaved: () => {
      setDeleting(null);
    },
    failed: t`Could not delete OAuth client`,
  });

  if (editing) {
    const busy = updateClient.pending;
    return (
      <div className="space-y-5">
        <FieldGroup className="gap-4">
          <Field>
            <FieldLabel htmlFor="saved-oauth-client-name">
              <Trans>Credential name</Trans>
            </FieldLabel>
            <Input
              id="saved-oauth-client-name"
              autoComplete="off"
              disabled={busy}
              value={editing.name}
              onChange={(e) => setEditing({ ...editing, name: e.target.value })}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="saved-oauth-client-secret">
              <Trans>New OAuth client secret (optional)</Trans>
            </FieldLabel>
            <Input
              id="saved-oauth-client-secret"
              type="password"
              autoComplete="new-password"
              disabled={busy || editing.clearSecret}
              value={editing.clientSecret}
              onChange={(e) => setEditing({ ...editing, clientSecret: e.target.value })}
              placeholder={editing.hasSecret ? t`Stored encrypted` : t`Optional`}
            />
          </Field>
          {editing.hasSecret ? (
            <Field orientation="horizontal">
              <Checkbox
                id="saved-oauth-client-clear-secret"
                checked={editing.clearSecret}
                disabled={busy}
                onCheckedChange={(checked) =>
                  setEditing({
                    ...editing,
                    clearSecret: checked === true,
                    ...(checked === true ? { clientSecret: "" } : {}),
                  })
                }
              />
              <FieldLabel htmlFor="saved-oauth-client-clear-secret">
                <Trans>Remove saved secret</Trans>
              </FieldLabel>
            </Field>
          ) : null}
          {(editing.clientSecret || editing.clearSecret) && editing.serverCount > 0 ? (
            <FieldDescription>
              <Plural
                value={editing.serverCount}
                one="Used by # server. Its OAuth sign-in will be cleared."
                other="Used by # servers. Their OAuth sign-ins will be cleared."
              />
            </FieldDescription>
          ) : null}
        </FieldGroup>
        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => setEditing(null)}
          >
            <Trans>Cancel</Trans>
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy || !editing.name.trim()}
            onClick={() => updateClient.run(editing)}
          >
            {busy ? <Trans>Saving…</Trans> : <Trans>Save</Trans>}
          </Button>
        </div>
      </div>
    );
  }

  if (clients.length === 0) {
    return (
      <Empty>
        <EmptyDescription>
          <Trans>No saved OAuth clients.</Trans>
        </EmptyDescription>
      </Empty>
    );
  }

  return (
    <>
      <ul className="-my-3 divide-y divide-border">
        {clients.map((client) => (
          <li
            key={client.id}
            data-testid="mcp-saved-oauth-client"
            className="flex items-start justify-between gap-3 py-3"
          >
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex items-baseline gap-2">
                <span className="truncate text-body font-medium text-foreground">
                  {client.name}
                </span>
                <span className="shrink-0 text-label text-muted-foreground">
                  <Plural value={client.serverCount} one="# server" other="# servers" />
                </span>
              </div>
              {client.authorizationServer ? (
                <p className="truncate text-label text-muted-foreground">
                  {client.authorizationServer}
                </p>
              ) : null}
            </div>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t`Actions for ${client.name}`}
                  />
                }
              >
                <Ellipsis />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-40">
                <DropdownMenuItem
                  onClick={() =>
                    setEditing({
                      id: client.id,
                      name: client.name,
                      clientSecret: "",
                      clearSecret: false,
                      hasSecret: client.hasSecret,
                      serverCount: client.serverCount,
                    })
                  }
                >
                  <Trans>Edit</Trans>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onClick={() => setDeleting(client)}>
                  <Trans>Delete</Trans>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </li>
        ))}
      </ul>
      {deleting ? (
        <ConfirmDialog
          onCancel={() => setDeleting(null)}
          title={t`Delete ${deleting.name}?`}
          description={
            deleting.serverCount > 0 ? (
              <Plural
                value={deleting.serverCount}
                one="Used by # server. Its OAuth sign-in will be cleared."
                other="Used by # servers. Their OAuth sign-ins will be cleared."
              />
            ) : undefined
          }
          busy={deleteClient.pending}
          onConfirm={() => deleteClient.run(deleting)}
          confirmLabel={<Trans>Delete</Trans>}
        />
      ) : null}
    </>
  );
}
