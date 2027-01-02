export function desktopGuardRefusalMessage(reason?: string): string {
  const detail = reason ? ` (${reason})` : "";
  return `Not run${detail}: this would stop or break browser or desktop processes that other bots share, and your own browser restarts by itself at your next screen action.`;
}
