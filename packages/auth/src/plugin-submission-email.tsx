/** @jsxRuntime automatic */
import type { TransactionalEmail } from "@rakazo/adapter-kit";
import { Img, Link, Section, Text } from "react-email";
import { Button, emailText, FinePrint, linkStyle, message, withNodes } from "./email.js";
import { emailCopy, emailCopyAvailable } from "./email-copy/deployment-copy.js";

// Anyone can submit with any address, so the submitter's copy repeats nothing they typed.
export function pluginSubmissionReceivedEmail(
  email: string,
  locale = "en",
): Promise<TransactionalEmail> {
  const say = emailText(locale);
  return message(
    email,
    locale,
    say("We received your Rakazo plugin"),
    <>
      <Text>{say("Thanks for submitting a plugin to the Rakazo marketplace.")}</Text>
      <Text>{say("We review every submission and will email you when it's done.")}</Text>
      <FinePrint>{say("If you did not submit a plugin, ignore this email.")}</FinePrint>
    </>,
  );
}

/** A claim proves the claimant reads mail at the app's domain before anyone reviews it. */
export function integrationClaimConfirmEmail(
  email: string,
  url: string,
  locale = "en",
): Promise<TransactionalEmail> {
  const say = emailText(locale);
  return message(
    email,
    locale,
    say("Confirm your Rakazo page claim"),
    <>
      <Button href={url}>{say("Confirm claim")}</Button>
      <Text>
        {say("We review every claim once it's confirmed and will email you when it's done.")}
      </Text>
      <FinePrint>
        {say("This link expires in one day. If you did not claim a page, ignore this email.")}
      </FinePrint>
    </>,
  );
}

export function pluginSubmissionAdminEmail(
  to: string,
  submission: {
    name: string;
    source: string | null;
    endpoint?: string | null;
    claim?: string | null;
    email: string;
  },
  reviewUrl: string,
): Promise<TransactionalEmail> {
  return message(
    to,
    "en",
    submission.claim
      ? `New page claim: ${submission.name}`
      : `New plugin submission: ${submission.name}`,
    <>
      <Text>
        {submission.name} from {submission.email}
      </Text>
      <Text>{submission.source ?? submission.endpoint ?? submission.claim}</Text>
      <Button href={reviewUrl}>Review</Button>
    </>,
  );
}

export function pluginSubmissionReviewedEmail(
  submission: {
    email: string;
    name: string;
    status: "approved" | "rejected";
    reason: string | null;
    claim?: boolean;
    integrationUrl?: string;
    /** The page that previews as the plugin's congratulations card, its image, and site badges. */
    share?: {
      page: string;
      image: string;
      badges: readonly { image: string; link: string; alt: string }[];
    };
  },
  locale = "en",
): Promise<TransactionalEmail> {
  const say = emailText(locale);
  const approved = submission.status === "approved";
  const name = submission.name;
  if (
    approved &&
    !submission.claim &&
    submission.integrationUrl &&
    emailCopyAvailable("plugin-approved")
  ) {
    const copy = emailCopy("plugin-approved", locale);
    const share = submission.share;
    const post = share && copy("sharePost", { plugin_name: name });
    return message(
      submission.email,
      locale,
      copy("subject", { plugin_name: name }),
      <>
        <Text>{copy("thanks", { plugin_name: name })}</Text>
        {share && post ? (
          <Text>
            {withNodes(copy("share"), {
              x: (
                <Link
                  href={`https://x.com/intent/post?${new URLSearchParams({ text: post, url: share.page })}`}
                  style={linkStyle}
                >
                  X
                </Link>
              ),
              linkedin: (
                <Link
                  href={`https://www.linkedin.com/sharing/share-offsite/?${new URLSearchParams({ url: share.page })}`}
                  style={linkStyle}
                >
                  LinkedIn
                </Link>
              ),
            })}
          </Text>
        ) : null}
        <Text>{copy("about")}</Text>
        <Text>{copy("request")}</Text>
        <Text>{copy("placement")}</Text>
        <Text>{copy("promptIntro")}</Text>
        <Section style={{ padding: "0 16px" }}>
          <Text>
            {copy("prompt", {
              plugin_name: name,
              rakazo_integration_url: submission.integrationUrl,
            })}
          </Text>
        </Section>
        {share?.badges.length ? (
          <>
            <Text>{copy("badge")}</Text>
            <Section>
              {share.badges.map((badge) => (
                <Link key={badge.link} href={badge.link} style={{ marginRight: "12px" }}>
                  <Img
                    src={badge.image}
                    alt={badge.alt}
                    width="180"
                    height="54"
                    style={{ display: "inline-block" }}
                  />
                </Link>
              ))}
            </Section>
          </>
        ) : null}
      </>,
      undefined,
      share && { src: share.image, alt: copy("subject", { plugin_name: name }) },
    );
  }
  return message(
    submission.email,
    locale,
    submission.claim
      ? say("Your Rakazo page claim: {name}", { name })
      : approved
        ? say("{name} is in the Rakazo marketplace", { name })
        : say("Your Rakazo plugin submission: {name}", { name }),
    <>
      <Text>
        {submission.claim
          ? approved
            ? say("Your changes to the {name} page are approved.", { name })
            : say("We couldn't approve your changes to the {name} page.", { name })
          : approved
            ? say("{name} is now listed in the Rakazo plugin marketplace.", { name })
            : say("We couldn't list {name} in the Rakazo plugin marketplace.", { name })}
      </Text>
      {submission.reason ? <Text>{submission.reason}</Text> : null}
    </>,
  );
}
