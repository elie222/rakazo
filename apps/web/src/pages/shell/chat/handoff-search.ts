import { createContext } from "react";

// Browser Find needs text mounted even before the user starts a search.
export const SearchClosedHandoffs = createContext<boolean | "browser">(false);
