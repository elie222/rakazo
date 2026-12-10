/** Which extra rows the storage screen shows, and whether the file list is empty of things to delete. */
export function storageExtraRows(data: {
  homeBytes: number;
  keptBytes: number;
  sharedBytes: number;
}) {
  return {
    home: data.homeBytes > 0,
    kept: data.keptBytes > 0,
    shared: data.sharedBytes > 0,
  };
}

export function storageFilesAreEmpty(data: {
  files: readonly unknown[];
  keptBytes: number;
  sharedBytes: number;
}) {
  return data.files.length === 0 && data.keptBytes + data.sharedBytes === 0;
}

/** A delete of more than one version says so before it runs. */
export function storageDeleteListsVersions(versions: number) {
  return versions > 1;
}
