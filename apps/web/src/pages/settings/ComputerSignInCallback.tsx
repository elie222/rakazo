import { rpc } from "../../lib/query/rpc";
import { ConnectionCallbackPage } from "../integrations/ConnectionCallback";

export function ComputerSignInCallbackPage() {
  return (
    <ConnectionCallbackPage
      complete={(input) => rpc.computerProvider.account.signIn.complete(input)}
      settings="computer"
    />
  );
}
