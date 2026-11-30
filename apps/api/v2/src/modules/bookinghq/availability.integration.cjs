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

const { evaluateAvailability: evaluate } = require(
  "/workspace/apps/api/v2/src/modules/bookinghq/availability.repository.ts"
);

const url = new URL(process.env.DATABASE_URL);

assert.equal(url.hostname, "bookinghq-postgres");
assert.equal(url.pathname, "/bookinghq_dev");

const prisma = new PrismaClient({
  adapter: new PrismaPg({
    connectionString: url.toString()
  })
});

const now = Date.parse("2026-12-01T12:00:00Z");
const start = Date.parse("2026-12-01T15:00:00Z");

let passed = 0;

async function test(name, operation) {
  await operation();
  passed++;
  console.log("PASS:", name);
}

async function snapshot(db) {
  const rows = await db.$queryRaw`
    SELECT
      (SELECT COUNT(*)::int
       FROM "BookingHQTimeOff") AS timeoff,
      (SELECT COUNT(*)::int
       FROM "BookingHQAdminAudit") AS audit,
      (SELECT COUNT(*)::int
       FROM "BookingHQIdempotency") AS idempotency,
      (SELECT COUNT(*)::int FROM "Booking"
       WHERE status IN (
         'accepted', 'pending', 'awaiting_host'
       )) AS active,
      (SELECT COUNT(*)::int FROM "Booking") AS bookings
  `;

  const policies = await db.$queryRaw`
    SELECT "eventTypeId", mode::text, version
    FROM "BookingHQEventPolicy"
    ORDER BY "eventTypeId"
  `;

  const members = await db.$queryRaw`
    SELECT "teamId", "userId", active,
           "excludedFromDistribution"
    FROM "BookingHQMembership"
    ORDER BY "teamId", "userId"
  `;

  const priorities = await db.$queryRaw`
    SELECT "eventTypeId", "teamId", "userId", rank
    FROM "BookingHQPriority"
    ORDER BY "eventTypeId", rank
  `;

  return { counts: rows[0], policies, members, priorities };
}

async function main() {
  await prisma.$connect();

  const before = await snapshot(prisma);

  assert.equal(before.counts.active, 0);
  assert.equal(before.counts.audit, 0);
  assert.equal(before.counts.idempotency, 0);
  assert.equal(before.counts.timeoff, 0);

  assert.deepEqual(
    before.policies.map(x => [x.eventTypeId, x.version]),
    [[4, 1], [5, 1]]
  );

  const rollback = new Error("EXPECTED_TEST_ROLLBACK");

  try {
    await prisma.$transaction(async tx => {
      const team = (at = start) =>
        evaluate(tx, 1, 4, at, now);

      const solo = () =>
        evaluate(tx, 2, 5, start, now);

      await test("Persisted priority selects first representative", async () => {
        const result = await team();
        assert.equal(result.hostUserId, 1);
        assert.equal(result.policyVersion, 1);
        assert.equal(result.end - result.start, 1800000);
      });

      await test("Persisted solo configuration selects its own host", async () => {
        assert.equal((await solo()).hostUserId, 3);
      });

      await test("Cross-business event configuration is inaccessible", async () => {
        await assert.rejects(
          () => evaluate(tx, 1, 5, start, now),
          error => error.status === 404
        );
      });

      await test("Outside working hours returns no host", async () => {
        const result = await team(
          Date.parse("2026-12-01T23:00:00Z")
        );

        assert.equal(result.hostUserId, null);
        assert.ok(result.evaluated.every(
          x => x.blocker === "WORKING_HOURS"
        ));
      });

      await test("Persisted minimum notice blocks early appointments", async () => {
        const result = await team(now + 30 * 60000);
        assert.equal(result.hostUserId, null);
        assert.ok(result.evaluated.every(
          x => x.blocker === "NOTICE"
        ));
      });

      await test("Persisted representative exclusion triggers fallback", async () => {
        await tx.$executeRaw`
          UPDATE "BookingHQMembership"
          SET "excludedFromDistribution" = true
          WHERE "teamId" = 1 AND "userId" = 1
        `;

        const result = await team();

        assert.equal(result.hostUserId, 2);
        assert.equal(result.evaluated[0].blocker, "EXCLUDED");

        await tx.$executeRaw`
          UPDATE "BookingHQMembership"
          SET "excludedFromDistribution" = false
          WHERE "teamId" = 1 AND "userId" = 1
        `;
      });

      await test("Persisted business time off triggers fallback", async () => {
        const id = randomUUID();

        await tx.$executeRaw`
          INSERT INTO "BookingHQTimeOff" (
            id, "userId", "teamId", scope,
            "startTime", "endTime"
          )
          VALUES (
            ${id}, 1, 1, 'BUSINESS',
            '2026-12-01T15:00:00Z'::timestamptz,
            '2026-12-01T16:00:00Z'::timestamptz
          )
        `;

        const result = await team();

        assert.equal(result.hostUserId, 2);
        assert.equal(result.evaluated[0].blocker, "TIME_OFF");

        assert.equal((await solo()).hostUserId, 3);

        await tx.$executeRaw`
          DELETE FROM "BookingHQTimeOff"
          WHERE id = ${id}
        `;
      });

      await test("Cancelled booking does not block availability", async () => {
        assert.equal((await team()).hostUserId, 1);
      });

      const bookings = await tx.$queryRaw`
        SELECT id
        FROM "Booking"
        WHERE status = 'cancelled'
        ORDER BY id
        LIMIT 1
      `;

      assert.equal(bookings.length, 1);

      const bookingId = bookings[0].id;

      await test("Existing appointment triggers global host fallback", async () => {
        // Temporarily reuse an existing synthetic cancelled
        // booking to simulate occupancy outside Business A.
        await tx.$executeRaw`
          UPDATE "Booking"
          SET
            "userId" = 1,
            "eventTypeId" = 5,
            status = 'accepted',
            "startTime" = '2026-12-01 15:00:00'::timestamp,
            "endTime" = '2026-12-01 15:30:00'::timestamp
          WHERE id = ${bookingId}
        `;

        const result = await team();

        assert.equal(result.hostUserId, 2);
        assert.equal(result.evaluated[0].blocker, "OCCUPIED");
      });

      await test("Pending and awaiting-host appointments block occupancy", async () => {
        for (const status of ["pending", "awaiting_host"]) {
          await tx.$executeRaw`
            UPDATE "Booking"
            SET status = ${status}::"BookingStatus"
            WHERE id = ${bookingId}
          `;

          assert.equal((await team()).hostUserId, 2);
        }
      });

      await test("No host available when both representatives are blocked", async () => {
        await tx.$executeRaw`
          UPDATE "BookingHQMembership"
          SET active = false
          WHERE "teamId" = 1 AND "userId" = 2
        `;

        const result = await team();

        assert.equal(result.hostUserId, null);

        assert.deepEqual(result.evaluated, [
          { userId: 1, blocker: "OCCUPIED" },
          { userId: 2, blocker: "INACTIVE" }
        ]);

        assert.equal((await solo()).hostUserId, 3);
      });

      throw rollback;
    }, {
      isolationLevel: "RepeatableRead",
      timeout: 30000
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }

  assert.deepEqual(await snapshot(prisma), before);

  assert.equal(passed, 11);

  console.log("PASS: original database inventory preserved");
  console.log(`DATABASE AVAILABILITY: ${passed}/11 PASSED`);
}

main()
  .catch(error => {
    console.error(
      "Availability verification failed:",
      error.name,
      error.message
    );

    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
