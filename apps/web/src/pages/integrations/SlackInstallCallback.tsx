import { rpc } from "../../lib/query/rpc";
import { ConnectionCallbackPage } from "./ConnectionCallback";

export function SlackInstallCallbackPage() {
  return (
    <ConnectionCallbackPage
      complete={(input) => rpc.messaging.installations.complete(input)}
      settings="messaging"
    />
  );
}
