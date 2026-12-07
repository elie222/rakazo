import { Trans, useLingui } from "@lingui/react/macro";
import type { McpOAuthClientSummary, McpServer } from "@rakazo/contracts";
import { mcpSavedOAuthClientValid } from "@rakazo/core";
import {
  Button,
  Field,
  FieldGroup,
  FieldLabel,
  FieldTitle,
  Input,
  SectionHeading,
} from "@rakazo/ui-web";
import { ChevronLeft } from "lucide-react";
import type { Dispatch, SetStateAction } from "react";
import type { McpServerDraft } from "./McpServerForm";
import { McpHeaderFields, McpOAuthClientFields } from "./McpServerForm";

/** Another account of `server`: a name that tells it apart, its own header and the OAuth client it
 * signs in with. */
export function McpServerAccountForm({
  server,
  draft,
  setDraft,
  saving,
  savedClients,
  onBack,
  onSave,
}: {
  server: McpServer;
  draft: McpServerDraft;
  setDraft: Dispatch<SetStateAction<McpServerDraft>>;
  saving: boolean;
  savedClients: McpOAuthClientSummary[];
  onBack: () => void;
  onSave: () => void;
}) {
  const { t } = useLingui();
  function update(patch: Partial<McpServerDraft>) {
    setDraft((current) => ({ ...current, ...patch }));
  }
  return (
    <div className="space-y-5">
      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="-ms-2 text-muted-foreground"
          aria-label={t`Back`}
          disabled={saving}
          onClick={onBack}
        >
          <ChevronLeft />
        </Button>
        <SectionHeading variant="heading">
          <Trans>Add {server.name} account</Trans>
        </SectionHeading>
      </div>
      <FieldGroup className="gap-4">
        <Field>
          <FieldLabel htmlFor="mcp-account-name">
            <Trans>Account name</Trans>
          </FieldLabel>
          <Input
            id="mcp-account-name"
            autoComplete="off"
            maxLength={60}
            value={draft.name}
            onChange={(e) => update({ name: e.target.value })}
            placeholder={t`e.g. Work`}
          />
        </Field>
        <Field>
          <FieldTitle>
            <Trans>Header</Trans>
          </FieldTitle>
          <McpHeaderFields draft={draft} update={update} />
        </Field>
        <McpOAuthClientFields
          draft={draft}
          update={update}
          canSaveClient
          savedClients={savedClients}
          redirectUri={server.oauthRedirectUri}
          authorizationServer={server.oauthAuthorizationServer ?? draft.oauthAuthorizationServer}
        />
      </FieldGroup>
      <Button
        type="button"
        className="w-full"
        disabled={saving || !draft.name.trim() || !mcpSavedOAuthClientValid(draft)}
        onClick={onSave}
      >
        {saving ? <Trans>Adding…</Trans> : <Trans>Add account</Trans>}
      </Button>
    </div>
  );
}
