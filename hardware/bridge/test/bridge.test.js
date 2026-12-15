import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBridge } from "../src/bridge.js";
import { canonicalString } from "../src/sign.js";
import { createHmac } from "node:crypto";

const BOOT =
  'WAITLESS_BOOT {"board":"FRDM-MCXN236","fw":"0.1.0-sim","state":"VACANT","seq_scope":"session"}';
const occupied = (seq, uptime = 1000) =>
  `WAITLESS_EVENT {"v":1,"type":"OCCUPIED","seq":${seq},"uptime_ms":${uptime},"source":"SW2_SIM"}`;
const vacant = (seq, uptime = 2000) =>
  `WAITLESS_EVENT {"v":1,"type":"VACANT","seq":${seq},"uptime_ms":${uptime},"source":"SW2_SIM"}`;
const heartbeat = (uptime = 30000, fw = "0.1.0-sim") =>
  `WAITLESS_HEARTBEAT {"v":1,"uptime_ms":${uptime},"fw":"${fw}"}`;

const silentLogger = { info() {}, warn() {}, debug() {} };

function recorder(responses = [{ status: 201 }]) {
  const calls = [];
  const sleeps = [];
  const post = async (payload) => {
    calls.push(structuredClone(payload));
    const next = responses.length > 1 ? responses.shift() : responses[0];
    if (next instanceof Error) throw next;
    return next;
  };
  const sleep = async (ms) => {
    sleeps.push(ms);
  };
  return { calls, sleeps, post, sleep };
}

function makeBridge(overrides = {}) {
  return createBridge({
    roomId: "OPD-1",
    apiUrl: "http://localhost:4000/api/v1/hardware/events",
    post: async () => ({ status: 201 }),
    now: () => 1000,
    sleep: async () => {},
    logger: silentLogger,
    ...overrides,
  });
}

test("does not POST the boot banner but remembers firmware provenance", async () => {
  const { calls, post } = recorder();
  const bridge = makeBridge({ post });

  const result = await bridge.handleLine(BOOT);
  assert.equal(result.status, "boot");
  assert.equal(calls.length, 0);

  await bridge.handleLine(occupied(1));
  assert.equal(calls[0].payload.fw, "0.1.0-sim");
});

test("maps events to the backend contract with roomId, ts, seq and provenance", async () => {
  const { calls, post } = recorder();
  const bridge = makeBridge({ post });

  await bridge.handleLine(BOOT);
  await bridge.handleLine(occupied(7, 4230));
  await bridge.handleLine(vacant(8, 9000));

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], {
    v: 1,
    roomId: "OPD-1",
    type: "OCCUPIED",
    ts: 1000,
    seq: 1000,
    payload: { uptime_ms: 4230, source: "SW2_SIM", board_seq: 7, fw: "0.1.0-sim" },
  });
  assert.equal(calls[1].type, "VACANT");
  assert.equal(calls[1].seq, 1001);
  assert.equal(calls[1].payload.board_seq, 8);
});

test("assigns fresh backend seq values after a board reset", async () => {
  const { calls, post } = recorder();
  const bridge = makeBridge({ post });

  await bridge.handleLine(BOOT);
  await bridge.handleLine(occupied(1));
  await bridge.handleLine(BOOT); // board reset: firmware seq restarts at 1
  await bridge.handleLine(vacant(1));

  assert.equal(calls[0].seq, 1000);
  assert.equal(calls[1].seq, 1001);
  assert.equal(calls[0].type, "OCCUPIED");
  assert.equal(calls[1].type, "VACANT");
});

test("maps heartbeat lines to HEARTBEAT events", async () => {
  const { calls, post } = recorder();
  const bridge = makeBridge({ post });

  await bridge.handleLine(BOOT);
  await bridge.handleLine(heartbeat(31000));

  assert.equal(calls[0].type, "HEARTBEAT");
  assert.deepEqual(calls[0].payload, {
    uptime_ms: 31000,
    source: "FIRMWARE_HEARTBEAT",
    fw: "0.1.0-sim",
  });
});

test("retries transient failures with the same sequence number", async () => {
  const { calls, sleeps, post, sleep } = recorder([new Error("ECONNREFUSED"), { status: 201 }]);
  const bridge = makeBridge({ post, sleep });

  const result = await bridge.handleLine(occupied(1));

  assert.equal(result.status, "sent");
  assert.equal(result.attempts, 2);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
  assert.deepEqual(sleeps, [500]);
});

test("retries HTTP 429 and 5xx, then reports failure", async () => {
  const { calls, sleeps, post, sleep } = recorder([
    { status: 429 },
    { status: 503 },
    { status: 500 },
  ]);
  const bridge = makeBridge({ post, sleep });

  const result = await bridge.handleLine(occupied(1));

  assert.equal(result.status, "failed");
  assert.equal(result.attempts, 3);
  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [500, 1000]);
});

test("does not retry 4xx validation failures", async () => {
  const { calls, post } = recorder([{ status: 404, body: "Room not found" }]);
  const bridge = makeBridge({ post });

  const result = await bridge.handleLine(occupied(1));

  assert.equal(result.status, "rejected");
  assert.equal(result.httpStatus, 404);
  assert.equal(calls.length, 1);
});

test("ignores malformed lines without posting", async () => {
  const { calls, post } = recorder();
  const bridge = makeBridge({ post });

  const result = await bridge.handleLine('WAITLESS_EVENT {"v":1,"type":"OCCUPIED"}');
  assert.equal(result.status, "ignored");
  assert.equal(result.kind, "malformed");
  assert.equal(calls.length, 0);
});

test("signs payloads with the backend canonical string when configured", async () => {
  const { calls, post } = recorder();
  const bridge = makeBridge({ post, hmacSecret: "test-secret" });

  await bridge.handleLine(occupied(1));

  const payload = calls[0];
  const expected = createHmac("sha256", "test-secret")
    .update(canonicalString(payload))
    .digest("hex");
  assert.equal(payload.sig, expected);
});

test("keeps sequence numbers monotonic across bridge restarts", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "waitless-bridge-")), "seq.json");
  const { calls, post } = recorder();

  const first = makeBridge({ post, stateFile: file, now: () => 1000 });
  await first.handleLine(occupied(1));

  const second = makeBridge({ post, stateFile: file, now: () => 500 });
  await second.handleLine(vacant(2));

  assert.equal(calls[0].seq, 1000);
  assert.equal(calls[1].seq, 1001);
});

const command = (name, seq = 1) =>
  `WAITLESS_CMD {"v":1,"cmd":"${name}","seq":${seq},"uptime_ms":1234}`;

function stateRecorder(state = { room: "OPD-1", online: true, status: "CALLED", token: 2 }) {
  const lines = [];
  const executeCalls = [];
  let nextState = state;
  return {
    lines,
    executeCalls,
    setState(value) {
      nextState = value;
    },
    writeLine(line) {
      lines.push(line);
    },
    actions: {
      async execute(name) {
        executeCalls.push(name);
        return this.result ?? { ok: true, action: name, message: "ok", token: 2 };
      },
      async fetchState() {
        if (nextState instanceof Error) throw nextState;
        return nextState;
      },
    },
  };
}

test("runs a board command and pushes the resulting state to the board", async () => {
  const { calls, post } = recorder();
  const state = stateRecorder();
  const bridge = makeBridge({ post, actions: state.actions, writeLine: state.writeLine });

  const result = await bridge.handleLine(command("CALL_NEXT"));

  assert.equal(result.status, "action");
  assert.equal(result.cmd, "CALL_NEXT");
  assert.deepEqual(state.executeCalls, ["CALL_NEXT"]);
  assert.equal(calls.length, 0, "commands are not posted as occupancy events");
  assert.equal(state.lines.length, 1);
  const payload = JSON.parse(state.lines[0].slice("WAITLESS_STATE ".length));
  assert.equal(payload.room, "OPD-1");
  assert.equal(payload.status, "CALLED");
  assert.equal(payload.token, 2);
});

test("reports a failed board command but still refreshes the board state", async () => {
  const state = stateRecorder({ room: "OPD-1", online: true, status: "IDLE", token: 1 });
  state.actions.result = { ok: false, action: "START", message: "No called patient" };
  const bridge = makeBridge({ actions: state.actions, writeLine: state.writeLine });

  const result = await bridge.handleLine(command("START"));

  assert.equal(result.status, "action-failed");
  assert.equal(result.result.message, "No called patient");
  assert.equal(state.lines.length, 1);
});

test("sends an offline state line when the API is unreachable", async () => {
  const state = stateRecorder(new Error("fetch failed"));
  const bridge = makeBridge({ actions: state.actions, writeLine: state.writeLine });

  const result = await bridge.pushState();

  assert.equal(result.status, "offline");
  const payload = JSON.parse(state.lines[0].slice("WAITLESS_STATE ".length));
  assert.equal(payload.online, false);
  assert.equal(payload.room, "OPD-1");
});

test("ignores board commands when no staff credentials are configured", async () => {
  const { calls, post } = recorder();
  const bridge = makeBridge({ post });

  const result = await bridge.handleLine(command("CALL_NEXT"));

  assert.equal(result.status, "ignored");
  assert.equal(result.kind, "cmd");
  assert.equal(result.reason, "no actions configured");
  assert.equal(calls.length, 0);
});

test("pushes state after the board boot banner", async () => {
  const state = stateRecorder();
  const bridge = makeBridge({ actions: state.actions, writeLine: state.writeLine });

  const result = await bridge.handleLine(BOOT);

  assert.equal(result.status, "boot");
  assert.equal(state.lines.length, 1);
});
