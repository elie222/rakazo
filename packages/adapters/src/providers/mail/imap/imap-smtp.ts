import { checkServerIdentity } from "node:tls";
import { ClientError } from "@rakazo/core";
import nodemailer from "nodemailer";
import type { MailLogin } from "./imap-connection.js";
import { publicMailAddress } from "./imap-connection.js";

export async function smtpTransport(login: MailLogin) {
  try {
    const host = await publicMailAddress(login.host);
    return nodemailer.createTransport({
      host,
      port: 465,
      secure: true,
      auth: { user: login.username, pass: login.password },
      tls: {
        servername: login.host,
        rejectUnauthorized: true,
        checkServerIdentity: (_host, cert) => checkServerIdentity(login.host, cert),
      },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
      logger: false,
      debug: false,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
  } catch (error) {
    if (error instanceof ClientError) throw error;
    throw new ClientError("BAD_REQUEST", "Could not configure SMTP.");
  }
}
