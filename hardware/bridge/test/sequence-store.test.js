import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SequenceStore } from "../src/sequence-store.js";

function stateFile() {
  return join(mkdtempSync(join(tmpdir(), "waitless-bridge-")), "seq.json");
}

test("reserves increasing values even when the clock does not move", () => {
  const store = new SequenceStore({ now: () => 1000 });
  assert.equal(store.reserve(), 1000);
  assert.equal(store.reserve(), 1001);
  assert.equal(store.reserve(), 1002);
});

test("persists the high-water mark across restarts", () => {
  const file = stateFile();
  const first = new SequenceStore({ file, now: () => 1000 });
  assert.equal(first.reserve(), 1000);
  assert.equal(first.reserve(), 1001);

  // Clock moved backwards, but the state file must still win.
  const second = new SequenceStore({ file, now: () => 500 });
  assert.equal(second.lastSeq, 1001);
  assert.equal(second.reserve(), 1002);
});

test("uses the wall clock as a floor after losing the state file", () => {
  const store = new SequenceStore({ now: () => 9_000 });
  assert.equal(store.reserve(), 9_000);
});

test("moves a corrupt state file aside and continues", () => {
  const file = stateFile();
  writeFileSync(file, "{not json");

  const store = new SequenceStore({ file, now: () => 5_000 });
  assert.match(store.warning, /unreadable/);
  assert.equal(store.reserve(), 5_000);

  const names = readdirSync(join(file, ".."));
  assert.ok(names.some((name) => name.startsWith("seq.json.corrupt-")));
});
