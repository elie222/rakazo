import { Trans, useLingui } from "@lingui/react/macro";
import type { McpServer } from "@rakazo/contracts";
import { canReuseMcpOAuthClient, mcpQueryEditValid } from "@rakazo/core";
import {
  Button,
  Field,
  FieldGroup,
  FieldLabel,
  FieldTitle,
  Input,
  SectionHeading,
} from "@rakazo/ui-web";
import { Disclosure } from "@rakazo/ui-web/components/ui/disclosure";
import { ArrowLeft } from "lucide-react";
import type { Dispatch, SetStateAction } from "react";
import type { McpServerDraft } from "./McpServerForm";
import { McpHeaderFields, McpOAuthClientFields, McpQueryFields } from "./McpServerForm";

/** Another account of `server`: a name that tells it apart, its own header and the OAuth client it
 * signs in with. */
export function McpServerAccountForm({
  server,
  draft,
  setDraft,
  saving,
  onBack,
  onSave,
}: {
  server: McpServer;
  draft: McpServerDraft;
  setDraft: Dispatch<SetStateAction<McpServerDraft>>;
  saving: boolean;
  onBack: () => void;
  onSave: () => void;
}) {
  const { t } = useLingui();
  function update(patch: Partial<McpServerDraft>) {
    setDraft((current) => ({ ...current, ...patch }));
  }
  const fields = (
    <>
      <Field>
        <FieldTitle>
          <Trans>Header</Trans>
        </FieldTitle>
        <McpHeaderFields draft={draft} update={update} />
      </Field>
      <McpQueryFields draft={draft} update={update} />
      <McpOAuthClientFields
        draft={draft}
        update={update}
        redirectUri={server.oauthRedirectUri}
        authorizationServer={server.oauthAuthorizationServer ?? draft.oauthAuthorizationServer}
      />
    </>
  );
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
          <ArrowLeft className="rtl:rotate-180" />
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
        {canReuseMcpOAuthClient(server, server.endpoint) ? (
          <Disclosure
            summary={<Trans>Advanced</Trans>}
            summaryClassName="flex items-center gap-1 text-body-sm text-muted-foreground"
          >
            <FieldGroup className="mt-4 gap-4">{fields}</FieldGroup>
          </Disclosure>
        ) : (
          fields
        )}
      </FieldGroup>
      <Button
        type="button"
        className="w-full"
        disabled={saving || !draft.name.trim() || !mcpQueryEditValid(draft)}
        onClick={onSave}
      >
        {saving ? <Trans>Adding…</Trans> : <Trans>Add account</Trans>}
      </Button>
    </div>
  );
}
