require("ts-node").register({
  transpileOnly: true,
  skipProject: true,
  compilerOptions: {
    module: "CommonJS",
    moduleResolution: "Node",
    target: "ES2022",
    esModuleInterop: true
  }
});

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

const { PrismaClient } = require(
  "/workspace/packages/prisma/generated/prisma/client.ts"
);

const { PrismaPg } = require("@prisma/adapter-pg");

const {
  createBookingInTransaction: create
} = require(
  "/workspace/apps/api/v2/src/modules/bookinghq/booking-creation.service.ts"
);

const url = new URL(process.env.DATABASE_URL);

assert.equal(url.hostname, "bookinghq-postgres");
assert.equal(url.pathname, "/bookinghq_dev");

url.pathname = "/bookinghq_creation_856a";

const prisma = new PrismaClient({
  adapter: new PrismaPg({
    connectionString: url.toString()
  })
});

const now = Date.parse("2026-12-01T12:00:00Z");
const start = Date.parse("2026-12-02T16:00:00Z");

let passed = 0;

function request(overrides = {}) {
  return {
    teamId: 1,
    eventTypeId: 4,
    start,
    requestKey: randomUUID(),
    name: "Synthetic Customer",
    email: "customer@example.invalid",
    timeZone: "America/Chicago",
    ...overrides
  };
}

async function book(input, rollback = false) {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`
      SET LOCAL lock_timeout = '5s'
    `;

    await tx.$executeRaw`
      SET LOCAL statement_timeout = '10s'
    `;

    const result = await create(tx, input, now);

    if (rollback) {
      throw new Error("FORCED_ROLLBACK");
    }

    return result;
  }, {
    isolationLevel: "ReadCommitted",
    maxWait: 10000,
    timeout: 20000
  });
}

async function test(name, action) {
  await action();
  passed++;
  console.log("PASS:", name);
}

async function main() {
  const identity = await prisma.$queryRaw`
    SELECT current_database()::text AS name
  `;

  assert.equal(
    identity[0].name,
    "bookinghq_creation_856a"
  );

  let first;
  let second;

  const firstRequest = request();

  await test("Booking persists with first-priority representative", async () => {
    first = await book(firstRequest);
    assert.equal(first.hostUserId, 1);
    assert.equal(first.replayed, false);
    assert.equal(first.end - first.start, 1800000);

    const rows = await prisma.$queryRaw`
      SELECT
        b.uid,
        b."userId",
        a.name,
        a.email
      FROM "Booking" b
      JOIN "Attendee" a
        ON a."bookingId" = b.id
      WHERE b.uid = ${first.uid}
    `;

    assert.equal(rows.length, 1);
    assert.equal(rows[0].userId, 1);
    assert.equal(rows[0].name, "Synthetic Customer");
    assert.equal(rows[0].email, firstRequest.email);
  });

  await test("Same request replays without another appointment", async () => {
    const replay = await book(firstRequest);

    assert.equal(replay.uid, first.uid);
    assert.equal(replay.replayed, true);
  });

  await test("Changed payload with same request key rejected", async () => {
    await assert.rejects(
      () => book({
        ...firstRequest,
        name: "Changed Customer"
      }),
      error => error.status === 409
    );
  });

  await test("Occupied first priority triggers second-host fallback", async () => {
    second = await book(request());
    assert.equal(second.hostUserId, 2);
  });

  await test("Fully occupied slot rejected", async () => {
    await assert.rejects(
      () => book(request()),
      error => error.status === 409
    );
  });

  await test("Solo account selects its own representative", async () => {
    const result = await book(request({
      teamId: 2,
      eventTypeId: 5
    }));

    assert.equal(result.hostUserId, 3);
  });

  await test("Cross-business event mismatch rejected", async () => {
    await assert.rejects(
      () => book(request({ eventTypeId: 5 })),
      error => error.status === 404
    );
  });

  await test("Off-grid appointment rejected", async () => {
    await assert.rejects(
      () => book(request({
        start: start + 60000
      })),
      error => error.status === 400
    );
  });

  await test("Real customer email rejected by development gate", async () => {
    await assert.rejects(
      () => book(request({
        email: "customer@example.com"
      })),
      error => error.status === 400
    );
  });

  await test("Concurrent requests assign two distinct hosts", async () => {
    const at = start + 3600000;

    const results = await Promise.allSettled([
      book(request({ start: at })),
      book(request({ start: at })),
      book(request({ start: at }))
    ]);

    const success = results.filter(
      x => x.status === "fulfilled"
    );

    const failure = results.filter(
      x => x.status === "rejected"
    );

    assert.equal(success.length, 2);
    assert.equal(failure.length, 1);
    assert.equal(failure[0].reason.status, 409);

    assert.deepEqual(
      success.map(x => x.value.hostUserId).sort(),
      [1, 2]
    );
  });

  await test("Concurrent duplicate submissions create one appointment", async () => {
    const input = request({
      start: start + 7200000
    });

    const results = await Promise.all([
      book(input),
      book(input),
      book(input)
    ]);

    assert.equal(
      new Set(results.map(x => x.uid)).size,
      1
    );

    assert.equal(
      results.filter(x => !x.replayed).length,
      1
    );
  });

  await test("Forced rollback removes booking and attendee together", async () => {
    const input = request({
      start: start + 10800000
    });

    const before = await prisma.$queryRaw`
      SELECT
        (SELECT COUNT(*)::int FROM "Booking") AS bookings,
        (SELECT COUNT(*)::int FROM "Attendee") AS attendees
    `;

    await assert.rejects(
      () => book(input, true),
      /FORCED_ROLLBACK/
    );

    const after = await prisma.$queryRaw`
      SELECT
        (SELECT COUNT(*)::int FROM "Booking") AS bookings,
        (SELECT COUNT(*)::int FROM "Attendee") AS attendees
    `;

    assert.deepEqual(after, before);

    const retry = await book(input);

    assert.equal(retry.replayed, false);
    assert.equal(retry.hostUserId, 1);
  });

  await test("Cancellation releases capacity for another request", async () => {
    await prisma.$executeRaw`
      UPDATE "Booking"
      SET status = 'cancelled'
      WHERE uid = ${first.uid}
    `;

    const result = await book(request());

    assert.equal(result.hostUserId, 1);
  });

  await test("Cancelled request cannot be silently replayed", async () => {
    await assert.rejects(
      () => book(firstRequest),
      error => error.status === 409
    );
  });

  await test("No committed buffered host overlaps exist", async () => {
    const result = await prisma.$queryRaw`
      SELECT COUNT(*)::int AS conflicts
      FROM "Booking" a
      JOIN "Booking" b
        ON a.id < b.id
        AND a."userId" = b."userId"
      WHERE a.status IN (
        'accepted', 'pending', 'awaiting_host'
      )
      AND b.status IN (
        'accepted', 'pending', 'awaiting_host'
      )
      AND tsrange(
        a."startTime" -
          a."bookingHQBeforeBufferMinutes" * INTERVAL '1 minute',
        a."endTime" +
          a."bookingHQAfterBufferMinutes" * INTERVAL '1 minute',
        '[)'
      ) && tsrange(
        b."startTime" -
          b."bookingHQBeforeBufferMinutes" * INTERVAL '1 minute',
        b."endTime" +
          b."bookingHQAfterBufferMinutes" * INTERVAL '1 minute',
        '[)'
      )
    `;

    assert.equal(result[0].conflicts, 0);
  });

  await test("Created booking and attendee inventory reconciles", async () => {
    const result = await prisma.$queryRaw`
      SELECT
        COUNT(DISTINCT b.id)::int AS bookings,
        COUNT(a.id)::int AS attendees,
        COUNT(DISTINCT b.id) FILTER (
          WHERE b.status = 'accepted'
        )::int AS active
      FROM "Booking" b
      LEFT JOIN "Attendee" a
        ON a."bookingId" = b.id
      WHERE b."idempotencyKey" LIKE 'bookinghq:%'
    `;

    assert.deepEqual(result[0], {
      bookings: 8,
      attendees: 8,
      active: 7
    });
  });

  assert.equal(passed, 16);
  console.log(`ATOMIC BOOKING CREATION: ${passed}/16 PASSED`);
}

main()
  .catch(error => {
    console.error(
      "Booking creation verification failed:",
      error.name,
      error.code || "NO_CODE",
      error.message
    );

    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
