import { TwilioTelephonyProvider } from "./twilio-telephony.js";

export function configuredTwilioTelephony(source: NodeJS.ProcessEnv) {
  const accountId = source.TELEPHONY_ACCOUNT_ID?.trim();
  const apiKey = source.TELEPHONY_API_KEY?.trim();
  const apiSecret = source.TELEPHONY_API_SECRET?.trim();
  const webhookSecret = source.TELEPHONY_WEBHOOK_SECRET?.trim();
  if (!accountId?.startsWith("AC") || !apiKey?.startsWith("SK") || !apiSecret || !webhookSecret) {
    throw new Error(
      "The telephony provider needs an account ID, API key, API secret, and webhook secret",
    );
  }
  return new TwilioTelephonyProvider({ accountId, apiKey, apiSecret, webhookSecret });
}
