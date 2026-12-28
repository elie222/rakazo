import path from "node:path";

export type VitestProjectKind = "isolated" | "shared-jsdom" | "shared";

export function isolatedTestFiles(
  files: string[],
  processFiles: string[],
  needsIsolation: (file: string) => boolean,
  separator = path.sep,
): string[] {
  // The process manifest and Vitest's include/exclude patterns use forward slashes.
  return files
    .map((file) => file.replaceAll(separator, "/"))
    .filter((file) => !processFiles.includes(file) && needsIsolation(file));
}

export function partitionTestFiles(
  files: string[],
  processFiles: string[],
  classify: (file: string) => VitestProjectKind,
  separator = path.sep,
): { isolated: string[]; sharedJsdom: string[] } {
  // The process manifest and Vitest's include/exclude patterns use forward slashes.
  const processSet = new Set(processFiles);
  const isolated: string[] = [];
  const sharedJsdom: string[] = [];
  for (const rawFile of files) {
    const file = rawFile.replaceAll(separator, "/");
    if (processSet.has(file)) continue;
    const kind = classify(file);
    if (kind === "isolated") isolated.push(file);
    else if (kind === "shared-jsdom") sharedJsdom.push(file);
  }
  return { isolated, sharedJsdom };
}
