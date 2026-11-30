import { readFileSync } from "node:fs";
import Handlebars from "handlebars";
import type { SendVerificationRequestParams } from "next-auth/providers/email";
import nodemailer from "nodemailer";
import path from "node:path";

import { APP_NAME, WEBAPP_URL } from "@calcom/lib/constants";
import { serverConfig } from "@calcom/lib/serverConfig";

const transporter = nodemailer.createTransport(serverConfig.transport);

const sendVerificationRequest = async ({
  identifier,
  url,
}: Pick<SendVerificationRequestParams, "identifier" | "url">) => {
  const emailsDir = path.resolve(process.cwd(), "..", "..", "packages/emails", "templates");
  const originalUrl = new URL(url);
  const webappUrl = new URL(process.env.NEXTAUTH_URL || WEBAPP_URL);
  if (originalUrl.origin !== webappUrl.origin) {
    url = url.replace(originalUrl.origin, webappUrl.origin);
  }
  const emailFile = readFileSync(path.join(emailsDir, "confirm-email.html"), {
    encoding: "utf8",
  });
  const emailTemplate = Handlebars.compile(emailFile);
  const from = serverConfig.from;
  if (!from?.trim()) {
    throw new Error("EMAIL_FROM must be configured");
  }

  const result = await transporter.sendMail({
    from,
    to: identifier,
    subject: `Your sign-in link for ${APP_NAME}`,
    html: emailTemplate({
      base_url: WEBAPP_URL,
      signin_url: url,
      email: identifier,
    }),
  });

  const config = serverConfig.transport;
  const isSendmail = "sendmail" in config && config.sendmail === true;

  if (isSendmail) {
    if (
      !result.messageId ||
      result.response !== "Messages queued for delivery"
    ) {
      throw new Error("Verification email was not queued");
    }
  } else {
    if (
      !Array.isArray(result.accepted) ||
      result.accepted.length !== 1 ||
      (result.rejected?.length ?? 0) > 0 ||
      (result.pending?.length ?? 0) > 0
    ) {
      throw new Error("Verification email recipient was not accepted");
    }
  }
};

export default sendVerificationRequest;
