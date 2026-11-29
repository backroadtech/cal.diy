/** Synthetic test data only. Never use for production credentials. */
let sequence = 0;

function nextId(): number {
  sequence += 1;
  return sequence;
}

export const fixtureData = {
  number: nextId,
  uuid: () =>
    `00000000-0000-4000-8000-${nextId().toString(16).padStart(12, "0")}`,
  name: () => `Test User ${nextId()}`,
  email: () => `fixture${nextId()}@example.com`,
  username: () => `fixture-user-${nextId()}`,
  password: () => `test-password-${nextId()}`,
  url: () => `https://example.com/meeting/${nextId()}`,
  slug: () => `test-event-${nextId()}`,
  sentence: () => `Test event ${nextId()}.`,
  paragraph: () => `Synthetic test description ${nextId()}.`,
  words: () => `Test event ${nextId()}`,
  timeZone: () => "UTC",
  locale: () => "en",
  city: () => "Test City",
  streetAddress: () => "123 Example Street, Test City",
  futureDate: () =>
    new Date(Date.now() + 86400000 + nextId() * 60000),
  dateTime: () => new Date("2020-01-01T12:00:00.000Z"),
  arrayElement: <T>(values: readonly T[]): T => {
    if (values.length === 0) {
      throw new Error("Cannot select from an empty fixture array");
    }
    return values[(nextId() - 1) % values.length]!;
  },
};
