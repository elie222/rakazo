export function afterReplySent(current: { text: string }, sent: { text: string }) {
  return current === sent ? { text: "" } : current;
}
