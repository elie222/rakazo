export function markOnce(name: string) {
  if (performance.getEntriesByName(name).length === 0) performance.mark(name);
}

export function markAfterPaint(name: string) {
  if (performance.getEntriesByName(name).length > 0) return;
  const frame = requestAnimationFrame(() => {
    requestAnimationFrame(() => markOnce(name));
  });
  return () => cancelAnimationFrame(frame);
}
