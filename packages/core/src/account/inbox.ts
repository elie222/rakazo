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
  const selected = options.find((option) => option.value === filter);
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

export function recentChatFirst(a: { updatedAt: string }, b: { updatedAt: string }) {
  return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
}
