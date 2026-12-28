import { closeSync, constants, mkdirSync, openSync } from "node:fs";

// Darwin's <sys/fcntl.h> defines O_EXLOCK, but Node omits it from fs.constants.
const O_EXLOCK = 0x20;

/**
 * All Mac hosts use the same managed stack directory. Lock the directory itself,
 * never a PID file that can go stale or be replaced. A crash closes the descriptor.
 * This only grants lifecycle ownership. Connecting still requires the stack proof.
 */
export function tryLockMacStack(directory: string): (() => void) | null {
  if (process.platform !== "darwin") throw new Error("Mac stack locking requires Darwin");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  let fd: number;
  try {
    fd = openSync(
      directory,
      constants.O_RDONLY |
        constants.O_DIRECTORY |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK |
        O_EXLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EAGAIN") return null;
    throw error;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    closeSync(fd);
  };
}
