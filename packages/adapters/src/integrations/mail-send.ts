/** Send tool names shared by mail providers. Each provider keeps its own host list. */
export const MAIL_SEND_TOOL = /^(send_message|send_mail|send_email|reply|reply_all|reply_message)$/;

export function mailEndpointHost(endpoint: string | null | undefined): string {
  if (!endpoint || !URL.canParse(endpoint)) return "";
  return new URL(endpoint).host;
}
