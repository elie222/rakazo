import { speechRatePreference } from "@rakazo/core";
import { createStoredPreference } from "../preferences/stored-preference";

export const speechRate = createStoredPreference(speechRatePreference);
