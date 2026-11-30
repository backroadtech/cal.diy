import type { SendmailTransportOptions, SMTPTransportOptions } from "nodemailer";

import { getAdditionalEmailHeaders } from "./getAdditionalEmailHeaders";

function detectTransport(): SendmailTransportOptions | SMTPTransportOptions {
  if (process.env.RESEND_API_KEY) {
    const transport = {
      host: "smtp.resend.com",
      tls: {
        rejectUnauthorized: true,
      },
      secure: true,
      port: 465,
      auth: {
        user: "resend",
        pass: process.env.RESEND_API_KEY,
      },
    };

    return transport;
  }

  if (process.env.EMAIL_SERVER) {
    const url = new URL(process.env.EMAIL_SERVER);
    if (
      !["smtp:", "smtps:"].includes(url.protocol) ||
      !url.hostname ||
      url.search ||
      url.hash ||
      (url.pathname && url.pathname !== "/")
    ) {
      throw new Error("Invalid EMAIL_SERVER configuration");
    }

    const secure = url.protocol === "smtps:";
    const port = Number(url.port || (secure ? "465" : "587"));

    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("Invalid EMAIL_SERVER port");
    }

    return {
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port,
      secure,
      requireTLS: !secure,
      auth: url.username || url.password
        ? {
            user: decodeURIComponent(url.username),
            pass: decodeURIComponent(url.password),
          }
        : undefined,
      tls: {
        rejectUnauthorized: true,
      },
    };
  }

  if (process.env.EMAIL_SERVER_HOST) {
    const port = Number(process.env.EMAIL_SERVER_PORT || "587");
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("Invalid EMAIL_SERVER_PORT");
    }
    const auth =
      process.env.EMAIL_SERVER_USER && process.env.EMAIL_SERVER_PASSWORD
        ? {
            user: process.env.EMAIL_SERVER_USER,
            pass: process.env.EMAIL_SERVER_PASSWORD,
          }
        : undefined;

    const transport = {
      host: process.env.EMAIL_SERVER_HOST,
      port,
      auth,
      secure: port === 465,
      requireTLS: port !== 465,
      tls: {
        rejectUnauthorized: true,
      },
    };

    return transport;
  }

  return {
    sendmail: true,
    newline: "unix",
    path: "/usr/sbin/sendmail",
  };
}

export const serverConfig = {
  transport: {
    ...detectTransport(),
    disableFileAccess: true,
    disableUrlAccess: true,
  },
  from: process.env.EMAIL_FROM,
  headers: getAdditionalEmailHeaders()[process.env.EMAIL_SERVER_HOST || ""] || undefined,
};
