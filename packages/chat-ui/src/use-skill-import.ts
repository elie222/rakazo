import type { SkillPreview, SkillSourceInput } from "@rakazo/contracts";
import { SKILL_ARCHIVE_BYTES } from "@rakazo/contracts";
import { useState } from "react";

type SaveState = { pending: boolean; error: unknown; reset: () => void };

/** Keep private source data out of routes, query keys and persistent storage. */
export function useSkillImport() {
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [skills, setSkills] = useState<SkillPreview[]>([]);
  const [selected, select] = useState<SkillPreview>();
  const [added, setAdded] = useState<string[]>([]);
  function changeUrl(value: string) {
    setUrl(value);
    setToken("");
  }
  function didBookmark(_stores: string[], saved: boolean) {
    if (!saved) changeUrl("");
    else setUrl(new URL(url.trim()).href);
  }
  function source(): SkillSourceInput {
    const input = { url: url.trim(), token: token.trim() || undefined };
    setToken("");
    return input;
  }
  function show(results: SkillPreview[]) {
    setToken("");
    setSkills(results);
    select(results.length === 1 ? results[0] : undefined);
    setAdded([]);
  }
  return {
    url,
    async archive(size: number, read: () => Promise<string>, tooLarge: string) {
      if (size > SKILL_ARCHIVE_BYTES) throw new Error(tooLarge);
      return { archive: await read() };
    },
    controls(
      stores: string[] | undefined,
      preview: SaveState,
      bookmark: SaveState,
      add: SaveState,
    ) {
      return {
        busy: preview.pending || bookmark.pending || add.pending,
        failure: preview.error ?? bookmark.error ?? add.error,
        saved: stores?.includes(url.trim()),
        change(value: string) {
          changeUrl(value);
          preview.reset();
          bookmark.reset();
        },
      };
    },
    didBookmark,
    token,
    setToken,
    source,
    skills,
    selected,
    select,
    show,
    added,
    markAdded(name: string) {
      setAdded((previous) => [...previous, name]);
      select(undefined);
    },
  };
}
