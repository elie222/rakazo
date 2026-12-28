import { fstatSync } from "node:fs";
import { Socket } from "node:net";

export function privatePipe(fd: number, stream: NodeJS.ReadableStream | NodeJS.WritableStream) {
  const info = fstatSync(fd);
  return info.isFIFO() || (info.isSocket() && stream instanceof Socket && !stream.remoteFamily);
}
