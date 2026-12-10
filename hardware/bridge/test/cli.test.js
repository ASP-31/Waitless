import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { canonicalString } from "../src/sign.js";

const script = fileURLToPath(new URL("../src/index.js", import.meta.url));

const INPUT = [
  'WAITLESS_BOOT {"board":"FRDM-MCXN236","fw":"0.1.0-sim","state":"VACANT","seq_scope":"session"}',
  'WAITLESS_EVENT {"v":1,"type":"OCCUPIED","seq":1,"uptime_ms":4210,"source":"SW2_SIM"}',
  'WAITLESS_EVENT {"v":1,"type":"VACANT","seq":2,"uptime_ms":9000,"source":"SW2_SIM"}',
  'WAITLESS_HEARTBEAT {"v":1,"uptime_ms":30000,"fw":"0.1.0-sim"}',
  "",
].join("\r\n");

test("--stdin --dry-run maps a full session without hardware or a backend", () => {
  const stateFile = join(mkdtempSync(join(tmpdir(), "waitless-bridge-")), "seq.json");
  const result = spawnSync(
    process.execPath,
    [script, "--stdin", "--dry-run", "--room", "OPD-1", "--state", stateFile],
    {
      input: INPUT,
      encoding: "utf8",
      env: { ...process.env, DEVICE_HMAC_SECRET: "", BRIDGE_STATE_FILE: "" },
    },
  );

  assert.equal(result.status, 0, result.stderr);

  const payloads = result.stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));

  assert.equal(payloads.length, 3);
  assert.deepEqual(
    payloads.map((payload) => payload.type),
    ["OCCUPIED", "VACANT", "HEARTBEAT"],
  );
  assert.ok(payloads.every((payload) => payload.roomId === "OPD-1"));
  assert.ok(payloads.every((payload) => typeof payload.ts === "number"));
  assert.ok(payloads[0].seq < payloads[1].seq && payloads[1].seq < payloads[2].seq);
  assert.equal(payloads[0].payload.board_seq, 1);
  assert.equal(payloads[2].payload.source, "FIRMWARE_HEARTBEAT");
  assert.match(result.stdout, /dry-run OCCUPIED/);
});

test("an inline --hmac-secret containing '=' is not truncated", () => {
  const stateFile = join(mkdtempSync(join(tmpdir(), "waitless-bridge-")), "seq.json");
  const secret = "sec=ret=with=equals";
  const result = spawnSync(
    process.execPath,
    [
      script,
      "--stdin",
      "--dry-run",
      "--room",
      "OPD-1",
      "--state",
      stateFile,
      `--hmac-secret=${secret}`,
    ],
    {
      input: INPUT,
      encoding: "utf8",
      env: { ...process.env, DEVICE_HMAC_SECRET: "", BRIDGE_STATE_FILE: "" },
    },
  );

  assert.equal(result.status, 0, result.stderr);

  const payloads = result.stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));

  assert.equal(payloads.length, 3);
  for (const payload of payloads) {
    const expected = createHmac("sha256", secret).update(canonicalString(payload)).digest("hex");
    assert.equal(payload.sig, expected);
  }
});
