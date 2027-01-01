/** @jsxRuntime automatic */
import type { TransactionalEmail } from "@rakazo/adapter-kit";
import { Button, emailText, greeting, linkStyle, message } from "./email.js";
import { emailCopy } from "./email-copy/deployment-copy.js";
import { Link, Text } from "./email-elements.js";

/** Opens the connect step, through sign-in when the browser has no session. */
function modelConnectionUrl(webOrigin: string): string {
  const url = new URL("/sign-in", webOrigin);
  url.searchParams.set("next", "/onboarding/model");
  return url.href;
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
