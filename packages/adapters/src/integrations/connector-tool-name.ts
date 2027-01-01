/** The action a scoped tool name stands for, without the account hash `scopeConnectorTools` adds. */
export function unscopedConnectorToolName(name: string): string {
  return name.replace(/^account_[0-9a-f]{16}__/, "").replace(/__[0-9a-f]{16}$/, "");
}
