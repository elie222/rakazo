import { Trans } from "@lingui/react/macro";
import { mcpClientLabel } from "@rakazo/contracts/mcp-paths";
import { Button, FormActions } from "@rakazo/ui-web";
import { useSearchParams } from "react-router-dom";
import { useSave } from "../../lib/query/query";
import { AuthFrame } from "./Auth";

export default function McpConsentPage({ email }: { email: string }) {
  const [params] = useSearchParams();
  const client = mcpClientLabel(params.get("redirect_uri"));
  const signed = Boolean(params.get("sig") && client);
  const save = useSave({
    closesScreen: true,
    save: (accept: boolean, client) => client.mcpConsent({ accept, query: params.toString() }),
    onSaved: ({ url }) => window.location.replace(url),
  });

  return (
    <AuthFrame
      surface
      title={<Trans>Connect an MCP client</Trans>}
      onSubmit={(event) => {
        event.preventDefault();
        if (signed) save.run(true);
      }}
    >
      {signed ? (
        <>
          <p className="text-center text-muted-foreground">
            <Trans>
              Allow {client} to list your bots, send them messages, and read your tasks?
            </Trans>
          </p>
          <p className="mt-2 break-all text-center text-body-sm text-muted-foreground">{email}</p>
          <FormActions align="center" className="mt-6">
            <Button
              type="button"
              variant="outline"
              disabled={save.pending}
              onClick={() => save.run(false)}
            >
              <Trans>Deny</Trans>
            </Button>
            <Button type="submit" disabled={save.pending}>
              <Trans>Allow access</Trans>
            </Button>
          </FormActions>
        </>
      ) : (
        <p className="text-center text-muted-foreground">
          <Trans>Start the connection from your MCP client.</Trans>
        </p>
      )}
      {save.error ? (
        <p role="alert" className="mt-4 text-center text-body-sm text-destructive">
          <Trans>Could not connect. Start again from your MCP client.</Trans>
        </p>
      ) : null}
    </AuthFrame>
  );
}
