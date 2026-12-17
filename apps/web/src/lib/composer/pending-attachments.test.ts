import { afterEach, describe, expect, it, vi } from "vitest";
import { isFileDrag, isFilePaste, revokePendingAttachmentPreviews } from "./pending-attachments.js";
import { FileUploadError, putFileWithProgress } from "./put-file-with-progress.js";

function fileList(length: number) {
  return { length } as unknown as FileList;
}

function pasteData(files: number, itemKinds: string[] = []) {
  return {
    files: fileList(files),
    items: itemKinds.map((kind) => ({ kind })),
  } as unknown as DataTransfer;
}

function dragData(types: string[], itemKinds: string[] = []) {
  return {
    types,
    items: itemKinds.map((kind) => ({ kind })),
  } as unknown as DataTransfer;
}

describe("isFileDrag", () => {
  it("recognizes files advertised by the drag data", () => {
    expect(isFileDrag(dragData(["Files"]))).toBe(true);
  });

  it("recognizes file items when the Files type is not exposed", () => {
    expect(isFileDrag(dragData([], ["file"]))).toBe(true);
  });

  it("ignores text and other drags", () => {
    expect(isFileDrag(dragData(["text/plain"], ["string"]))).toBe(false);
    expect(isFileDrag(null)).toBe(false);
  });
});

describe("isFilePaste", () => {
  it("recognizes pasted files", () => {
    expect(isFilePaste(pasteData(1))).toBe(true);
  });

  it("ignores file-kind items when the file list is empty", () => {
    expect(isFilePaste(pasteData(0, ["file"]))).toBe(false);
  });

  it("ignores text-only pastes", () => {
    expect(isFilePaste(pasteData(0, ["string"]))).toBe(false);
    expect(isFilePaste(null)).toBe(false);
    expect(isFilePaste(undefined)).toBe(false);
  });
});

describe("revokePendingAttachmentPreviews", () => {
  it("revokes each preview URL and skips entries without one", () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    revokePendingAttachmentPreviews([{ previewUrl: "blob:a" }, {}, { previewUrl: "blob:b" }]);
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(revoke).toHaveBeenCalledWith("blob:a");
    expect(revoke).toHaveBeenCalledWith("blob:b");
    revoke.mockRestore();
  });
});

describe("putFileWithProgress", () => {
  class FakeRequest {
    static last: FakeRequest;
    method = "";
    url = "";
    headers: Record<string, string> = {};
    body: unknown;
    status = 0;
    upload: { onprogress?: (event: Partial<ProgressEvent>) => void } = {};
    onload?: () => void;
    onerror?: () => void;
    onabort?: () => void;
    constructor() {
      FakeRequest.last = this;
    }
    open(method: string, url: string) {
      this.method = method;
      this.url = url;
    }
    setRequestHeader(name: string, value: string) {
      this.headers[name] = value;
    }
    send(body: unknown) {
      this.body = body;
    }
  }

  afterEach(() => vi.unstubAllGlobals());

  function start(onProgress = vi.fn()) {
    vi.stubGlobal("XMLHttpRequest", FakeRequest);
    const file = new Blob(["data"]);
    const done = putFileWithProgress(
      "https://storage.test/upload",
      { "Content-Type": "video/mp4" },
      file,
      onProgress,
    );
    return { done, file, request: FakeRequest.last, onProgress };
  }

  it("sends the file with its signed headers and reports progress", async () => {
    const { done, file, request, onProgress } = start();
    expect(request).toMatchObject({
      method: "PUT",
      url: "https://storage.test/upload",
      headers: { "Content-Type": "video/mp4" },
      body: file,
    });
    request.upload.onprogress?.({ lengthComputable: true, loaded: 25, total: 100 });
    request.upload.onprogress?.({ lengthComputable: false, loaded: 50, total: 0 });
    request.status = 200;
    request.onload?.();
    await expect(done).resolves.toBeUndefined();
    expect(onProgress.mock.calls).toEqual([[0.25]]);
  });

  it("fails as an upload error when storage refuses or cannot be reached", async () => {
    const refused = start();
    refused.request.status = 403;
    refused.request.onload?.();
    await expect(refused.done).rejects.toBeInstanceOf(FileUploadError);
    const unreachable = start();
    unreachable.request.onerror?.();
    await expect(unreachable.done).rejects.toBeInstanceOf(FileUploadError);
  });
});
