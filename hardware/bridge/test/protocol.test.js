import assert from "node:assert/strict";
import test from "node:test";
import { parseSerialLine } from "../src/protocol.js";

const BOOT =
  'WAITLESS_BOOT {"board":"FRDM-MCXN236","fw":"0.1.0-sim","state":"VACANT","seq_scope":"session"}';

test("parses a boot line", () => {
  const parsed = parseSerialLine(BOOT);
  assert.equal(parsed.kind, "boot");
  assert.equal(parsed.boot.board, "FRDM-MCXN236");
  assert.equal(parsed.boot.fw, "0.1.0-sim");
  assert.equal(parsed.boot.state, "VACANT");
});

test("parses OCCUPIED and VACANT events", () => {
  const occupied = parseSerialLine(
    'WAITLESS_EVENT {"v":1,"type":"OCCUPIED","seq":1,"uptime_ms":4230,"source":"SW2_SIM"}',
  );
  assert.equal(occupied.kind, "event");
  assert.deepEqual(occupied.event, {
    type: "OCCUPIED",
    seq: 1,
    uptimeMs: 4230,
    source: "SW2_SIM",
  });

  const vacant = parseSerialLine(
    'WAITLESS_EVENT {"v":1,"type":"VACANT","seq":2,"uptime_ms":9000,"source":"SW2_SIM"}',
  );
  assert.equal(vacant.kind, "event");
  assert.equal(vacant.event.type, "VACANT");
});

test("parses a heartbeat line", () => {
  const parsed = parseSerialLine('WAITLESS_HEARTBEAT {"v":1,"uptime_ms":30000,"fw":"0.1.0-sim"}');
  assert.equal(parsed.kind, "heartbeat");
  assert.deepEqual(parsed.heartbeat, { uptimeMs: 30000, fw: "0.1.0-sim" });
});

test("rejects malformed event payloads", () => {
  for (const line of [
    "WAITLESS_EVENT not-json",
    'WAITLESS_EVENT {"v":2,"type":"OCCUPIED","seq":1}',
    'WAITLESS_EVENT {"v":1,"type":"HEARTBEAT","seq":1}',
    'WAITLESS_EVENT {"v":1,"type":"OCCUPIED","seq":0}',
    'WAITLESS_EVENT {"v":1,"type":"OCCUPIED","seq":"1"}',
  ]) {
    assert.equal(parseSerialLine(line).kind, "malformed", line);
  }
});

test("ignores blank, debug and unknown lines", () => {
  assert.equal(parseSerialLine("").kind, "blank");
  assert.equal(parseSerialLine("   \r").kind, "blank");
  assert.equal(parseSerialLine("hello from the bootloader").kind, "unknown");
});

test("parses a boot line prefixed by reset NUL padding", () => {
  const parsed = parseSerialLine(`\u0000\u0000${BOOT}`);
  assert.equal(parsed.kind, "boot");
  assert.equal(parsed.boot.board, "FRDM-MCXN236");
});
