import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { createMockIngestServer } from "../src/mock-server.js";
import { canonicalString } from "../src/sign.js";

const silentLogger = { info() {}, warn() {} };

async function start(t, options = {}) {
  const mock = createMockIngestServer({ logger: silentLogger, ...options });
  const address = await mock.listen(0);
  // Close even when an assertion throws, otherwise the open server keeps the
  // test runner alive.
  t.after(() => mock.close());
  const base = `http://127.0.0.1:${address.port}`;
  const post = async (event) => {
    const response = await fetch(`${base}/api/v1/hardware/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });
    return { status: response.status, body: await response.json() };
  };
  return { mock, base, post };
}

const event = (overrides = {}) => ({
  v: 1,
  roomId: "OPD-1",
  type: "OCCUPIED",
  ts: 1_700_000_000_000,
  seq: 1_700_000_000_000,
  payload: { source: "SW2_SIM" },
  ...overrides,
});

test("accepts a valid event once and dedupes the same room/seq/type", async (t) => {
  const { mock, post } = await start(t);

  assert.equal((await post(event())).status, 201);
  const duplicate = await post(event());
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.duplicate, true);
  assert.equal(mock.seen.size, 1);
});

test("allows the same seq for a different type, like the backend dedupe key", async (t) => {
  const { mock, post } = await start(t);

  assert.equal((await post(event())).status, 201);
  assert.equal((await post(event({ type: "VACANT" }))).status, 201);
  assert.equal((await post(event({ type: "HEARTBEAT" }))).status, 201);
  assert.equal(mock.seen.size, 3);
});

test("rejects invalid events", async (t) => {
  const { post } = await start(t);

  assert.equal((await post(event({ type: "BOGUS" }))).status, 400);
  assert.equal((await post(event({ roomId: "" }))).status, 400);
  assert.equal((await post(event({ roomId: undefined }))).status, 400);
});

test("validates an HMAC signature when one is present", async (t) => {
  const secret = "test-secret";
  const { post } = await start(t, { secret });

  const signed = event();
  signed.sig = createHmac("sha256", secret).update(canonicalString(signed)).digest("hex");
  assert.equal((await post(signed)).status, 201);

  const bad = event({ seq: 2 });
  bad.sig = "not-a-valid-signature";
  assert.equal((await post(bad)).status, 400);

  // Unsigned events stay accepted, matching the API's optional HMAC.
  assert.equal((await post(event({ seq: 3 }))).status, 201);
});

test("serves a health endpoint", async (t) => {
  const { base } = await start(t);
  const response = await fetch(`${base}/api/v1/health`);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.mode, "hardware-mock");
});
