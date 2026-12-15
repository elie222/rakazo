import type { Space } from "@rakazo/contracts";

type InboxSpace = Pick<Space, "id" | "name" | "inboxOrganization">;

/** The filter belongs to this view only. A removed organization resets it to all. */
export function inboxView<T extends InboxSpace>(spaces: T[], filter: string | null) {
  const organizations = new Map<string, string>();
  for (const { inboxOrganization: org } of spaces) {
    if (org) organizations.set(org.id, org.name);
  }
  const names = new Set(organizations.values());
  const next = new Map<string, number>();
  const options = [...organizations].map(([value, name]) => {
    if ([...organizations.values()].filter((other) => other === name).length > 1) {
      let index = next.get(name) ?? 1;
      while (names.has(`${name} (${index})`)) index++;
      next.set(name, index + 1);
      return { value, label: `${name} (${index})` };
    }
    return { value, label: name };
  });
  const selected =
    options.length > 1 ? options.find((option) => option.value === filter) : undefined;
  const labels = new Map<string, string>();
  if (!selected && options.length > 1) {
    for (const space of spaces) {
      const org = space.inboxOrganization;
      const label = options.find((option) => option.value === org?.id)?.label;
      labels.set(
        space.id,
        label && org?.name !== space.name ? `${label} / ${space.name}` : (label ?? space.name),
      );
    }
  }
  return {
    options,
    selected,
    labels,
    spaces: selected
      ? spaces.filter((space) => space.inboxOrganization?.id === selected.value)
      : spaces,
  };
}

/** Native menus require a nonempty action ID. Keep it distinct from every organization ID. */
export function inboxFilterPicker(inbox: ReturnType<typeof inboxView>, allLabel: string) {
  const all = { value: "all", label: allLabel, organizationId: null };
  const options = [
    all,
    ...inbox.options.map(({ value, label }) => ({
      value: `organization:${value}`,
      label,
      organizationId: value,
    })),
  ];
  return {
    options,
    current: options.find((option) => option.organizationId === inbox.selected?.value) ?? all,
    organizationId: (value: string) =>
      options.find((option) => option.value === value)?.organizationId ?? null,
  };
}

/** Guest warnings and empty Space actions stay with their own section. */
export function unifiedInboxGroups<Section, Row>(
  sections: readonly Section[],
  describe: (section: Section) => {
    hasGuests?: boolean;
    keepEmpty: boolean;
    rows: readonly Row[];
  },
  chat: (row: Row) => { pinned: boolean; updatedAt: string },
) {
  const pinned: Row[] = [];
  const recent: Row[] = [];
  const separate: Section[] = [];
  for (const section of sections) {
    const { hasGuests, keepEmpty, rows } = describe(section);
    if (hasGuests || (!rows.length && keepEmpty)) {
      separate.push(section);
      continue;
    }
    for (const row of rows) (chat(row).pinned ? pinned : recent).push(row);
  }
  recent.sort((a, b) => Date.parse(chat(b).updatedAt) - Date.parse(chat(a).updatedAt));
  return { pinned, recent, separate };
}
