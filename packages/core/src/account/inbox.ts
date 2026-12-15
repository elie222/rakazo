import type { Space } from "@rakazo/contracts";

type InboxSpace = Pick<Space, "id" | "name" | "inboxOrganization">;

/** The filter belongs to this view only. A removed organization resets it to all. */
export function inboxView<T extends InboxSpace>(spaces: T[], filter: string | null) {
  const organizations = new Map<string, string>();
  for (const { inboxOrganization: org } of spaces) {
    if (org) organizations.set(org.id, org.name);
  }
  const options = [...organizations].map(([value, name]) => {
    const matches = [...organizations].filter(([, other]) => other === name);
    const index = matches.findIndex(([id]) => id === value);
    return { value, label: matches.length > 1 ? `${name} (${index + 1})` : name };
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
