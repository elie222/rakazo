import type { ComponentProps } from "react";
import { createElement } from "react";
import type * as ReactEmail from "react-email";

type Library = typeof ReactEmail;

let library: Library | undefined;

/** Loads react-email, and React's server renderer with it, for the first email instead of at startup. */
export async function loadEmailLibrary(): Promise<Library> {
  library ??= await import("react-email");
  return library;
}

function loaded(): Library {
  if (!library) throw new Error("Render emails through message(), which loads react-email.");
  return library;
}

// Emails build their content before message() loads the library, so these look it up on render.
export const EmailButton = (props: ComponentProps<Library["Button"]>) =>
  createElement(loaded().Button, props);
export const Img = (props: ComponentProps<Library["Img"]>) => createElement(loaded().Img, props);
export const Link = (props: ComponentProps<Library["Link"]>) => createElement(loaded().Link, props);
export const Section = (props: ComponentProps<Library["Section"]>) =>
  createElement(loaded().Section, props);
export const Text = (props: ComponentProps<Library["Text"]>) => createElement(loaded().Text, props);
