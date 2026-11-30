const assert = require("node:assert/strict");

const origin = "http://bookinghq-api-candidate:5555";
const base = `${origin}/api/bookinghq/v1`;

const owner = process.env.BOOKINGHQ_TEST_OWNER_KEY;
const rep = process.env.BOOKINGHQ_TEST_REP_KEY;
const external = process.env.BOOKINGHQ_TEST_EXTERNAL_KEY;

for (const key of [owner, rep, external]) {
  if (!/^cal_[a-f0-9]{32}$/.test(key || "")) {
    throw new Error("Missing synthetic credential");
  }
}

const path = "/businesses/1/event-types/4/distribution";

let passed = 0;

async function test(name, operation) {
  await operation();
  passed++;
  console.log("PASS:", name);
}

function payload(overrides = {}) {
  return {
    mode: "PRIORITY_CASCADE",
    userIds: [2, 1],
    expectedVersion: 1,
    ...overrides
  };
}

async function request({
  route = path,
  key = owner,
  idempotency = "bookinghq-http-update-001",
  body = payload(),
  expected = 200,
  method = "PUT",
  extraHeaders = {}
} = {}) {
  const headers = {
    Accept: "application/json",
    ...extraHeaders
  };

  if (key) headers.Authorization = `Bearer ${key}`;

  if (idempotency) {
    headers["Idempotency-Key"] = idempotency;
  }

  if (method === "PUT") {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(`${base}${route}`, {
    method,
    headers,
    ...(method === "PUT"
      ? { body: JSON.stringify(body) }
      : {}),
    signal: AbortSignal.timeout(25000)
  });

  const status = response.status;
  const text = await response.text();

  if (expected !== null) {
    assert.equal(
      status,
      expected,
      `${method} ${route}: unexpected HTTP status`
    );
  }

  if (status === 200) {
    assert.equal(
      response.headers.get("cache-control"),
      "no-store"
    );

    const result = JSON.parse(text);
    assert.equal(result.status, "success");

    return { status, data: result.data };
  }

  return { status };
}

async function waitForHealth() {
  for (let i = 0; i < 30; i++) {
    try {
      const response = await fetch(`${origin}/health`, {
        signal: AbortSignal.timeout(5000)
      });

      if (
        response.status === 200 &&
        (await response.text()).trim() === "OK"
      ) return;
    } catch {}

    await new Promise(resolve => setTimeout(resolve, 2000));
  }

  throw new Error("Candidate API health timeout");
}

async function main() {
  await waitForHealth();

  await test("Anonymous mutation denied", async () => {
    await request({ key: null, expected: 401 });
  });

  await test("Invalid credential denied", async () => {
    await request({
      key: `cal_${"0".repeat(32)}`,
      expected: 401
    });
  });

  await test("Representative mutation denied", async () => {
    await request({ key: rep, expected: 403 });
  });

  await test("Cross-business mutation denied", async () => {
    await request({ key: external, expected: 404 });
  });

  await test("Cross-business event type denied", async () => {
    await request({
      route: "/businesses/1/event-types/5/distribution",
      expected: 404
    });
  });

  await test("Cross-business representative denied", async () => {
    await request({
      body: payload({ userIds: [3] }),
      expected: 400
    });
  });

  await test("Missing idempotency header rejected", async () => {
    await request({
      idempotency: null,
      expected: 400
    });
  });

  await test("Invalid idempotency header rejected", async () => {
    await request({
      idempotency: "short",
      expected: 400
    });
  });

  await test("Unknown request fields rejected", async () => {
    await request({
      body: payload({ actorUserId: 3 }),
      expected: 400
    });
  });

  await test("Duplicate representative IDs rejected", async () => {
    await request({
      body: payload({ userIds: [1, 1] }),
      expected: 400
    });
  });

  await test("String representative ID rejected", async () => {
    await request({
      body: payload({ userIds: ["2"] }),
      expected: 400
    });
  });

  await test("Invalid distribution mode rejected", async () => {
    await request({
      body: payload({ mode: "ROUND_ROBIN" }),
      expected: 400
    });
  });

  await test("Forged administrator headers ignored", async () => {
    await request({
      key: rep,
      extraHeaders: {
        "X-User-Id": "1",
        "X-Role": "OWNER"
      },
      expected: 403
    });
  });

  let first;

  await test("Owner changes priority order", async () => {
    first = await request();

    assert.equal(first.data.version, 2);
    assert.deepEqual(first.data.userIds, [2, 1]);
    assert.equal(first.data.teamId, 1);
  });

  await test("Updated priority order visible through GET", async () => {
    const result = await request({
      route: "/businesses/1/event-types",
      method: "GET"
    });

    assert.equal(result.data[0].version, 2);

    assert.deepEqual(result.data[0].priorities, [
      { userId: 2, rank: 1 },
      { userId: 1, rank: 2 }
    ]);
  });

  await test("Identical retry returns original response", async () => {
    assert.deepEqual(await request(), first);
  });

  await test("Changed payload with same key rejected", async () => {
    await request({
      body: payload({ userIds: [1, 2] }),
      expected: 409
    });
  });

  await test("Stale version rejected with new key", async () => {
    await request({
      idempotency: "bookinghq-http-stale-002",
      expected: 409
    });
  });

  await test("Concurrent HTTP retries return identical results", async () => {
    const options = {
      body: payload({
        expectedVersion: 2,
        mode: "FIXED_HOST",
        userIds: [1]
      }),
      idempotency: "bookinghq-http-retry-003"
    };

    const results = await Promise.all([
      request(options),
      request(options),
      request(options)
    ]);

    assert.equal(results[0].data.version, 3);
    assert.deepEqual(results[1], results[0]);
    assert.deepEqual(results[2], results[0]);
  });

  await test("Competing HTTP updates produce one conflict", async () => {
    const results = await Promise.all([
      request({
        expected: null,
        idempotency: "bookinghq-http-race-004",
        body: payload({
          expectedVersion: 3,
          userIds: [1, 2]
        })
      }),

      request({
        expected: null,
        idempotency: "bookinghq-http-race-005",
        body: payload({
          expectedVersion: 3,
          userIds: [2, 1]
        })
      })
    ]);

    assert.deepEqual(
      results.map(x => x.status).sort((a, b) => a - b),
      [200, 409]
    );
  });

  await test("Solo account updates independently", async () => {
    const result = await request({
      key: external,
      route: "/businesses/2/event-types/5/distribution",
      idempotency: "bookinghq-http-solo-006",
      body: {
        mode: "SOLO",
        userIds: [],
        expectedVersion: 1
      }
    });

    assert.equal(result.data.version, 2);
    assert.equal(result.data.teamId, 2);
  });

  await test("Final team policy version reconciles", async () => {
    const result = await request({
      route: "/businesses/1/event-types",
      method: "GET"
    });

    assert.equal(result.data[0].version, 4);
    assert.equal(result.data[0].mode, "PRIORITY_CASCADE");
  });

  assert.equal(passed, 22);

  console.log(`HTTP MUTATIONS: ${passed}/22 PASSED`);
}

main().catch(error => {
  console.error("HTTP verification failed:", error.message);
  process.exitCode = 1;
});
