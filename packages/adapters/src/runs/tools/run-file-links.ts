import type { AdapterContext, ComputerRef, SandboxProvider } from "@rakazo/adapter-kit";
import { writesGitControlFile } from "@rakazo/core";

/**
 * Prints where a write to $1 lands once links are followed: the nearest existing part of the
 * path resolved, with the parts still to be created appended.
 */
const RESOLVE_WRITE_TARGET = `p=$1
rest=
while [ ! -e "$p" ] && [ ! -L "$p" ] && [ "$p" != . ] && [ "$p" != / ]; do
  rest=/$(basename -- "$p")$rest
  p=$(dirname -- "$p")
done
if [ -L "$p" ]; then
  real=$(readlink -f -- "$p")
elif [ -d "$p" ]; then
  real=$(cd -- "$p" && pwd -P)
else
  real=$(cd -- "$(dirname -- "$p")" && pwd -P)/$(basename -- "$p")
fi
printf '%s%s' "$real" "$rest"`;

/** Whether writing `path` would reach git's config or hooks only through a link. */
export async function writesGitControlFileThroughLink(
  sandbox: Pick<SandboxProvider, "execute">,
  computer: ComputerRef,
  path: string,
  context: AdapterContext,
): Promise<boolean> {
  if (writesGitControlFile(path)) return false;
  let stdout = "";
  let exitCode: number | undefined;
  for await (const event of sandbox.execute(
    computer,
    { argv: ["bash", "-c", RESOLVE_WRITE_TARGET, "bash", path], cwd: "." },
    context,
  )) {
    if (event.type === "stdout") stdout += event.data;
    if (event.type === "exit") exitCode = event.code;
  }
  return exitCode === 0 && writesGitControlFile(stdout);
}
