import type { createSpaceRpc } from "../query/rpc";

export class FileUploadError extends Error {}

/**
 * PUTs a file to a signed storage address, reporting the share sent (0 to 1).
 * XHR rather than fetch, because only XHR reports upload progress.
 */
export function putFileWithProgress(
  url: string,
  headers: Record<string, string>,
  file: Blob,
  onProgress: (fraction: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("PUT", url);
    for (const [name, value] of Object.entries(headers)) request.setRequestHeader(name, value);
    request.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress(event.loaded / event.total);
    };
    request.onload = () => {
      if (request.status >= 200 && request.status < 300) resolve();
      else reject(new FileUploadError(`Upload failed with status ${request.status}`));
    };
    // Storage refusing the browser (CORS) or the network dropping both land here.
    request.onerror = () => reject(new FileUploadError("Upload did not reach storage"));
    request.onabort = () => reject(new FileUploadError("Upload was cancelled"));
    request.send(file);
  });
}

/** Sends one file straight to storage. Loaded only when the file is too big for the request body. */
export async function uploadFileDirect(
  file: Blob,
  input: {
    name: string;
    mimeType: string;
    size: number;
    clientNonce: string;
    target: { botId: string } | { groupId: string };
  },
  rpc: Pick<ReturnType<typeof createSpaceRpc>["artifacts"], "createUpload" | "completeUpload">,
  onProgress: (fraction: number) => void,
): Promise<{ id: string }> {
  const upload = await rpc.createUpload({
    ...input.target,
    name: input.name,
    mimeType: input.mimeType,
    size: input.size,
  });
  // Whole percents, so a large file re-renders the chip at most a hundred times.
  await putFileWithProgress(upload.url, upload.headers, file, (fraction) =>
    onProgress(Math.floor(fraction * 100) / 100),
  );
  return rpc.completeUpload({
    ...input.target,
    uploadId: upload.uploadId,
    name: input.name,
    mimeType: input.mimeType,
    clientNonce: input.clientNonce,
  });
}
