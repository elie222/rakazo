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
      upload.processImageFile(new File([], name, { type: "image/png" }), () =>
        published.push(name),
      );
    }
    if (first === "cancel") upload.cancel();
    if (first === "second") decodes.reverse();
    for (const decode of decodes) decode();
    expect(published).toEqual(first === "cancel" ? [] : ["second"]);
  },
);
