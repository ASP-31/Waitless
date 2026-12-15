#!/usr/bin/env node
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createActionClient } from "./actions.js";
import { createBridge } from "./bridge.js";

const DEFAULT_API_URL = "http://localhost:4000/api/v1/hardware/events";
const DEFAULT_BAUD = 115200;
const DEFAULT_POLL_MS = 3000;
const RECONNECT_DELAY_MS = 2000;

const USAGE = `WAITLESS serial-to-HTTP bridge

Reads WAITLESS_EVENT / WAITLESS_HEARTBEAT / WAITLESS_CMD lines from the
FRDM-MCXN236 VCOM port, forwards occupancy to POST /api/v1/hardware/events,
runs board queue commands through the staff API, and writes WAITLESS_STATE
lines back to the board to drive its LEDs.

Usage:
  node src/index.js --room OPD-1 --port COM4 [options]
  node src/index.js --room OPD-1 --stdin       (test without hardware)
  node src/index.js --list                     (list serial ports)

Options:
  --room <code>       Backend room code/id; must exist (seed has OPD-1..OPD-8)
  --port <path>       Serial port, e.g. COM4
  --baud <rate>       Serial baud rate (default ${DEFAULT_BAUD})
  --api <url>         Event endpoint (default ${DEFAULT_API_URL})
  --api-base <url>    API base for staff login/queue actions
                      (default: event URL without /hardware/events)
  --email <id>        Staff email/phone for board queue actions
  --password <pw>     Staff password for board queue actions
  --poll-ms <ms>      Queue state poll interval (default ${DEFAULT_POLL_MS}, 0 disables)
  --state <file>      Sequence state file (default hardware/bridge/.state/<room>.json)
  --hmac-secret <s>   Sign payloads with DEVICE_HMAC_SECRET (or set the env var)
  --stdin             Read protocol lines from stdin instead of a serial port
  --dry-run           Print payloads without POSTing them
  --list              List serial ports and exit
  --help              Show this help

Environment defaults: BRIDGE_ROOM_ID, BRIDGE_PORT, BRIDGE_BAUD, BRIDGE_API_URL,
BRIDGE_API_BASE, BRIDGE_STAFF_EMAIL, BRIDGE_STAFF_PASSWORD, BRIDGE_POLL_MS,
BRIDGE_STATE_FILE, DEVICE_HMAC_SECRET.

Board commands need staff credentials (--email/--password). Without them the
bridge still forwards occupancy events and heartbeats, and logs board commands
as ignored.
`;

const logger = {
  info(message) {
    console.log(`[${new Date().toISOString()}] ${message}`);
  },
  warn(message) {
    console.warn(`[${new Date().toISOString()}] WARN ${message}`);
  },
  debug(message) {
    if (process.env.BRIDGE_DEBUG === "1") console.debug(`[${new Date().toISOString()}] ${message}`);
  },
};

function parseArgs(argv) {
  const options = {};
  const valueFlags = new Set([
    "room",
    "port",
    "baud",
    "api",
    "api-base",
    "email",
    "password",
    "poll-ms",
    "state",
    "hmac-secret",
  ]);

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) throw new Error(`unexpected argument: ${arg}`);

    const body = arg.slice(2);
    const equals = body.indexOf("=");
    const name = equals === -1 ? body : body.slice(0, equals);
    // Keep everything after the first `=` so secrets may contain `=`.
    const inlineValue = equals === -1 ? undefined : body.slice(equals + 1);

    if (name === "help" || name === "stdin" || name === "dry-run" || name === "list") {
      options[name] = true;
      continue;
    }

    if (!valueFlags.has(name)) throw new Error(`unknown option: --${name}`);

    const value = inlineValue ?? argv[++index];
    if (value === undefined) throw new Error(`missing value for --${name}`);
    options[name] = value;
  }

  return options;
}

function defaultStateFile(roomId) {
  const safeRoom = roomId.replace(/[^A-Za-z0-9._-]+/g, "_");
  return fileURLToPath(new URL(`../.state/${safeRoom}.json`, import.meta.url));
}

function deriveApiBase(apiUrl) {
  const suffix = "/hardware/events";
  return apiUrl.endsWith(suffix) ? apiUrl.slice(0, -suffix.length) : "http://localhost:4000/api/v1";
}

async function postJson(payload, { apiUrl }) {
  const response = await fetch(apiUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5000),
  });
  const body = await response.text().catch(() => "");
  return { status: response.status, body };
}

async function listPorts() {
  const { SerialPort } = await import("serialport");
  const ports = await SerialPort.list();
  if (ports.length === 0) {
    console.log("No serial ports found.");
    return;
  }
  for (const port of ports) {
    console.log(
      `${port.path}\t${port.manufacturer ?? ""}\t${port.friendlyName ?? port.pnpId ?? ""}`,
    );
  }
}

/**
 * Reopen the port after a disconnect so unplugging/replugging the board does
 * not require restarting the bridge.
 */
async function runSerial({ portPath, baudRate, onLine, shouldStop, onPort }) {
  const { SerialPort } = await import("serialport");
  let port = null;
  let handleStop = null;

  while (!shouldStop()) {
    try {
      port = new SerialPort({ path: portPath, baudRate, autoOpen: false });
      await new Promise((resolve, reject) => {
        port.open((error) => (error ? reject(error) : resolve()));
      });
      logger.info(`reading ${portPath} at ${baudRate} baud`);
      onPort?.(port);

      // Ctrl+C must close the port, otherwise the read loop waits forever.
      handleStop = () => {
        shouldStop();
        if (port?.isOpen) port.close();
      };
      process.once("SIGINT", handleStop);
      process.once("SIGTERM", handleStop);

      let buffer = "";
      port.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, "");
          buffer = buffer.slice(newline + 1);
          onLine(line);
          newline = buffer.indexOf("\n");
        }
      });

      await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        port.once("close", () => {
          logger.warn(`serial port ${portPath} closed; reconnecting`);
          finish();
        });
        port.once("error", (error) => {
          logger.warn(`serial error: ${error.message}`);
          finish();
        });
      });
    } catch (error) {
      if (error && error.code === "ERR_MODULE_NOT_FOUND") {
        throw new Error(
          "serialport is not installed. Run `npm install` in hardware/bridge first, or use --stdin.",
        );
      }
      logger.warn(`cannot open ${portPath}: ${error.message}`);
    } finally {
      onPort?.(null);
      if (handleStop) {
        process.removeListener("SIGINT", handleStop);
        process.removeListener("SIGTERM", handleStop);
        handleStop = null;
      }
      if (port && port.isOpen) {
        await new Promise((resolve) => port.close(() => resolve()));
      }
      port = null;
    }

    if (!shouldStop()) await new Promise((resolve) => setTimeout(resolve, RECONNECT_DELAY_MS));
  }
}

async function runStdin(onLine) {
  logger.info("reading protocol lines from stdin");
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    await onLine(line);
  }
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  if (options.help) {
    console.log(USAGE);
    return;
  }

  if (options.list) {
    await listPorts();
    return;
  }

  const roomId = options.room ?? process.env.BRIDGE_ROOM_ID;
  const portPath = options.port ?? process.env.BRIDGE_PORT;
  const useStdin = Boolean(options["stdin"]);
  const dryRun = Boolean(options["dry-run"]);
  const baudRate = Number(options.baud ?? process.env.BRIDGE_BAUD ?? DEFAULT_BAUD);

  if (!roomId) {
    console.error(`--room is required (for example --room OPD-1)\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (!useStdin && !portPath) {
    console.error(`--port or --stdin is required\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (!Number.isFinite(baudRate) || baudRate <= 0) {
    console.error(`invalid baud rate: ${options.baud ?? process.env.BRIDGE_BAUD}`);
    process.exitCode = 2;
    return;
  }

  const stateFile = options.state ?? process.env.BRIDGE_STATE_FILE ?? defaultStateFile(roomId);
  const apiUrl = options.api ?? process.env.BRIDGE_API_URL ?? DEFAULT_API_URL;
  const apiBase = options["api-base"] ?? process.env.BRIDGE_API_BASE ?? deriveApiBase(apiUrl);
  const hmacSecret = options["hmac-secret"] ?? process.env.DEVICE_HMAC_SECRET ?? null;
  const email = options.email ?? process.env.BRIDGE_STAFF_EMAIL ?? "";
  const password = options.password ?? process.env.BRIDGE_STAFF_PASSWORD ?? "";
  const pollMsRaw = options["poll-ms"] ?? process.env.BRIDGE_POLL_MS ?? String(DEFAULT_POLL_MS);
  const pollMs = Number(pollMsRaw);
  if (!Number.isFinite(pollMs) || pollMs < 0) {
    console.error(`invalid poll interval: ${pollMsRaw}`);
    process.exitCode = 2;
    return;
  }

  const actionsEnabled = !dryRun && Boolean(email) && Boolean(password);
  const actions = actionsEnabled
    ? createActionClient({ apiBase, roomId, identifier: email, password, logger })
    : null;
  if (!dryRun && !actionsEnabled) {
    logger.warn(
      "no staff credentials (--email/--password); board commands will be ignored, only occupancy events are sent",
    );
  }

  const post = dryRun
    ? async (payload) => {
        console.log(JSON.stringify(payload));
        return { status: 200, dryRun: true };
      }
    : postJson;

  let currentPort = null;
  const writeLine = (line) => {
    if (currentPort?.isOpen) {
      currentPort.write(`${line}\r\n`);
      logger.debug(`sent to board: ${line}`);
    } else if (useStdin) {
      console.log(line);
    }
  };

  const bridge = createBridge({
    roomId,
    apiUrl,
    stateFile,
    hmacSecret,
    post,
    actions,
    writeLine,
    logger,
  });

  logger.info(
    `room=${roomId} api=${dryRun ? "dry-run (no POST)" : apiUrl} state=${stateFile} signing=${
      hmacSecret ? "on" : "off"
    } actions=${actionsEnabled ? `on (${apiBase})` : "off"}`,
  );

  // Process one line at a time so retries cannot reorder occupancy events.
  let queue = Promise.resolve();
  const onLine = (line) => {
    queue = queue.then(async () => {
      const result = await bridge.handleLine(line);
      if (result.status === "ignored" && result.kind === "malformed") {
        logger.debug(`ignored: ${result.reason}`);
      }
      return result;
    });
    return queue;
  };

  const enqueueStatePush = () => {
    queue = queue.then(() => bridge.pushState());
  };

  let pollTimer = null;
  if (actions && pollMs > 0) {
    pollTimer = setInterval(enqueueStatePush, pollMs);
    pollTimer.unref?.();
  }
  const stopPolling = () => {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  };

  let stopping = false;

  if (useStdin) {
    // Ctrl+C closes stdin, which ends the readline loop.
    process.once("SIGINT", () => process.stdin.destroy());
    process.once("SIGTERM", () => process.stdin.destroy());
    await runStdin(onLine);
    stopPolling();
    await queue;
    return;
  }

  await runSerial({
    portPath,
    baudRate,
    onLine,
    shouldStop: () => stopping,
    onPort: (port) => {
      currentPort = port;
      // Push the current queue state as soon as the board port opens.
      if (port) enqueueStatePush();
    },
  });
  stopPolling();
  await queue;
}

main().catch((error) => {
  console.error(`bridge failed: ${error.message}`);
  process.exitCode = 1;
});
