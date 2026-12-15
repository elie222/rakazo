import { ClientError } from "@rakazo/core";
import { safePath } from "./plugin-source.js";

export type SkillSourceRequest = {
  url: string;
  subdir?: string;
  redirectOrigin?: string;
};

export function skillFolder(segments: string[]) {
  try {
    return segments.length
      ? safePath(
          segments
            .map((segment) => {
              const decoded = decodeURIComponent(segment);
              if (decoded.includes("/")) throw new Error("Invalid folder segment");
              return decoded;
            })
            .join("/"),
        )
      : undefined;
  } catch {
    throw new ClientError(
      "BAD_REQUEST",
      "Choose a valid folder without encoded separators or unsafe path segments.",
    );
  }
}
