import { describe, expect, it } from "vitest";
import { pdfjsAssetFiles, pdfjsAssets } from "./pdfjs-assets";

describe("pdf.js assets", () => {
  it("builds the character maps, standard fonts and image decoders under the pdf.js version", () => {
    const { prefix, files } = pdfjsAssetFiles();
    const emitted: string[] = [];
    const plugin = pdfjsAssets();
    const generate = plugin.generateBundle as unknown as (this: unknown) => void;
    generate.call({ emitFile: ({ fileName }: { fileName: string }) => emitted.push(fileName) });

    expect(prefix).toMatch(/^assets\/pdfjs-\d+\.\d+\.\d+\/$/);
    expect(emitted).toEqual(files.map((file) => `${prefix}${file}`));
    expect(files).toEqual(
      expect.arrayContaining([
        "cmaps/UniJIS-UCS2-H.bcmap",
        "standard_fonts/LiberationSans-Regular.ttf",
        "wasm/openjpeg.wasm",
      ]),
    );
  });
});
