import { describe, expect, it } from "vitest";

import {
  normalizeCustomerNotes,
  customerNotesFingerprint,
  MAX_CUSTOMER_NOTES_LENGTH,
} from "./customer-notes";

describe("BookingHQ customer notes", () => {
  it("accepts omitted notes", () => {
    expect(normalizeCustomerNotes(undefined)).toBeNull();
  });

  it("normalizes empty notes", () => {
    expect(normalizeCustomerNotes("")).toBeNull();
  });

  it("normalizes whitespace-only notes", () => {
    expect(normalizeCustomerNotes(" \n\t ")).toBeNull();
  });

  it("trims surrounding whitespace", () => {
    expect(normalizeCustomerNotes("  Consultation  "))
      .toBe("Consultation");
  });

  it("preserves internal whitespace and newlines", () => {
    expect(normalizeCustomerNotes("Line one\nLine two"))
      .toBe("Line one\nLine two");
  });

  it("accepts the maximum length", () => {
    const notes = "a".repeat(MAX_CUSTOMER_NOTES_LENGTH);
    expect(normalizeCustomerNotes(notes)).toBe(notes);
  });

  it("rejects excessive length", () => {
    expect(() => normalizeCustomerNotes("a".repeat(1001)))
      .toThrow("Invalid customer notes");
  });

  it("rejects excessive whitespace input", () => {
    expect(() => normalizeCustomerNotes(" ".repeat(1001)))
      .toThrow("Invalid customer notes");
  });

  it.each([null, 123, true, {}, [], ["notes"]])(
    "rejects non-string input",
    value => {
      expect(() => normalizeCustomerNotes(value))
        .toThrow("Invalid customer notes");
    }
  );

  it("rejects embedded null characters", () => {
    expect(() => normalizeCustomerNotes("test\u0000note"))
      .toThrow("Invalid customer notes");
  });

  it("rejects malformed Unicode", () => {
    expect(() => normalizeCustomerNotes("\ud800"))
      .toThrow("Invalid customer notes");
  });

  it("counts supplementary Unicode characters conservatively", () => {
    const emoji = "\u{1f642}";
    expect(normalizeCustomerNotes(emoji.repeat(500)))
      .toBe(emoji.repeat(500));
    expect(() => normalizeCustomerNotes(emoji.repeat(501)))
      .toThrow("Invalid customer notes");
  });

  it("rejects an isolated low surrogate", () => {
    expect(() => normalizeCustomerNotes("\udc00"))
      .toThrow("Invalid customer notes");
  });

  it("accepts valid multilingual text", () => {
    const notes = "Necesito informaci\u00f3n. \u4f60\u597d \u{1f642}";
    expect(normalizeCustomerNotes(notes)).toBe(notes);
  });

  it("stores markup as inert plain text", () => {
    const notes = "<script>alert(1)</script>";
    expect(normalizeCustomerNotes(notes)).toBe(notes);
  });

  it("preserves legacy fingerprints without notes", () => {
    expect(customerNotesFingerprint(null)).toEqual([]);
  });

  it("includes meaningful notes in the fingerprint", () => {
    expect(customerNotesFingerprint("Consultation"))
      .toEqual([
        "bookinghq-customer-notes-v1",
        "Consultation"
      ]);
  });

  it("distinguishes changed notes", () => {
    expect(customerNotesFingerprint("A"))
      .not.toEqual(customerNotesFingerprint("B"));
  });
});
