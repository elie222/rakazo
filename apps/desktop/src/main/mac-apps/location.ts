import { LocationFix, LocationOperation } from "@rakazo/contracts";
import { t } from "../i18n.js";
import type { MacAppHandler } from "./mac-apps.js";
import { helperFailure } from "./mac-apps.js";

const UNAVAILABLE = { status: "unavailable" } as const;

/** Only a fix from now answers "where am I": an old one is somewhere the person has left. */
const MAX_FIX_AGE_MS = 10 * 60_000;
const MAX_CLOCK_SKEW_MS = 60_000;
const isFresh = ({ capturedAt }: LocationFix) => {
  const age = Date.now() - Date.parse(capturedAt);
  return age <= MAX_FIX_AGE_MS && age >= -MAX_CLOCK_SKEW_MS;
};

/** The Mac's current position from Location Services, read only once the person shares it. */
export const locationHandler: MacAppHandler = {
  async prepare(operation, { helper, confirm }) {
    if (!LocationOperation.safeParse(operation).success) return UNAVAILABLE;
    const access = await helper("access");
    if (!access.ok) return helperFailure(access);
    if (!(await confirm({ title: t("Share your location?"), detail: "", action: t("Share") })))
      return { status: "cancelled" };
    return {
      perform: async () => {
        const answer = await helper("current");
        if (!answer.ok) return helperFailure(answer);
        const fix = LocationFix.safeParse(answer.data);
        if (!fix.success || !isFresh(fix.data)) return UNAVAILABLE;
        const { latitude, longitude, ...rest } = fix.data;
        return {
          status: "ok",
          data: {
            ...rest,
            latitude: Number(latitude.toFixed(3)),
            longitude: Number(longitude.toFixed(3)),
          },
        };
      },
    };
  },
};
