export interface ChecklistItem {
  id: string;
  label: string;
  checked: boolean;
}

export interface StatefulFormField {
  id: string;
  label: string;
  kind: "text" | "number" | "slider" | "date" | "choice";
  required?: boolean;
  min?: number;
  max?: number;
  maxLength?: number;
  options?: readonly string[];
}

export interface MapPin {
  id: string;
  label: string;
  lat: number;
  lng: number;
}

export interface MapBounds {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
  centerLat: number;
  centerLng: number;
}

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Toggle a single checklist item by ID without mutating the input array.
 */
export function toggleChecklistItem(
  items: readonly ChecklistItem[],
  itemId: string,
): ChecklistItem[] {
  return items.map((item) => (item.id === itemId ? { ...item, checked: !item.checked } : item));
}

/**
 * Validate structured form block submission values against their field definitions.
 */
export function validateFormSubmission(
  fields: readonly StatefulFormField[],
  values: Readonly<Record<string, string | number | undefined>>,
):
  | { ok: true; values: Record<string, string | number> }
  | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const cleaned: Record<string, string | number> = {};

  for (const field of fields) {
    const raw = values[field.id];
    const missing = raw === undefined || (typeof raw === "string" && raw.trim() === "");
    if (missing) {
      if (field.required) errors[field.id] = `${field.label} is required.`;
      continue;
    }

    if (field.kind === "number" || field.kind === "slider") {
      const num = typeof raw === "number" ? raw : Number(raw);
      if (!Number.isFinite(num)) {
        errors[field.id] = `${field.label} must be a number.`;
        continue;
      }
      if (field.min !== undefined && num < field.min) {
        errors[field.id] = `${field.label} must be at least ${field.min}.`;
        continue;
      }
      if (field.max !== undefined && num > field.max) {
        errors[field.id] = `${field.label} must be at most ${field.max}.`;
        continue;
      }
      cleaned[field.id] = num;
      continue;
    }

    const text = String(raw).trim();
    if (field.kind === "date") {
      if (!ISO_DATE_PATTERN.test(text)) {
        errors[field.id] = `${field.label} must be a YYYY-MM-DD date.`;
        continue;
      }
    } else if (field.kind === "choice") {
      if (field.options && !field.options.includes(text)) {
        errors[field.id] = `${field.label} must match one of the available options.`;
        continue;
      }
    } else if (field.maxLength !== undefined && text.length > field.maxLength) {
      errors[field.id] = `${field.label} must be at most ${field.maxLength} characters.`;
      continue;
    }
    cleaned[field.id] = text;
  }

  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, values: cleaned };
}

/**
 * Compute bounding box and midpoint for valid map pins.
 * Returns null if no valid latitude/longitude pins are present.
 */
export function computeMapBounds(pins: readonly MapPin[]): MapBounds | null {
  const valid = pins.filter(
    (pin) =>
      Number.isFinite(pin.lat) &&
      Number.isFinite(pin.lng) &&
      pin.lat >= -90 &&
      pin.lat <= 90 &&
      pin.lng >= -180 &&
      pin.lng <= 180,
  );
  if (valid.length === 0) return null;

  let minLat = valid[0]!.lat;
  let maxLat = valid[0]!.lat;
  let minLng = valid[0]!.lng;
  let maxLng = valid[0]!.lng;
  for (const pin of valid.slice(1)) {
    if (pin.lat < minLat) minLat = pin.lat;
    if (pin.lat > maxLat) maxLat = pin.lat;
    if (pin.lng < minLng) minLng = pin.lng;
    if (pin.lng > maxLng) maxLng = pin.lng;
  }
  return {
    minLat,
    maxLat,
    minLng,
    maxLng,
    centerLat: (minLat + maxLat) / 2,
    centerLng: (minLng + maxLng) / 2,
  };
}
