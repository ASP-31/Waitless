#!/usr/bin/env node
/**
 * Minimal stand-in for the WAITLESS API used by the hardware bridge.
 *
 * The API needs PostgreSQL, which is not always available during hardware
 * bring-up. This server implements just enough of the contract to verify the
 * firmware + bridge over real HTTP:
 *   - POST /api/v1/hardware/events (validation, optional HMAC, dedupe)
 *   - POST /api/v1/auth/login (staff token)
 *   - GET  /api/v1/hardware/rooms
 *   - GET  /api/v1/queue/:doctorId
 *   - PATCH /api/v1/queue/entries/:id/{call|start|complete|skip}
 *
 * It is intentionally dependency-free and keeps state in memory only.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

const TYPES = new Set(["OCCUPIED", "VACANT", "HEARTBEAT"]);
const MOCK_TOKEN = "mock-staff-token";

const TRANSITIONS = {
  call: { from: new Set(["BOOKED", "WAITING", "NOTIFIED", "DELAYED", "SKIPPED"]), to: "CALLED" },
  start: { from: new Set(["CALLED"]), to: "IN_CONSULTATION" },
  complete: { from: new Set(["IN_CONSULTATION"]), to: "COMPLETED" },
  skip: { from: new Set(["CALLED", "DELAYED"]), to: "SKIPPED" },
};

function canonicalString(event) {
  return `${event.v ?? 1}.${event.roomId}.${event.type}.${event.ts ?? ""}.${event.seq ?? ""}`;
}

function validSignature(event, secret) {
  if (!event.sig) return true;
  const expected = createHmac("sha256", secret).update(canonicalString(event)).digest("hex");
  const provided = Buffer.from(String(event.sig), "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");
  return provided.length === expectedBuffer.length && timingSafeEqual(provided, expectedBuffer);
}

function defaultEntries() {
  return [1, 2, 3].map((tokenNumber) => ({
    id: `entry-${tokenNumber}`,
    position: tokenNumber,
    status: "WAITING",
    appointment: { tokenNumber, patient: { fullName: `Patient ${tokenNumber}` } },
  }));
}

/**
 * @param {{
 *   secret?: string|null,
 *   logger?: { info: Function, warn: Function },
 *   roomId?: string,
 *   identifier?: string,
 *   password?: string,
 *   entries?: Array<object>,
 * }} [options]
 */
export function createMockIngestServer({
  secret = null,
  logger = console,
  roomId = "OPD-1",
  identifier = "admin@waitless.local",
  password = "Admin@12345",
  entries = null,
} = {}) {
  const seen = new Set();
  const rooms = [
    {
      id: "room-1",
      code: roomId,
      name: `Room ${roomId}`,
      isActive: true,
      online: true,
      occupancy: "UNKNOWN",
      lastSeenAt: null,
      lastEvent: null,
      doctor: { id: "doctor-1", fullName: "Dr. Demo", department: "General Medicine" },
    },
  ];
  const queueEntries = (entries ?? defaultEntries()).map((entry) => structuredClone(entry));

  const stats = () => ({
    waiting: queueEntries.filter((e) => ["WAITING", "NOTIFIED", "DELAYED", "BOOKED"].includes(e.status)).length,
    called: queueEntries.filter((e) => e.status === "CALLED").length,
    inConsultation: queueEntries.filter((e) => e.status === "IN_CONSULTATION").length,
    completed: queueEntries.filter((e) => e.status === "COMPLETED").length,
    skipped: queueEntries.filter((e) => e.status === "SKIPPED").length,
    avgConsultMinutes: 12,
  });

  const server = createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const fail = (status, code, message) => send(status, { error: { code, message } });
    const authed = req.headers.authorization === `Bearer ${MOCK_TOKEN}`;
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;

    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body = null;
    if (raw.length > 0) {
      try {
        body = JSON.parse(raw);
      } catch {
        return fail(400, "BAD_REQUEST", "Invalid JSON");
      }
    }

    if (req.method === "GET" && path === "/api/v1/health") {
      return send(200, { status: "ok", mode: "hardware-mock", events: seen.size });
    }

    if (req.method === "POST" && path === "/api/v1/auth/login") {
      if (body?.identifier === identifier && body?.password === password) {
        return send(200, { data: { accessToken: MOCK_TOKEN } });
      }
      return fail(401, "INVALID_CREDENTIALS", "Invalid email/phone or password");
    }

    if (path.startsWith("/api/v1/hardware/rooms") && req.method === "GET") {
      if (!authed) return fail(401, "UNAUTHORIZED", "Authentication required");
      return send(200, { data: { rooms } });
    }

    const entryMatch = path.match(/^\/api\/v1\/queue\/entries\/([^/]+)\/(call|start|complete|skip)$/);
    if (entryMatch && req.method === "PATCH") {
      if (!authed) return fail(401, "UNAUTHORIZED", "Authentication required");
      const entry = queueEntries.find((item) => item.id === decodeURIComponent(entryMatch[1]));
      if (!entry) return fail(404, "NOT_FOUND", "Queue entry not found");
      const transition = TRANSITIONS[entryMatch[2]];
      if (!transition.from.has(entry.status)) {
        return fail(409, "INVALID_TRANSITION", `Cannot ${entryMatch[2]} an entry in status ${entry.status}`);
      }
      entry.status = transition.to;
      if (entryMatch[2] === "skip") entry.skippedReason = body?.reason ?? null;
      logger.info(`queue ${entryMatch[2]} entry=${entry.id} status=${entry.status}`);
      return send(200, { data: { entry } });
    }

    const queueMatch = path.match(/^\/api\/v1\/queue\/([^/]+)$/);
    if (queueMatch && req.method === "GET") {
      if (!authed) return fail(401, "UNAUTHORIZED", "Authentication required");
      if (decodeURIComponent(queueMatch[1]) !== "doctor-1") {
        return fail(404, "NOT_FOUND", "Doctor not found");
      }
      const current =
        queueEntries.find((e) => ["CALLED", "IN_CONSULTATION"].includes(e.status)) ?? null;
      return send(200, {
        data: {
          doctor: { id: "doctor-1", fullName: "Dr. Demo", room: rooms[0] },
          date: new Date().toISOString().slice(0, 10),
          entries: queueEntries,
          currentPatient: current,
          stats: stats(),
        },
      });
    }

    if (req.method === "POST" && path.startsWith("/api/v1/hardware/events")) {
      const event = body;
      if (
        !event ||
        typeof event.roomId !== "string" ||
        event.roomId.length === 0 ||
        !TYPES.has(event.type)
      ) {
        logger.warn("rejected: missing roomId or invalid type");
        return fail(400, "BAD_REQUEST", "Invalid hardware event");
      }

      if (!validSignature(event, secret)) {
        logger.warn("rejected: invalid HMAC signature");
        return fail(400, "BAD_REQUEST", "Invalid hardware event signature");
      }

      const seq = event.seq ?? Date.now();
      const dedupeKey = `${event.roomId}:${seq}:${event.type}`;
      if (seen.has(dedupeKey)) {
        logger.info(`duplicate ${event.type} room=${event.roomId} seq=${seq}`);
        return send(200, { duplicate: true, event: null });
      }

      seen.add(dedupeKey);
      const room = rooms.find((item) => item.code === event.roomId);
      if (!room) {
        logger.warn(`rejected: unknown room ${event.roomId}`);
        return fail(404, "NOT_FOUND", "Room not found");
      }
      const receivedAt = new Date().toISOString();
      room.lastSeenAt = receivedAt;
      room.lastEvent = { type: event.type, receivedAt };
      if (event.type === "OCCUPIED" || event.type === "VACANT") room.occupancy = event.type;

      logger.info(
        `accepted ${event.type} room=${event.roomId} seq=${seq} ts=${event.ts ?? "-"}` +
          ` signed=${event.sig ? "yes" : "no"} payload=${JSON.stringify(event.payload ?? {})}`,
      );
      return send(201, { duplicate: false, event: { roomId: event.roomId, type: event.type, seq } });
    }

    return fail(404, "NOT_FOUND", "Not found");
  });

  return {
    server,
    seen,
    rooms,
    entries: queueEntries,
    listen(port = 4000, host = "127.0.0.1") {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          resolve(server.address());
        });
      });
    },
    close() {
      // fetch/undici keeps sockets alive, and server.close() waits for them.
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function main() {
  const port = Number(process.env.MOCK_PORT ?? 4000);
  const secret = process.env.DEVICE_HMAC_SECRET || null;
  const roomId = process.env.MOCK_ROOM_ID || "OPD-1";
  const identifier = process.env.MOCK_STAFF_EMAIL || "admin@waitless.local";
  const password = process.env.MOCK_STAFF_PASSWORD || "Admin@12345";
  const mock = createMockIngestServer({ secret, roomId, identifier, password });

  await mock.listen(port);
  console.log(`hardware mock listening on http://127.0.0.1:${port}/api/v1/hardware/events`);
  console.log(`room=${roomId} staff=${identifier}`);
  console.log(`signatures: ${secret ? "required when present" : "unsigned events accepted"}`);
  console.log("Press Ctrl+C to stop. Use a real API instead by stopping this server.");

  const stop = () => {
    void mock.close().then(() => process.exit(0));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`mock server failed: ${error.message}`);
    process.exitCode = 1;
  });
}
