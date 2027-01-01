import type { AdapterContext, ComputerRef, SandboxProvider } from "@rakazo/adapter-kit";
import { writesCommandControlFile } from "@rakazo/core";

/**
 * Prints where a write to $1 lands once links are followed (the nearest existing part resolved,
 * with the parts still to be created appended), then "git" when that is a config file or hook
 * of a git directory kept outside a `.git` folder.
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
target=$real$rest
printf '%s\\n' "$target"
git_dir() { [ -f "$1/HEAD" ] && [ -d "$1/objects" ] && [ -d "$1/refs" ]; }
dir=$(dirname -- "$target")
case $(basename -- "$target") in
  config | config.worktree) git_dir "$dir" && echo git ;;
esac
while [ "$dir" != / ] && [ "$dir" != . ]; do
  [ "$(basename -- "$dir")" = hooks ] && git_dir "$(dirname -- "$dir")" && echo git && break
  dir=$(dirname -- "$dir")
done
exit 0`;

/** Whether writing `path` would land in git config/hooks or a shell startup file. */
export async function writeReachesCommandControlFile(
  sandbox: Pick<SandboxProvider, "execute">,
  computer: ComputerRef,
  path: string,
  context: AdapterContext,
): Promise<boolean> {
  if (writesCommandControlFile(path)) return true;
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
  // Unresolved, the write is judged on its path as written.
  if (exitCode !== 0) return false;
  const [target = "", marker] = stdout.split("\n");
  return writesCommandControlFile(target) || marker === "git";
}
