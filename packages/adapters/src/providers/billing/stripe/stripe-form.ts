/** Stripe's bracketed form encoding: `line_items[0][price]=...`. Undefined values are omitted. */
export function encodeStripeForm(params: Record<string, unknown>): string {
  const form = new URLSearchParams();
  const append = (key: string, value: unknown) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
      for (const [i, entry] of value.entries()) append(`${key}[${i}]`, entry);
    } else if (typeof value === "object")
      for (const [k, v] of Object.entries(value)) append(`${key}[${k}]`, v);
    else form.append(key, String(value));
  };
  for (const [key, value] of Object.entries(params)) append(key, value);
  return form.toString();
}
