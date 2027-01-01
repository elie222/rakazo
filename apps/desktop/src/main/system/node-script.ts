// Runs JavaScript source like `node -e <code> ...args`, in a utility process the main process forks.
import vm from "node:vm";

const [code = "", ...args] = process.argv.slice(2);
process.argv = [process.argv[0]!, ...args];
Object.assign(globalThis, { require });
vm.runInThisContext(code);
