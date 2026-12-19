export type TerminalStep = { id: string; action: "open" | "read" | "send" | "close" };

// A fresh tmux server per lease: never attach to a bot-selected process or source its config.
// A dropped browser cannot leave a login shell running past the lease.
export function terminalCommand({ id, action }: TerminalStep, hasInput = true) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid terminal id");
  const tm = `tmux -f /dev/null -L user-${id}`;
  if (action === "close") return `${tm} kill-server 2>/dev/null || ! ${tm} has-session 2>/dev/null`;
  const steps = ["set -e"];
  if (action === "open")
    steps.push(
      `${tm} new-session -d -x 120 -y 32 -s login 'exec env HISTFILE=/dev/null HISTSIZE=0 timeout -k 2 570 bash --noprofile --norc -i'`,
    );
  if (action === "send" && hasInput)
    steps.push(
      `${tm} load-buffer -b input -`,
      `${tm} paste-buffer -d -b input -t login`,
      `${tm} send-keys -t login Enter`,
    );
  if (action === "send" && !hasInput) steps.push(`${tm} send-keys -t login Enter`);
  if (action !== "read") steps.push("sleep 0.2");
  steps.push(`${tm} capture-pane -p -J -S -80 -t login`);
  return steps.join("\n");
}
