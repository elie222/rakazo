/** Both clients must keep exactly one visible copy after every step, including a replay. */
export const sendRaces = [
  { name: "receipt before echo", events: ["receipt", "echo"] },
  { name: "echo before receipt", events: ["echo", "receipt"] },
  { name: "echo replayed before receipt", events: ["echo", "echo", "receipt"] },
] as const;
