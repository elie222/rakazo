/**
 * Area codes in the numbering plan that are outside the US and Canada (the Caribbean and
 * Bermuda, where one-ring and premium scams cluster), or are not places: personal, carrier,
 * government and premium-rate codes.
 */
const REFUSED_AREA_CODES = new Set([
  "242",
  "246",
  "264",
  "268",
  "284",
  "345",
  "441",
  "473",
  "649",
  "658",
  "664",
  "721",
  "758",
  "767",
  "784",
  "809",
  "829",
  "849",
  "868",
  "869",
  "876",
  "456",
  "500",
  "521",
  "522",
  "523",
  "524",
  "525",
  "526",
  "527",
  "528",
  "529",
  "533",
  "544",
  "566",
  "577",
  "588",
  "600",
  "622",
  "700",
  "710",
  "900",
]);

/**
 * The number a bot may call, as E.164, or why not. Calls stay within the North American
 * numbering plan (the US and Canada), and never reach emergency, N11 service or premium-rate
 * numbers. The telephony account's own geographic permissions are the operator's backstop.
 */
export function callableNumber(input: string): { number: string } | { error: string } {
  // Contact apps wrap a copied number in invisible direction marks.
  const trimmed = input.replace(/\p{Cf}/gu, "").trim();
  if (/[^\d\s()+.\p{Dash}]/u.test(trimmed))
    return { error: "Give the phone number as digits only." };
  let digits = trimmed.replace(/\D/g, "");
  if (trimmed.startsWith("+") && !digits.startsWith("1")) {
    return { error: "Only US and Canadian numbers can be called." };
  }
  if (digits.length === 10) digits = `1${digits}`;
  if (digits.length !== 11 || !digits.startsWith("1")) {
    return { error: "That is not a full US or Canadian phone number with its area code." };
  }
  const area = digits.slice(1, 4);
  const exchange = digits.slice(4, 7);
  if (!/^[2-9]/.test(area) || !/^[2-9]/.test(exchange)) {
    return { error: "That is not a valid US or Canadian phone number." };
  }
  if (/^[2-9]11$/.test(area) || /^[2-9]11$/.test(exchange)) {
    return { error: "Emergency and N11 service numbers cannot be called." };
  }
  if (REFUSED_AREA_CODES.has(area) || exchange === "976") {
    return { error: "Only ordinary US and Canadian numbers can be called." };
  }
  return { number: `+${digits}` };
}

/** "+18005551234" as "(800) 555-1234", for cards and the call agent's briefing. */
export function displayPhoneNumber(e164: string): string {
  const match = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return match ? `(${match[1]}) ${match[2]}-${match[3]}` : e164;
}
