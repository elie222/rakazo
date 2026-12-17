import { expect, it } from "vitest";
import {
  storageDeleteListsVersions,
  storageExtraRows,
  storageFilesAreEmpty,
} from "./storage-screen";

const empty = { homeBytes: 0, keptBytes: 0, sharedBytes: 0, files: [] as { id: string }[] };

it("hides computer files, kept chats, and shared files when they take no space", () => {
  expect(storageExtraRows(empty)).toEqual({ home: false, kept: false, shared: false });
  expect(storageFilesAreEmpty(empty)).toBe(true);
});

it("shows the rows that cannot be deleted here", () => {
  expect(storageExtraRows({ homeBytes: 4096, keptBytes: 10, sharedBytes: 20 })).toEqual({
    home: true,
    kept: true,
    shared: true,
  });
  expect(storageFilesAreEmpty({ ...empty, keptBytes: 10 })).toBe(false);
});

it("names every version only when a delete removes more than one", () => {
  expect(storageDeleteListsVersions(1)).toBe(false);
  expect(storageDeleteListsVersions(3)).toBe(true);
});
