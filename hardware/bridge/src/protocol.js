/**
 * Line protocol emitted by the FRDM-MCXN236 prototype firmware.
 *
 * The firmware deliberately uses a small line-oriented format instead of the
 * backend JSON contract: it has no wall clock and no room configuration. The
 * bridge adds roomId/ts/seq and maps these messages to
 * `POST /api/v1/hardware/events`.
 */

const BOOT_PREFIX = "WAITLESS_BOOT ";
const EVENT_PREFIX = "WAITLESS_EVENT ";
const HEARTBEAT_PREFIX = "WAITLESS_HEARTBEAT ";
const CMD_PREFIX = "WAITLESS_CMD ";
const STATE_PREFIX = "WAITLESS_STATE ";
const BOARD_COMMANDS = new Set(["CALL_NEXT", "START", "COMPLETE", "SKIP"]);

function parseJson(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function invalid(line, reason) {
  return { kind: "malformed", line, reason };
}

/**
 * Parse one serial line.
 *
 * @returns
 *   { kind: "blank" }
 * | { kind: "unknown", line: string }
 * | { kind: "malformed", line: string, reason: string }
 * | { kind: "boot", boot: { board: string|null, fw: string|null, state: string|null } }
 * | { kind: "heartbeat", heartbeat: { uptimeMs: number|null, fw: string|null } }
 * | { kind: "event", event: { type: "OCCUPIED"|"VACANT", seq: number, uptimeMs: number|null, source: string|null } }
 * | { kind: "cmd", cmd: { name: "CALL_NEXT"|"START"|"COMPLETE"|"SKIP", seq: number, uptimeMs: number|null } }
 */
export function parseSerialLine(line) {
  // The LPUART emits NUL padding around a reset, so strip NULs before matching.
  const text = String(line ?? "")
    .replace(/\u0000/g, "")
    .trim();
  if (text.length === 0) return { kind: "blank" };

  if (text.startsWith(EVENT_PREFIX)) {
    const data = parseJson(text.slice(EVENT_PREFIX.length));
    if (!data) return invalid(text, "event payload is not a JSON object");
    if (data.v !== 1) return invalid(text, "unsupported event version");
    if (data.type !== "OCCUPIED" && data.type !== "VACANT") {
      return invalid(text, `unexpected event type: ${String(data.type)}`);
    }
    if (!Number.isInteger(data.seq) || data.seq < 1) {
      return invalid(text, "event seq must be a positive integer");
    }
    return {
      kind: "event",
      event: {
        type: data.type,
        seq: data.seq,
        uptimeMs: Number.isFinite(data.uptime_ms) ? data.uptime_ms : null,
        source: typeof data.source === "string" ? data.source : null,
      },
    };
  }

  if (text.startsWith(CMD_PREFIX)) {
    const data = parseJson(text.slice(CMD_PREFIX.length));
    if (!data) return invalid(text, "command payload is not a JSON object");
    if (data.v !== 1) return invalid(text, "unsupported command version");
    if (typeof data.cmd !== "string" || !BOARD_COMMANDS.has(data.cmd)) {
      return invalid(text, `unexpected command: ${String(data.cmd)}`);
    }
    if (!Number.isInteger(data.seq) || data.seq < 1) {
      return invalid(text, "command seq must be a positive integer");
    }
    return {
      kind: "cmd",
      cmd: {
        name: data.cmd,
        seq: data.seq,
        uptimeMs: Number.isFinite(data.uptime_ms) ? data.uptime_ms : null,
      },
    };
  }

  if (text.startsWith(HEARTBEAT_PREFIX)) {
    const data = parseJson(text.slice(HEARTBEAT_PREFIX.length));
    if (!data) return invalid(text, "heartbeat payload is not a JSON object");
    if (data.v !== 1) return invalid(text, "unsupported heartbeat version");
    return {
      kind: "heartbeat",
      heartbeat: {
        uptimeMs: Number.isFinite(data.uptime_ms) ? data.uptime_ms : null,
        fw: typeof data.fw === "string" ? data.fw : null,
      },
    };
  }

  if (text.startsWith(BOOT_PREFIX)) {
    const data = parseJson(text.slice(BOOT_PREFIX.length));
    if (!data) return invalid(text, "boot payload is not a JSON object");
    return {
      kind: "boot",
      boot: {
        board: typeof data.board === "string" ? data.board : null,
        fw: typeof data.fw === "string" ? data.fw : null,
        state: typeof data.state === "string" ? data.state : null,
      },
    };
  }

  // Debug output or a partially written line: ignore rather than fail the run.
  return { kind: "unknown", line: text };
}

/**
 * Serial line the bridge sends to the board to drive the LEDs.
 *
 * status: IDLE | CALLED | IN_CONSULTATION. online=false tells the board that
 * the bridge cannot reach the API, so it shows the offline blink.
 */
export function formatStateLine(state = {}) {
  const payload = {
    v: 1,
    room: typeof state.room === "string" ? state.room : "",
    online: Boolean(state.online),
    occupancy: typeof state.occupancy === "string" ? state.occupancy : "UNKNOWN",
    status: typeof state.status === "string" ? state.status : "IDLE",
    token: Number.isFinite(state.token) ? state.token : 0,
  };
  return `${STATE_PREFIX}${JSON.stringify(payload)}`;
}
