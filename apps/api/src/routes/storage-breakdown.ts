/** Groups a person's files by bot and by family (a file and its versions), largest first. */
export function buildStorageBreakdown(
  rows: ReadonlyArray<{
    id: string;
    rootArtifactId: string | null;
    name: string;
    size: number;
    botId: string | null;
  }>,
  bots: ReadonlyArray<{ id: string; name: string }>,
  homeBytes: number,
) {
  const names = new Map(bots.map((bot) => [bot.id, bot.name]));
  const byBot = new Map<string | null, { bytes: number; files: number }>();
  const families = new Map<
    string,
    { id: string; name: string; botId: string | null; bytes: number; versions: number }
  >();
  for (const row of rows) {
    const bot = byBot.get(row.botId) ?? { bytes: 0, files: 0 };
    bot.bytes += row.size;
    bot.files += 1;
    byBot.set(row.botId, bot);
    const familyId = row.rootArtifactId ?? row.id;
    const family = families.get(familyId) ?? {
      id: familyId,
      name: row.name,
      botId: row.botId,
      bytes: 0,
      versions: 0,
    };
    family.bytes += row.size;
    family.versions += 1;
    if (!row.rootArtifactId) family.name = row.name;
    families.set(familyId, family);
  }
  return {
    homeBytes,
    bots: [...byBot.entries()]
      .map(([botId, value]) => ({
        botId,
        name: botId ? (names.get(botId) ?? null) : null,
        ...value,
      }))
      .sort((a, b) => b.bytes - a.bytes),
    files: [...families.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 50),
  };
}
