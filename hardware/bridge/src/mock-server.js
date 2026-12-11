#!/usr/bin/env node
/**
 * Minimal stand-in for `POST /api/v1/hardware/events`.
 *
 * The API needs PostgreSQL, which is not always available during hardware
 * bring-up. This server implements just enough of the contract to verify the
 * firmware + bridge over real HTTP: validation, optional HMAC, dedupe on
 * `roomId:seq:type`, and the same 2xx/4xx responses.
 *
 * It is intentionally dependency-free and keeps state in memory only.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

const TYPES = new Set(["OCCUPIED", "VACANT", "HEARTBEAT"]);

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

/**
 * @param {{ secret?: string|null, logger?: { info: Function, warn: Function } }} [options]
 */
export function createMockIngestServer({ secret = null, logger = console } = {}) {
  const seen = new Set();

  const server = createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (req.method === "GET" && req.url === "/api/v1/health") {
      return send(200, { status: "ok", mode: "hardware-mock", events: seen.size });
    }

    if (req.method !== "POST" || !req.url?.startsWith("/api/v1/hardware/events")) {
      return send(404, { error: "Not found" });
    }

    let raw = "";
    for await (const chunk of req) raw += chunk;

    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      logger.warn("rejected: invalid JSON");
      return send(400, { error: "Invalid JSON" });
    }

    if (
      !event ||
      typeof event.roomId !== "string" ||
      event.roomId.length === 0 ||
      !TYPES.has(event.type)
    ) {
      logger.warn("rejected: missing roomId or invalid type");
      return send(400, { error: "Invalid hardware event" });
    }

    if (!validSignature(event, secret)) {
      logger.warn("rejected: invalid HMAC signature");
      return send(400, { error: "Invalid hardware event signature" });
    }

    const seq = event.seq ?? Date.now();
    const dedupeKey = `${event.roomId}:${seq}:${event.type}`;
    if (seen.has(dedupeKey)) {
      logger.info(`duplicate ${event.type} room=${event.roomId} seq=${seq}`);
      return send(200, { duplicate: true, event: null });
    }

    seen.add(dedupeKey);
    logger.info(
      `accepted ${event.type} room=${event.roomId} seq=${seq} ts=${event.ts ?? "-"}` +
        ` signed=${event.sig ? "yes" : "no"} payload=${JSON.stringify(event.payload ?? {})}`,
    );
    return send(201, { duplicate: false, event: { roomId: event.roomId, type: event.type, seq } });
  });

  return {
    server,
    seen,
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
  const mock = createMockIngestServer({ secret });

  await mock.listen(port);
  console.log(`hardware mock listening on http://127.0.0.1:${port}/api/v1/hardware/events`);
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
