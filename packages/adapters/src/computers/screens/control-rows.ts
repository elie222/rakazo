export function controlRows(tree: string) {
  return tree.split("\n").flatMap((line) => {
    const row = line.match(/^\s*- \[(\d+)\] (\S+)(.*)$/);
    if (!row) return [];
    const [, number, role, rest] = row;
    // Editable values are user content. Only the description after the value names the field.
    const field = /^(AXComboBox|AXTextField|AXSearchField|AXCheckBox)$/.test(role!);
    const raw = rest?.trimStart();
    const quoted = field ? raw?.replace(/^=\s*"(?:[^"\\]|\\.)*"\s+/, "") : raw;
    let label: string | undefined;
    // macOS exposes some controls by accessibility description instead of title.
    if ((role === "AXButton" || field) && quoted?.startsWith("(")) {
      label = quoted.match(/^\(([^()[\]]+)\)(?=\s*\[|$)/)?.[1];
    } else if (quoted?.startsWith('"')) {
      const literal = quoted.match(/^"(?:[^"\\]|\\.)*"(?=\s|$)/)?.[0];
      if (!literal) return [];
      try {
        label = JSON.parse(literal) as string;
      } catch {
        return [];
      }
    }
    return [{ element: Number(number), role: role!.replace(/^AX/, ""), label }];
  });
}
