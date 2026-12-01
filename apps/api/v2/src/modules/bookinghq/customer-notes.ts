export const MAX_CUSTOMER_NOTES_LENGTH = 1000;

/**
 * Customer notes are optional plain text.
 * Undefined and whitespace-only values normalize to null.
 * Never include note contents in validation errors or logs.
 */
export function normalizeCustomerNotes(
  value: unknown
): string | null {
  if (value === undefined) return null;

  if (
    typeof value !== "string" ||
    value.length > MAX_CUSTOMER_NOTES_LENGTH ||
    value.includes("\u0000")
  ) {
    throw new Error("Invalid customer notes");
  }

  // Reject malformed Unicode rather than silently replacing it
  // during UTF-8 encoding or PostgreSQL persistence.
  for (const character of value) {
    const code = character.codePointAt(0)!;

    if (code >= 0xd800 && code <= 0xdfff) {
      throw new Error("Invalid customer notes");
    }
  }

  return value.trim() || null;
}

/**
 * Preserve the original request fingerprint when no
 * meaningful notes are supplied.
 */
export function customerNotesFingerprint(
  notes: string | null
): string[] {
  return notes === null
    ? []
    : ["bookinghq-customer-notes-v1", notes];
}
