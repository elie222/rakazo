/** @jsxRuntime automatic */
import type { TransactionalEmail } from "@rakazo/adapter-kit";
import { MODEL_SUBSCRIPTION_NAMES } from "@rakazo/core";
import { Link, Text } from "react-email";
import { Button, emailText, greeting, linkStyle, message } from "./email.js";
import { emailCopy } from "./email-copy/deployment-copy.js";

/** Opens the connect step, through sign-in when the browser has no session. */
export function modelConnectionUrl(webOrigin: string): string {
  const url = new URL("/sign-in", webOrigin);
  url.searchParams.set("next", "/onboarding/model");
  return url.href;
}

// compat-shim(after v0.18.0): plan starts now queue the model-credit mail; this one only fills
// jobs the previous release queued.
export function modelConnectionEmail(
  user: { email: string; name: string },
  links: { webOrigin: string; unsubscribeUrl: string },
  locale = "en",
): Promise<TransactionalEmail> {
  const say = emailText(locale);
  const copy = emailCopy("model-connection", locale);
  const subscriptions = new Intl.ListFormat(locale, { type: "disjunction" }).format(
    MODEL_SUBSCRIPTION_NAMES,
  );
  return message(
    user.email,
    locale,
    copy("subject"),
    <>
      <Text>{greeting(say, user.name)}</Text>
      <Text>{copy("intro")}</Text>
      <Text>{copy("connect", { subscriptions })}</Text>
      <Button href={modelConnectionUrl(links.webOrigin)}>{copy("button")}</Button>
    </>,
    links.unsubscribeUrl,
  );
}

/** Sent with the one-time model credit: chat now, or connect a model of their own. */
export function modelCreditEmail(
  user: { email: string; name: string },
  links: { webOrigin: string; unsubscribeUrl: string },
  locale = "en",
): Promise<TransactionalEmail> {
  const say = emailText(locale);
  const copy = emailCopy("model-credit", locale);
  return message(
    user.email,
    locale,
    copy("subject"),
    <>
      <Text>{greeting(say, user.name)}</Text>
      <Text>{copy("intro")}</Text>
      <Button href={new URL("/app", links.webOrigin).href}>{copy("button")}</Button>
      <Text>
        <Link href={modelConnectionUrl(links.webOrigin)} style={linkStyle}>
          {copy("connect")}
        </Link>
      </Text>
    </>,
    links.unsubscribeUrl,
  );
}
