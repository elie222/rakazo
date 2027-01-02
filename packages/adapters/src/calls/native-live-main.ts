import { nativeLiveCall } from "./native-live-call.js";

if (process.argv.length !== 2) process.exit(1);
const session = nativeLiveCall(
  (line) => {
    if (process.stdout.writableLength > 1024 * 1024) return false;
    process.stdout.write(line);
    return true;
  },
  () => {
    process.stdin.pause();
    process.stdout.end(() => process.exit(0));
  },
);
process.stdout.on("error", () => process.exit(1));
process.stdin.setEncoding("utf8");
process.stdin.on("data", (data: string) => session.push(data));
process.stdin.on("end", () => session.end());
process.stdin.on("error", () => session.end(true));
