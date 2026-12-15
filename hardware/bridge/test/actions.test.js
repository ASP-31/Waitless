import assert from "node:assert/strict";
import test from "node:test";
import { createActionClient } from "../src/actions.js";
import { createMockIngestServer } from "../src/mock-server.js";

const silentLogger = { info() {}, warn() {}, debug() {} };

async function start(t, options = {}) {
  const mock = createMockIngestServer({ logger: silentLogger, ...options });
  const address = await mock.listen(0);
  t.after(() => mock.close());
  return { mock, apiBase: `http://127.0.0.1:${address.port}/api/v1` };
}

function client(apiBase, overrides = {}) {
  return createActionClient({
    apiBase,
    roomId: "OPD-1",
    identifier: "admin@waitless.local",
    password: "Admin@12345",
    logger: silentLogger,
    ...overrides,
  });
}

test("logs in as staff and reports the room queue state", async (t) => {
  const { apiBase } = await start(t);
  const actions = client(apiBase);

  const state = await actions.fetchState();

  assert.deepEqual(state, {
    room: "OPD-1",
    online: true,
    occupancy: "UNKNOWN",
    status: "IDLE",
    token: 1,
  });
});

test("runs the full board command lifecycle: call, start, complete", async (t) => {
  const { apiBase, mock } = await start(t);
  const actions = client(apiBase);

  const called = await actions.execute("CALL_NEXT");
  assert.equal(called.ok, true, called.message);
  assert.equal(called.token, 1);
  assert.equal(mock.entries[0].status, "CALLED");

  const calledAgain = await actions.execute("CALL_NEXT");
  assert.equal(calledAgain.ok, false);
  assert.match(calledAgain.message, /already called/i);

  let state = await actions.fetchState();
  assert.equal(state.status, "CALLED");
  assert.equal(state.token, 1);

  const started = await actions.execute("START");
  assert.equal(started.ok, true, started.message);
  assert.equal(mock.entries[0].status, "IN_CONSULTATION");

  state = await actions.fetchState();
  assert.equal(state.status, "IN_CONSULTATION");

  const completed = await actions.execute("COMPLETE");
  assert.equal(completed.ok, true, completed.message);
  assert.equal(mock.entries[0].status, "COMPLETED");

  state = await actions.fetchState();
  assert.equal(state.status, "IDLE");
  assert.equal(state.token, 2);
});

test("skip works on a called patient and rejects when nothing can be skipped", async (t) => {
  const { apiBase, mock } = await start(t);
  const actions = client(apiBase);

  const skipNothing = await actions.execute("SKIP");
  assert.equal(skipNothing.ok, false);
  assert.match(skipNothing.message, /no called or delayed/i);

  const startNothing = await actions.execute("START");
  assert.equal(startNothing.ok, false);
  assert.match(startNothing.message, /no called patient/i);

  const completeNothing = await actions.execute("COMPLETE");
  assert.equal(completeNothing.ok, false);
  assert.match(completeNothing.message, /no consultation is running/i);

  assert.equal((await actions.execute("CALL_NEXT")).ok, true);
  const skipped = await actions.execute("SKIP");
  assert.equal(skipped.ok, true, skipped.message);
  assert.equal(mock.entries[0].status, "SKIPPED");

  const state = await actions.fetchState();
  assert.equal(state.status, "IDLE");
  assert.equal(state.token, 2, "the next waiting token is reported after a skip");
});

test("reports login failures instead of throwing", async (t) => {
  const { apiBase } = await start(t);
  const actions = client(apiBase, { password: "wrong-password" });

  const result = await actions.execute("CALL_NEXT");

  assert.equal(result.ok, false);
  assert.match(result.message, /staff login failed/i);
});

test("reports an unknown room or missing doctor as a failed action", async (t) => {
  const { apiBase } = await start(t);
  const actions = client(apiBase, { roomId: "NOPE-9" });

  const result = await actions.execute("CALL_NEXT");

  assert.equal(result.ok, false);
  assert.match(result.message, /room not found/i);
});
