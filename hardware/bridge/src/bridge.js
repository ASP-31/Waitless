import { formatStateLine, parseSerialLine } from "./protocol.js";
import { SequenceStore } from "./sequence-store.js";
import { signPayload } from "./sign.js";

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_MS = 500;

const silentLogger = {
  info() {},
  warn() {},
  debug() {},
};

function provenanceOf({ uptimeMs, source, boardSeq, fw }) {
  const provenance = {};
  if (uptimeMs !== null && uptimeMs !== undefined) provenance.uptime_ms = uptimeMs;
  if (source) provenance.source = source;
  if (boardSeq !== undefined) provenance.board_seq = boardSeq;
  if (fw) provenance.fw = fw;
  return provenance;
}

/**
 * Build the serial-line -> backend-event mapping.
 *
 * `post(payload, { apiUrl })` must return `{ status: number }` and is injected
 * so the bridge can be tested without a network or serial port.
 */
export function createBridge({
  roomId,
  apiUrl = "http://localhost:4000/api/v1/hardware/events",
  stateFile = null,
  hmacSecret = null,
  post,
  actions = null,
  writeLine = null,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  logger = silentLogger,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  retryBaseMs = DEFAULT_RETRY_BASE_MS,
} = {}) {
  if (!roomId) throw new Error("roomId is required");
  if (typeof post !== "function") throw new Error("post(payload) is required");

  const sequences = new SequenceStore({ file: stateFile, now });
  if (sequences.warning) logger.warn(sequences.warning);

  let firmware = null;

  /**
   * Push the current room/queue state to the board so its LEDs match the
   * software. Falls back to an offline state line when the API is unreachable.
   */
  async function pushState() {
    if (!actions || typeof actions.fetchState !== "function" || typeof writeLine !== "function") {
      return { status: "skipped" };
    }
    try {
      const state = await actions.fetchState();
      writeLine(formatStateLine(state));
      return { status: "sent", state };
    } catch (error) {
      writeLine(formatStateLine({ room: roomId, online: false }));
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(`state push failed: ${message}`);
      return { status: "offline", error: message };
    }
  }

  async function sendWithRetry(payload) {
    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const response = await post(payload, { apiUrl });
        const status = Number(response?.status);

        if (status >= 200 && status < 300) {
          return {
            status: "sent",
            payload,
            attempts: attempt,
            httpStatus: status,
            dryRun: Boolean(response?.dryRun),
          };
        }

        // A validation/auth/room error will not become valid by retrying.
        if (status >= 400 && status < 500 && status !== 429) {
          return {
            status: "rejected",
            payload,
            attempts: attempt,
            httpStatus: status,
            body: typeof response?.body === "string" ? response.body : null,
          };
        }

        lastError = new Error(`HTTP ${status}`);
      } catch (error) {
        lastError = error;
      }

      if (attempt < maxAttempts) {
        await sleep(retryBaseMs * 2 ** (attempt - 1));
      }
    }

    return {
      status: "failed",
      payload,
      attempts: maxAttempts,
      error: lastError instanceof Error ? lastError.message : String(lastError),
    };
  }

  async function handleLine(line) {
    const parsed = parseSerialLine(line);

    if (parsed.kind === "blank" || parsed.kind === "unknown") {
      return { status: "ignored", kind: parsed.kind };
    }

    if (parsed.kind === "malformed") {
      logger.warn(`ignoring malformed line (${parsed.reason})`);
      return { status: "ignored", kind: "malformed", reason: parsed.reason };
    }

    if (parsed.kind === "boot") {
      if (parsed.boot.fw) firmware = parsed.boot.fw;
      logger.info(
        `board boot: ${parsed.boot.board ?? "unknown board"} fw=${parsed.boot.fw ?? "unknown"} state=${parsed.boot.state ?? "unknown"}`,
      );
      await pushState();
      return { status: "boot", boot: parsed.boot };
    }

    if (parsed.kind === "cmd") {
      const command = parsed.cmd.name;
      if (!actions || typeof actions.execute !== "function") {
        logger.warn(`board command ${command} ignored: no staff credentials configured`);
        return { status: "ignored", kind: "cmd", cmd: command, reason: "no actions configured" };
      }

      let result;
      try {
        result = await actions.execute(command);
      } catch (error) {
        result = {
          ok: false,
          action: command,
          message: error instanceof Error ? error.message : String(error),
        };
      }

      if (result?.ok) {
        logger.info(`command ${command} ok: ${result.message ?? ""}`);
      } else {
        logger.warn(`command ${command} failed: ${result?.message ?? "unknown error"}`);
      }
      await pushState();
      return { status: result?.ok ? "action" : "action-failed", cmd: command, result };
    }

    const ts = Math.floor(now());
    const seq = sequences.reserve();

    const isHeartbeat = parsed.kind === "heartbeat";
    const payload = isHeartbeat
      ? {
          v: 1,
          roomId,
          type: "HEARTBEAT",
          ts,
          seq,
          payload: provenanceOf({
            uptimeMs: parsed.heartbeat.uptimeMs,
            source: "FIRMWARE_HEARTBEAT",
            fw: parsed.heartbeat.fw ?? firmware,
          }),
        }
      : {
          v: 1,
          roomId,
          type: parsed.event.type,
          ts,
          seq,
          payload: provenanceOf({
            uptimeMs: parsed.event.uptimeMs,
            source: parsed.event.source ?? "SW2_SIM",
            boardSeq: parsed.event.seq,
            fw: firmware,
          }),
        };

    if (hmacSecret) payload.sig = signPayload(payload, hmacSecret);

    const result = await sendWithRetry(payload);

    if (result.status === "sent") {
      const verb = result.dryRun ? "dry-run" : "sent";
      logger.info(`${verb} ${payload.type} seq=${payload.seq} (HTTP ${result.httpStatus})`);
    } else if (result.status === "rejected") {
      const detail = result.body ? ` body=${result.body.slice(0, 200)}` : "";
      logger.warn(
        `backend rejected ${payload.type} seq=${payload.seq} (HTTP ${result.httpStatus}); not retrying${detail}`,
      );
    } else {
      logger.warn(`failed to send ${payload.type} seq=${payload.seq}: ${result.error}`);
    }

    return result;
  }

  return { handleLine, sequences, pushState };
}
