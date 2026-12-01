import {
  createHash,
  createHmac,
  randomBytes,
} from "node:crypto";

const TOKEN_PATTERN = /^[a-f0-9]{64}$/;
const REQUEST_KEY_PATTERN = /^[a-f0-9]{64}$/;
const DAY = 86_400_000;

export class GuestCredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuestCredentialError";
  }
}

export function generateGuestToken(): string {
  return randomBytes(32).toString("hex");
}

export function validGuestToken(
  value: unknown
): value is string {
  return typeof value === "string" &&
    TOKEN_PATTERN.test(value);
}

export function hashGuestToken(
  token: string
): string {
  if (!validGuestToken(token)) {
    throw new GuestCredentialError(
      "Invalid management credential"
    );
  }

  return createHash("sha256")
    .update(token, "utf8")
    .digest("hex");
}

export function deriveGuestToken(
  secret: string,
  teamId: number,
  eventTypeId: number,
  bookingUid: string,
  requestKey: string
): string {
  if (
    !validGuestToken(secret) ||
    !Number.isSafeInteger(teamId) ||
    teamId < 1 ||
    teamId > 2147483647 ||
    !Number.isSafeInteger(eventTypeId) ||
    eventTypeId < 1 ||
    eventTypeId > 2147483647 ||
    typeof bookingUid !== "string" ||
    !/^[a-f0-9-]{36}$/.test(bookingUid) ||
    typeof requestKey !== "string" ||
    !REQUEST_KEY_PATTERN.test(requestKey)
  ) {
    throw new GuestCredentialError(
      "Invalid credential derivation input"
    );
  }

  return createHmac(
    "sha256",
    Buffer.from(secret, "hex")
  )
    .update(JSON.stringify([
      "bookinghq-guest-v1",
      teamId,
      eventTypeId,
      bookingUid,
      requestKey,
    ]))
    .digest("hex");
}

export function guestCredentialExpiry(
  appointmentEnd: number,
  now: number
): Date {
  if (
    !Number.isSafeInteger(appointmentEnd) ||
    !Number.isSafeInteger(now) ||
    appointmentEnd <= now ||
    appointmentEnd - now > 367 * DAY ||
    Math.abs(now) > 8.64e15
  ) {
    throw new GuestCredentialError(
      "Invalid credential expiration"
    );
  }

  const expiry = new Date(
    appointmentEnd + 7 * DAY
  );

  if (!Number.isFinite(expiry.getTime())) {
    throw new GuestCredentialError(
      "Invalid credential expiration"
    );
  }

  return expiry;
}
