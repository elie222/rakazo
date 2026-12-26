import { createHash } from "node:crypto";
import { normalizeWorkspacePath, shellQuote } from "../../../computers/screens/computer-support.js";
import { shouldSkipPortableWorkspaceFile } from "../../../storage/workspace-save-policy.js";

// The signed URL reads the live file. Hash it first so changes during download
// cannot silently publish a mix of two versions.
export function directFileCommand(archive: string, index: number, workspace: string, size: number) {
  return `python3 -I -c ${shellQuote(String.raw`
import base64,hashlib,os,stat,sys
os.chdir(sys.argv[1])
with open(sys.argv[2],'rb') as listing:
    entry = listing.read(4098)
if not entry.startswith(b'./') or not entry.endswith(b'\0') or len(entry)>4097: sys.exit(2)
name = entry[2:-1]
components = name.split(b'/')
if any(c in (b'',b'.',b'..') for c in components): sys.exit(2)
for component in components[:-1]:
    fd = os.open(component,os.O_DIRECTORY | os.O_NOFOLLOW)
    os.fchdir(fd)
    os.close(fd)
with open(components[-1],'rb',opener=lambda p,f: os.open(p,f | os.O_NOFOLLOW | os.O_NONBLOCK)) as src:
    before = os.fstat(src.fileno())
    if not stat.S_ISREG(before.st_mode) or before.st_size != int(sys.argv[3]): sys.exit(2)
    digest = hashlib.sha256()
    for chunk in iter(lambda:src.read(1024*1024),b''): digest.update(chunk)
    if before.st_ctime_ns != os.fstat(src.fileno()).st_ctime_ns: sys.exit(2)
    print(base64.b64encode(name).decode(),int(bool(before.st_mode & 0o111)),digest.hexdigest())
`)} ${shellQuote(workspace)} ${shellQuote(`${archive}.part.${index}`)} ${size}`;
}

export function directMetadata(output: string, expected: string) {
  const match = /^([A-Za-z0-9+/=]{1,5464}) ([01]) ([a-f0-9]{64})$/.exec(output.trim());
  if (!match) throw new Error("Invalid direct file metadata");
  const { guestPath, path } = decodeGuestPath(match[1]!);
  if (createHash("sha256").update(`./${guestPath}\0`).digest("hex") !== expected)
    throw new Error("Invalid direct file path");
  return { guestPath, path, executable: match[2] === "1", digest: match[3]! };
}

/** Checks a base64 path the computer reported before anything uses it. */
export function decodeGuestPath(encoded: string, exact = true) {
  const guestPath = new TextDecoder("utf8", { fatal: exact, ignoreBOM: true }).decode(
    Buffer.from(encoded, "base64"),
  );
  const path = normalizeWorkspacePath(guestPath);
  if (
    !path ||
    guestPath.includes("\0") ||
    guestPath.split("/").some((part) => !part || part === "." || part === "..") ||
    shouldSkipPortableWorkspaceFile(path)
  )
    throw new Error("Invalid direct file path");
  return { guestPath, path };
}

export async function* verifiedFile(
  stream: AsyncIterable<Uint8Array>,
  size: number,
  digest: string,
) {
  const hash = createHash("sha256");
  let left = size;
  for await (const chunk of stream) {
    left -= chunk.length;
    if (left < 0) throw new Error("Workspace file grew during download");
    hash.update(chunk);
    yield chunk;
  }
  if (left || hash.digest("hex") !== digest)
    throw new Error("Workspace file changed during download");
}
