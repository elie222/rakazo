import type { SkillPreview, SkillSourceInput } from "@rakazo/contracts";
import { useState } from "react";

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
    changeUrl,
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
