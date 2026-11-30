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

const {
  reassignBookingInTransaction: reassign
} = require(
  "/workspace/apps/api/v2/src/modules/bookinghq/booking-reassignment.service.ts"
);

const url = new URL(process.env.DATABASE_URL);

assert.equal(url.hostname, "bookinghq-postgres");
assert.equal(url.pathname, "/bookinghq_dev");

url.pathname = "/bookinghq_reassignment_856d";

const prisma = new PrismaClient({
  adapter: new PrismaPg({
    connectionString: url.toString()
  })
});

const now = Date.parse("2026-12-01T12:00:00Z");
const start = Date.parse("2026-12-02T16:00:00Z");

let passed = 0;

async function transaction(fn) {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`
      SET LOCAL lock_timeout = '5s'
    `;

    await tx.$executeRaw`
      SET LOCAL statement_timeout = '10s'
    `;

    return fn(tx);
  }, {
    isolationLevel: "ReadCommitted",
    maxWait: 10000,
    timeout: 20000
  });
}

function book(at = start, teamId = 1, eventTypeId = 4) {
  return transaction(tx => create(tx, {
    teamId,
    eventTypeId,
    start: at,
    requestKey: randomUUID(),
    name: "Synthetic Customer",
    email: "customer@example.invalid",
    timeZone: "America/Chicago"
  }, now));
}

function request(overrides = {}) {
  return {
    toUserId: 2,
    expectedVersion: 1,
    reason: "Synthetic workload redistribution",
    idempotencyKey: randomUUID(),
    ...overrides
  };
}

function move(uid, input, actor = 1, teamId = 1, at = now) {
  return transaction(tx =>
    reassign(tx, actor, teamId, uid, input, at)
  );
}

async function test(name, action) {
  await action();
  passed++;
  console.log("PASS:", name);
}

async function snapshot(uid) {
  const rows = await prisma.$queryRaw`
    SELECT
      uid,
      "userId",
      "userPrimaryEmail",
      "iCalSequence",
      "reassignById",
      status::text AS status,
      "bookingHQBeforeBufferMinutes" AS before,
      "bookingHQAfterBufferMinutes" AS after,
      (EXTRACT(EPOCH FROM "startTime") * 1000)
        ::double precision AS start,
      (EXTRACT(EPOCH FROM "endTime") * 1000)
        ::double precision AS "end"
    FROM "Booking"
    WHERE uid = ${uid}
  `;

  assert.equal(rows.length, 1);

  return rows[0];
}

async function auditCount(uid) {
  const rows = await prisma.$queryRaw`
    SELECT COUNT(*)::int AS count
    FROM "BookingHQAdminAudit"
    WHERE "resourceId" = ${uid}
      AND action = 'REASSIGN_BOOKING'
  `;

  return rows[0].count;
}

async function main() {
  const identity = await prisma.$queryRaw`
    SELECT current_database()::text AS name
  `;

  assert.equal(
    identity[0].name,
    "bookinghq_reassignment_856d"
  );

  const first = await book();
  const original = await snapshot(first.uid);

  assert.equal(first.hostUserId, 1);
  assert.equal(original.iCalSequence, 0);

  await test("Representative cannot reassign appointments", async () => {
    await assert.rejects(
      () => move(first.uid, request(), 2),
      error => error.status === 403
    );
  });

  await test("External account cannot reassign appointments", async () => {
    await assert.rejects(
      () => move(first.uid, request(), 3),
      error => error.status === 404
    );
  });

  await test("Cross-business booking access rejected", async () => {
    await assert.rejects(
      () => move(first.uid, request(), 3, 2),
      error => error.status === 404
    );
  });

  await test("Cross-business target rejected", async () => {
    await assert.rejects(
      () => move(first.uid, request({ toUserId: 3 })),
      error => error.status === 400
    );
  });

  await test("Empty reassignment reason rejected", async () => {
    await assert.rejects(
      () => move(first.uid, request({ reason: " " })),
      error => error.status === 400
    );
  });

  await test("Stale version rejected", async () => {
    await assert.rejects(
      () => move(first.uid, request({ expectedVersion: 2 })),
      error => error.status === 409
    );
  });

  await test("Inactive representative rejected", async () => {
    await prisma.$executeRaw`
      UPDATE "BookingHQMembership"
      SET active = false
      WHERE "teamId" = 1 AND "userId" = 2
    `;

    try {
      await assert.rejects(
        () => move(first.uid, request()),
        error => error.status === 400
      );
    } finally {
      await prisma.$executeRaw`
        UPDATE "BookingHQMembership"
        SET active = true
        WHERE "teamId" = 1 AND "userId" = 2
      `;
    }
  });

  await test("Excluded representative rejected", async () => {
    await prisma.$executeRaw`
      UPDATE "BookingHQMembership"
      SET "excludedFromDistribution" = true
      WHERE "teamId" = 1 AND "userId" = 2
    `;

    try {
      await assert.rejects(
        () => move(first.uid, request()),
        error => error.status === 400
      );
    } finally {
      await prisma.$executeRaw`
        UPDATE "BookingHQMembership"
        SET "excludedFromDistribution" = false
        WHERE "teamId" = 1 AND "userId" = 2
      `;
    }
  });

  await test("Working-hours restriction enforced", async () => {
    const rows = await prisma.$queryRaw`
      SELECT intervals
      FROM "BookingHQSchedule"
      WHERE "teamId" = 1 AND "userId" = 2
    `;

    await prisma.$executeRaw`
      UPDATE "BookingHQSchedule"
      SET intervals = '[]'::jsonb
      WHERE "teamId" = 1 AND "userId" = 2
    `;

    try {
      await assert.rejects(
        () => move(first.uid, request()),
        error => error.status === 409
      );
    } finally {
      await prisma.$executeRaw`
        UPDATE "BookingHQSchedule"
        SET intervals = ${JSON.stringify(rows[0].intervals)}::jsonb
        WHERE "teamId" = 1 AND "userId" = 2
      `;
    }
  });

  await test("Personal time off prevents reassignment", async () => {
    const id = randomUUID();

    await prisma.$executeRaw`
      INSERT INTO "BookingHQTimeOff" (
        id, "userId", "teamId", scope,
        "startTime", "endTime"
      )
      VALUES (
        ${id}, 2, 1, 'PERSONAL',
        to_timestamp(${start / 1000}::double precision),
        to_timestamp(${(start + 3600000) / 1000}::double precision)
      )
    `;

    try {
      await assert.rejects(
        () => move(first.uid, request()),
        error => error.status === 409
      );
    } finally {
      await prisma.$executeRaw`
        DELETE FROM "BookingHQTimeOff" WHERE id = ${id}
      `;
    }
  });

  await test("Conflicting appointment prevents reassignment", async () => {
    const conflict = await book();

    assert.equal(conflict.hostUserId, 2);

    await assert.rejects(
      () => move(first.uid, request()),
      error => error.status === 409
    );

    await prisma.$executeRaw`
      UPDATE "Booking"
      SET status = 'cancelled'
      WHERE uid = ${conflict.uid}
    `;
  });

  await test("Rejected operations preserve original appointment", async () => {
    assert.deepEqual(await snapshot(first.uid), original);
    assert.equal(await auditCount(first.uid), 0);
  });

  const input = request();
  let moved;

  await test("Owner can reassign outside automatic priority list", async () => {
    await prisma.$executeRaw`
      DELETE FROM "BookingHQPriority"
      WHERE "teamId" = 1
        AND "eventTypeId" = 4
        AND "userId" = 2
    `;

    moved = await move(first.uid, input);

    assert.equal(moved.uid, first.uid);
    assert.equal(moved.previousUserId, 1);
    assert.equal(moved.hostUserId, 2);
    assert.equal(moved.version, 2);
    assert.equal(moved.start, original.start);
    assert.equal(moved.end, original.end);
  });

  await test("Appointment identity, time and buffers preserved", async () => {
    const after = await snapshot(first.uid);

    assert.equal(after.uid, original.uid);
    assert.equal(after.start, original.start);
    assert.equal(after.end, original.end);
    assert.equal(after.before, original.before);
    assert.equal(after.after, original.after);
    assert.equal(after.userId, 2);
    assert.equal(after.iCalSequence, 1);
    assert.equal(after.reassignById, 1);
  });

  await test("Audit records previous host, new host, actor and reason", async () => {
    const rows = await prisma.$queryRaw`
      SELECT
        "actorUserId",
        "beforeState",
        "afterState"
      FROM "BookingHQAdminAudit"
      WHERE "resourceId" = ${first.uid}
        AND action = 'REASSIGN_BOOKING'
    `;

    assert.equal(rows.length, 1);
    assert.equal(rows[0].actorUserId, 1);
    assert.equal(rows[0].beforeState.hostUserId, 1);
    assert.equal(rows[0].afterState.hostUserId, 2);
    assert.equal(rows[0].afterState.reason, input.reason);
    assert.equal("reason" in moved, false);
  });

  await test("Identical retry returns previous result without extra audit", async () => {
    assert.deepEqual(
      await move(first.uid, input),
      moved
    );

    assert.equal(await auditCount(first.uid), 1);
  });

  await test("Changed payload cannot reuse idempotency key", async () => {
    await assert.rejects(
      () => move(first.uid, {
        ...input,
        reason: "Different reason"
      }),
      error => error.status === 409
    );
  });

  await test("Concurrent competing reassignment permits one mutation", async () => {
    const results = await Promise.allSettled([
      move(first.uid, request({
        toUserId: 1,
        expectedVersion: 2
      })),
      move(first.uid, request({
        toUserId: 1,
        expectedVersion: 2
      }))
    ]);

    assert.equal(
      results.filter(x => x.status === "fulfilled").length,
      1
    );

    const rejected = results.filter(
      x => x.status === "rejected"
    );

    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.status, 409);
    assert.equal(await auditCount(first.uid), 2);
  });

  await test("Concurrent identical retries create one reassignment", async () => {
    const duplicate = request({
      expectedVersion: 3,
      toUserId: 2
    });

    const results = await Promise.all([
      move(first.uid, duplicate),
      move(first.uid, duplicate),
      move(first.uid, duplicate)
    ]);

    assert.deepEqual(results[0], results[1]);
    assert.deepEqual(results[1], results[2]);
    assert.equal(results[0].version, 4);
    assert.equal(await auditCount(first.uid), 3);
  });

  await test("Failed transaction rolls back assignment and audit", async () => {
    const previous = await snapshot(first.uid);

    const retry = request({
      expectedVersion: 4,
      toUserId: 1
    });

    await assert.rejects(
      () => transaction(async tx => {
        await reassign(
          tx, 1, 1, first.uid, retry, now
        );

        throw new Error("FORCED_ROLLBACK");
      }),
      /FORCED_ROLLBACK/
    );

    assert.deepEqual(
      await snapshot(first.uid),
      previous
    );

    assert.equal(await auditCount(first.uid), 3);

    const result = await move(first.uid, retry);

    assert.equal(result.version, 5);
    assert.equal(result.hostUserId, 1);
    assert.equal(await auditCount(first.uid), 4);
  });

  await test("Reassignment ignores minimum booking notice", async () => {
    const result = await move(
      first.uid,
      request({
        expectedVersion: 5,
        toUserId: 2
      }),
      1,
      1,
      start - 60000
    );

    assert.equal(result.hostUserId, 2);
    assert.equal(result.version, 6);
  });

  await test("Cross-business occupancy prevents reassignment", async () => {
    const at = start + 3600000;
    const appointment = await book(at);
    const external = await book(at, 2, 5);

    assert.equal(appointment.hostUserId, 1);
    assert.equal(external.hostUserId, 3);

    // Synthetic native booking outside BookingHQ's normal
    // membership flow, used to verify global occupancy.
    await prisma.$executeRaw`
      UPDATE "Booking"
      SET "userId" = 2
      WHERE uid = ${external.uid}
    `;

    await assert.rejects(
      () => move(appointment.uid, request()),
      error => error.status === 409
    );

    assert.equal(
      (await snapshot(appointment.uid)).userId,
      1
    );
  });

  await test("Cancelled appointment cannot be reassigned", async () => {
    await prisma.$executeRaw`
      UPDATE "Booking"
      SET status = 'cancelled'
      WHERE uid = ${first.uid}
    `;

    await assert.rejects(
      () => move(first.uid, request({
        toUserId: 1,
        expectedVersion: 6
      })),
      error => error.status === 409
    );
  });

  await test("Audit and idempotency records reconcile", async () => {
    const rows = await prisma.$queryRaw`
      SELECT
        (SELECT COUNT(*)::int
         FROM "BookingHQAdminAudit"
         WHERE action = 'REASSIGN_BOOKING') AS audits,

        (SELECT COUNT(*)::int
         FROM "BookingHQIdempotency"
         WHERE operation = 'REASSIGN_BOOKING') AS requests
    `;

    assert.deepEqual(rows[0], {
      audits: 5,
      requests: 5
    });
  });

  await test("No active buffered host overlaps exist", async () => {
    const rows = await prisma.$queryRaw`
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

    assert.equal(rows[0].conflicts, 0);
  });

  assert.equal(passed, 25);

  console.log(
    `MANUAL REASSIGNMENT: ${passed}/25 PASSED`
  );
}

main()
  .catch(error => {
    console.error(
      "Reassignment verification failed:",
      error.name,
      error.code || "NO_CODE",
      error.message
    );

    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
