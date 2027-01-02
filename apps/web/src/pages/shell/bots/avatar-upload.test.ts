import { afterEach, expect, it, vi } from "vitest";
import { createAvatarUpload } from "./avatar-upload";

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each(["first", "second", "cancel"])(
  "only publishes the latest avatar when %s finishes first",
  (first) => {
    const decodes: (() => void)[] = [];
    vi.stubGlobal(
      "FileReader",
      class {
        onload?: (event: { target: { result: string } }) => void;
        readAsDataURL(file: File) {
          this.onload?.({ target: { result: file.name } });
        }
      },
    );
    vi.stubGlobal(
      "Image",
      class {
        onload?: () => void;
        set src(_src: string) {
          decodes.push(() => this.onload?.());
        }
      },
    );
    vi.stubGlobal("document", {
      createElement: () => ({
        getContext: () => ({ beginPath() {}, arc() {}, clip() {}, drawImage() {} }),
        toDataURL: () => "image",
      }),
    });
    const upload = createAvatarUpload();
    const published: string[] = [];
    for (const name of ["first", "second"]) {
      upload.processImageFile(
        new File([], name, { type: "image/png" }),
        () => published.push(name),
        () => {},
      );
    }
    if (first === "cancel") upload.cancel();
    if (first === "second") decodes.reverse();
    for (const decode of decodes) decode();
    expect(published).toEqual(first === "cancel" ? [] : ["second"]);
  },
);

it.each([
  { name: "a file that is not an image", type: "text/plain", failures: 1 },
  { name: "a file that cannot be read", type: "image/png", failures: 1 },
  { name: "a picture that cannot be decoded", type: "image/heic", failures: 1 },
  { name: "a cancelled picture", type: "image/heic", failures: 0, next: "cancel" },
  { name: "a replaced picture", type: "image/heic", failures: 0, next: "replace" },
])("reports $name $failures times", ({ name, type, failures, next }) => {
  const settles: (() => void)[] = [];
  vi.stubGlobal(
    "FileReader",
    class {
      onload?: (event: { target: { result: string } }) => void;
      onerror?: () => void;
      readAsDataURL(file: File) {
        if (file.name === "a file that cannot be read") settles.push(() => this.onerror?.());
        else this.onload?.({ target: { result: file.name } });
      }
    },
  );
  vi.stubGlobal(
    "Image",
    class {
      onerror?: () => void;
      set src(_src: string) {
        settles.push(() => this.onerror?.());
      }
    },
  );
  const upload = createAvatarUpload();
  const publish = vi.fn();
  const fail = vi.fn();
  upload.processImageFile(new File([], name, { type }), publish, fail);
  if (next === "cancel") upload.cancel();
  if (next === "replace") upload.processImageFile(new File([], "next", { type }), publish, fail);
  settles[0]?.();
  expect(fail).toHaveBeenCalledTimes(failures);
  expect(publish).not.toHaveBeenCalled();
});
