import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Persistent, monotonically increasing backend sequence numbers.
 *
 * The firmware sequence number restarts at 1 on every reset, while the backend
 * deduplicates on `roomId:seq:type`. If the bridge forwarded the firmware value
 * unchanged, the first events after a reset would be dropped as duplicates.
 * This store gives every backend event a value that is:
 *   - always greater than the previous one, even across reboots/restarts;
 *   - persisted to disk before the POST, so a retry reuses the same value.
 *
 * The wall clock is used as a floor so losing the state file cannot normally
 * collide with an older sequence number.
 */
export class SequenceStore {
  #file;
  #now;
  #lastSeq = 0;

  /**
   * @param {{ file?: string|null, now?: () => number }} [options]
   */
  constructor({ file = null, now = Date.now } = {}) {
    this.#file = file;
    this.#now = now;
    if (file) this.#load();
  }

  get lastSeq() {
    return this.#lastSeq;
  }

  /** Set when a corrupt state file was moved aside. */
  warning = null;

  reserve() {
    const next = Math.max(this.#lastSeq + 1, Math.floor(this.#now()));
    this.#lastSeq = next;
    this.#persist();
    return next;
  }

  #load() {
    try {
      const parsed = JSON.parse(readFileSync(this.#file, "utf8"));
      const value = Number(parsed.lastSeq);
      if (!Number.isFinite(value) || value < 0) throw new Error("invalid lastSeq");
      this.#lastSeq = value;
    } catch (error) {
      if (error && error.code === "ENOENT") return;
      this.warning = `sequence state ${this.#file} is unreadable; starting from the wall clock`;
      try {
        renameSync(this.#file, `${this.#file}.corrupt-${Date.now()}`);
      } catch {
        // The file may be locked; the wall-clock floor still avoids small seq values.
      }
    }
  }

  #persist() {
    if (!this.#file) return;
    mkdirSync(dirname(this.#file), { recursive: true });
    const body = `${JSON.stringify({ lastSeq: this.#lastSeq })}\n`;
    const tmp = `${this.#file}.tmp`;
    writeFileSync(tmp, body);
    try {
      renameSync(tmp, this.#file);
    } catch {
      writeFileSync(this.#file, body);
      rmSync(tmp, { force: true });
    }
  }
}
