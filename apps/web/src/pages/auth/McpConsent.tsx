import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@rakazo/ui-web";
import { useSearchParams } from "react-router-dom";
import { useSave } from "../../lib/query/query";
import { AuthFrame } from "./Auth";

export default function McpConsentPage({ email }: { email: string }) {
  const { t } = useLingui();
  const [params] = useSearchParams();
  const redirect = URL.parse(params.get("redirect_uri") ?? "");
  const client = redirect?.hostname || redirect?.protocol.slice(0, -1);
  const signed = Boolean(params.get("sig") && client);
  const save = useSave({
    closesScreen: true,
    save: async (accept: boolean) => {
      const response = await fetch("/api/auth/oauth2/consent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        redirect: "error",
        body: JSON.stringify({ accept, oauth_query: params.toString() }),
      });
      if (!response.ok) throw new Error(t`Could not connect. Start again from your MCP client.`);
      const result = await response.json();
      const url = typeof result.url === "string" ? URL.parse(result.url) : null;
      // Only the authorization server can return the client's registered redirect.
      if (
        result.redirect !== true ||
        !url ||
        ["javascript:", "data:", "blob:", "file:"].includes(url.protocol)
      ) {
        throw new Error(t`Could not connect. Start again from your MCP client.`);
      }
      return url.href;
    },
    onSaved: (url: string) => window.location.replace(url),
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
          <p className="mt-2 break-all text-center text-sm text-muted-foreground">{email}</p>
          <div className="mt-6 flex justify-end gap-2">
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
          </div>
        </>
      ) : (
        <p className="text-center text-muted-foreground">
          <Trans>Start the connection from your MCP client.</Trans>
        </p>
      )}
      {save.error ? (
        <p role="alert" className="mt-4 text-center text-sm text-destructive">
          <Trans>Could not connect. Start again from your MCP client.</Trans>
        </p>
      ) : null}
    </AuthFrame>
  );
}
