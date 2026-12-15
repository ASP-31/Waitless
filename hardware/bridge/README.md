# WAITLESS serial-to-HTTP bridge

Reads the line protocol emitted by the FRDM-MCXN236 firmware on its USB VCOM
port, maps each event to the WAITLESS hardware contract, runs board queue
commands through the staff API, and writes room/queue state back to the board
to drive its RGB LED:

```text
SW2 press
  -> board WAITLESS_EVENT line (USB serial)
  -> this bridge (adds roomId, ts, persistent seq, optional HMAC)
  -> POST /api/v1/hardware/events
  -> existing staff dashboard / queue state

SW2 2/3/4 clicks or hold (CALL_NEXT / START / COMPLETE / SKIP)
  -> board WAITLESS_CMD line (USB serial)
  -> this bridge logs in as staff, reads /hardware/rooms + /queue/:doctorId
  -> PATCH /api/v1/queue/entries/:id/{call|start|complete|skip}
  -> WAITLESS_STATE line written back to the board (drives the LED)
```

The board has no wall clock, no room configuration and no network stack, so the
bridge supplies those fields instead of the firmware guessing them.

## Requirements

- Node.js 22+ (the repo targets Node 22).
- The WAITLESS API running on `http://localhost:4000` with seeded demo data.
- A room that exists in the database. `pnpm db:seed` creates `OPD-1` … `OPD-8`.
- For board commands: a staff account (`--email`/`--password`, or
  `BRIDGE_STAFF_EMAIL`/`BRIDGE_STAFF_PASSWORD`). Seed has
  `admin@waitless.local` / `Admin@12345`. Without credentials the bridge only
  forwards occupancy events and logs board commands as ignored.

## Install

```powershell
cd hardware/bridge
npm install
```

`serialport` is only loaded when reading a real port, so the tests and
`--stdin --dry-run` mode work without a board (and without `npm install`).

## Find the board's port

```powershell
node src/index.js --list
```

The FRDM-MCXN236 exposes an MCU-Link VCOM port (often `COM4`). Close any serial
monitor that already has the port open.

## Run

```powershell
node src/index.js --room OPD-1 --port COM4 --email admin@waitless.local --password Admin@12345
```

Useful options:

| Option | Meaning |
| --- | --- |
| `--room <code>` | Backend room code/id; required. Must exist in the DB. |
| `--port <path>` | Serial port, e.g. `COM4`. |
| `--baud <rate>` | Default `115200`. |
| `--api <url>` | Default `http://localhost:4000/api/v1/hardware/events`. |
| `--api-base <url>` | API base for staff login and queue actions; default is `--api` without `/hardware/events`. |
| `--email <id>` | Staff email/phone for board queue actions. |
| `--password <pw>` | Staff password for board queue actions. |
| `--poll-ms <ms>` | Queue state poll interval; default `3000`, `0` disables. |
| `--state <file>` | Sequence state; default `hardware/bridge/.state/<room>.json`. |
| `--hmac-secret <s>` | Sign each event (see below). |
| `--stdin` | Read protocol lines from stdin instead of a port. |
| `--dry-run` | Print the payload instead of POSTing it. |
| `--list` | List serial ports and exit. |

Environment defaults: `BRIDGE_ROOM_ID`, `BRIDGE_PORT`, `BRIDGE_BAUD`,
`BRIDGE_API_URL`, `BRIDGE_API_BASE`, `BRIDGE_STAFF_EMAIL`,
`BRIDGE_STAFF_PASSWORD`, `BRIDGE_POLL_MS`, `BRIDGE_STATE_FILE`,
`DEVICE_HMAC_SECRET`. Set `BRIDGE_DEBUG=1` for extra logging. The bridge does
**not** read `.env` automatically; set the variable in the shell or pass the
flag.

Never commit real passwords; pass them in the shell or environment.

## Mapping

| Serial line | What the bridge does |
| --- | --- |
| `WAITLESS_BOOT {...}` | Not posted; remembers `fw` for provenance and pushes `WAITLESS_STATE` to the board. |
| `WAITLESS_EVENT {"type":"OCCUPIED",...}` | POST `{ v:1, roomId, type:"OCCUPIED", ts, seq, payload }` to `/hardware/events`. |
| `WAITLESS_HEARTBEAT {...}` | POST `{ v:1, roomId, type:"HEARTBEAT", ts, seq, payload }`. |
| `WAITLESS_CMD {"cmd":"CALL_NEXT"|"START"|"COMPLETE"|"SKIP",...}` | Runs the queue action (below) and pushes `WAITLESS_STATE`. |

### Board commands

| Command | Target entry in `GET /queue/:doctorId` | API call |
| --- | --- | --- |
| `CALL_NEXT` | First by position in `WAITING`/`NOTIFIED`/`BOOKED`/`DELAYED`/`SKIPPED`; skipped if an entry is already `CALLED` | `PATCH /queue/entries/:id/call` |
| `START` | The `CALLED` entry; skipped if a consultation is already running | `PATCH /queue/entries/:id/start` |
| `COMPLETE` | The `IN_CONSULTATION` entry | `PATCH /queue/entries/:id/complete` |
| `SKIP` | The `CALLED` entry, otherwise the `DELAYED` entry | `PATCH /queue/entries/:id/skip` with `{ reason }` |

A command with no valid target (for example `START` when nobody is called)
returns `ok:false`; the bridge logs the reason, pushes fresh state and leaves
the queue unchanged. Staff tokens are cached; a 401 triggers one re-login.

### State pushed to the board

`WAITLESS_STATE {"v":1,"room":"OPD-1","online":true,"occupancy":"VACANT","status":"IDLE","token":3}`

`status` is `IN_CONSULTATION` if any entry is in consultation, else `CALLED` if
someone is called, else `IDLE`. `token` is the active/next token (0 when none).
The board LED uses only `online`, `status` and `occupancy`. The bridge sends
this line when the port opens, after boot, after each board command and on the
`--poll-ms` interval. If the API call fails, it sends
`{"v":1,"room":"...","online":false,...}` so the board blinks blue. In
`--stdin` mode the state line is printed to stdout instead of written to a port.

Example POST body:

```json
{
  "v": 1,
  "roomId": "OPD-1",
  "type": "OCCUPIED",
  "ts": 1765340000000,
  "seq": 1765340000000,
  "payload": {
    "uptime_ms": 4230,
    "source": "SW2_SIM",
    "board_seq": 7,
    "fw": "0.1.0-sim"
  }
}
```

## Sequence numbers

The backend deduplicates on `roomId:seq:type`. The firmware sequence restarts at
`1` on every reset, so forwarding it unchanged would drop the first events after
a reboot. The bridge therefore assigns its own sequence:

- stored in `hardware/bridge/.state/<room>.json` **before** the POST;
- always `max(last + 1, Date.now())`, so it is monotonic across board resets and
  bridge restarts, and the wall clock is a safe floor if the state file is lost;
- reused unchanged on retries, so a timed-out POST that actually succeeded is
  deduplicated by the backend instead of creating a second event;
- the firmware's original number is preserved as `payload.board_seq`.

If the state file is deleted, sequence numbers jump to the current clock. They
remain effectively unique, but this is the documented fallback rather than a
guarantee across a machine whose clock moves backwards.

## Retries, errors and disconnects

- Network errors, HTTP 429 and HTTP 5xx: 3 attempts with 0.5 s / 1 s backoff.
- HTTP 4xx (unknown room, invalid signature, validation): no retry; the line is
  logged and dropped.
- Malformed or debug lines are ignored and logged at debug level. NUL padding
  emitted by the LPUART around a reset is stripped before parsing.
- If the serial port disappears, the bridge retries every 2 s until it returns.
- Events are processed one at a time to preserve occupancy order. A partially
  received line at disconnect is discarded when the port closes.

## Optional HMAC signing

The backend accepts unsigned events in development. To sign, use the same
`DEVICE_HMAC_SECRET` as the API:

```powershell
$env:DEVICE_HMAC_SECRET = "dev-device-secret-change-me"
node src/index.js --room OPD-1 --port COM4
```

The canonical string is `{v}.{roomId}.{type}.{ts}.{seq}`, matching
`hardware.service.ts`. Do not commit real secrets.

## Verified on hardware (2026-12-10)

With the firmware flashed to a connected FRDM-MCXN236 and the bridge running
against `COM4`, the following were observed:

- boot banner and 30 s `WAITLESS_HEARTBEAT` lines;
- `OCCUPIED` (`board_seq` 1) and `VACANT` (`board_seq` 2) lines from `SW2`;
- each line mapped to the documented payload with `roomId=OPD-1`, a `ts`,
  and a persistent `seq` (`--dry-run` printed the payloads).

The HTTP POST was **not** exercised against a live API: this machine has no
Postgres/Redis and Docker is not installed. The request/response handling is
covered by the injected-fetch tests below.

## Test without hardware

Pipe a synthetic session through the exact same parser/mapper:

```powershell
cd hardware/bridge
@'
WAITLESS_BOOT {"board":"FRDM-MCXN236","fw":"0.1.0-sim","state":"VACANT","seq_scope":"session"}
WAITLESS_EVENT {"v":1,"type":"OCCUPIED","seq":1,"uptime_ms":4210,"source":"SW2_SIM"}
WAITLESS_EVENT {"v":1,"type":"VACANT","seq":2,"uptime_ms":9000,"source":"SW2_SIM"}
WAITLESS_HEARTBEAT {"v":1,"uptime_ms":30000,"fw":"0.1.0-sim"}
'@ | node src/index.js --stdin --dry-run --room OPD-1
```

Remove `--dry-run` to POST to a running API. This is also how to demo the
integration when the board is not connected (clearly label it as simulated).

## Verify without the backend (Postgres not running)

`src/mock-server.js` is a dependency-free stand-in for
`POST /api/v1/hardware/events`. It performs the same validation, optional HMAC
check and `roomId:seq:type` dedupe, and keeps everything in memory. Use it to
exercise the real HTTP path while Postgres/Docker is unavailable.

Terminal 1:

```powershell
cd hardware/bridge
npm run mock
```

Terminal 2 (real board):

```powershell
cd hardware/bridge
node src/index.js --room OPD-1 --port COM4
```

Press `SW2`; the mock prints lines such as:

```text
accepted OCCUPIED room=OPD-1 seq=1765340000000 ts=1765340000000 signed=no payload={"uptime_ms":196066,"source":"SW2_SIM","board_seq":1}
```

Heartbeats are accepted every 30 s. A repeated `seq`/`type` returns
`200 {duplicate:true}` without creating a new event, mirroring the API.
Stop the mock before starting the real API, since both use port `4000`
(`MOCK_PORT` changes it, and `--api` points the bridge elsewhere).

The mock also implements the queue endpoints used by board commands: staff login
(`admin@waitless.local` / `Admin@12345`; override with `MOCK_STAFF_EMAIL` and
`MOCK_STAFF_PASSWORD`), `GET /hardware/rooms`, `GET /queue/:doctorId` and
`PATCH /queue/entries/:id/{call,start,complete,skip}` with three waiting demo
entries. `MOCK_ROOM_ID` changes the demo room (default `OPD-1`). Run the bridge with staff credentials to drive
the mock:

```powershell
npm run mock
# other terminal
node src/index.js --room OPD-1 --port COM4 --email admin@waitless.local --password Admin@12345
```

Press `SW2` twice to call the first demo token, three times to start it, four
times to complete it, or hold to skip. Without a board, pipe lines with
`--stdin` (add the staff flags; `--poll-ms 0` stops polling):

```powershell
@'
WAITLESS_BOOT {"board":"FRDM-MCXN236","fw":"0.2.0-sim","state":"VACANT","seq_scope":"session"}
WAITLESS_CMD {"v":1,"cmd":"CALL_NEXT","seq":1,"uptime_ms":2000}
'@ | node src/index.js --stdin --room OPD-1 --email admin@waitless.local --password Admin@12345 --poll-ms 0
```

The printed `WAITLESS_STATE` lines show `status:"CALLED"` and the mock logs the
queue call. The same flow runs without a backend using `--dry-run` (commands
are ignored because actions need the API).

To include HMAC, set the same `DEVICE_HMAC_SECRET` for both processes:

```powershell
$env:DEVICE_HMAC_SECRET = "dev-device-secret-change-me"
npm run mock
# other terminal
$env:DEVICE_HMAC_SECRET = "dev-device-secret-change-me"
node src/index.js --room OPD-1 --port COM4 --email admin@waitless.local --password Admin@12345
```

## Automated tests

```powershell
cd hardware/bridge
npm test
```

Covers line parsing (events, heartbeat, boot, board commands, state lines),
malformed input, state persistence across board resets and bridge restarts,
payload mapping, retry/backoff, no-retry on 4xx, HMAC signing, the
`--stdin --dry-run` CLI path, board command execution and state push (with an
offline fallback), the full call → start → complete and skip flows against the
mock server, staff login failure handling, and the mock server endpoints.

## Backend quick start

From the repository root:

```powershell
pnpm install
Copy-Item .env.example .env
pnpm infra:up
pnpm db:migrate
pnpm db:seed
pnpm --filter @waitless/api dev
```

`pnpm infra:up` needs Docker Desktop. Without it, use the mock server above.
After `pnpm install`, run `pnpm --filter @waitless/api db:generate` once so
`@prisma/client` exists even before the database is reachable.

Then run the bridge in another terminal. Check the admin hardware view or
`GET /api/v1/hardware/events?room=OPD-1` (staff auth) to confirm ingestion.

## Limitations

- One room per bridge process; run one instance per board/room.
- The current `POST /hardware/events` route has no staff authentication, so do
  not expose the API directly to an untrusted network.
- Board commands use a staff credential stored in the shell/environment on the
  PC. The board itself cannot make queue changes; if the bridge stops, the
  board stops sending commands and keeps its last LED state.
- The board must be flashed with firmware `0.2.0-sim` (or later) for commands
  and `WAITLESS_STATE` handling; `0.1.0-sim` ignores state and has no gestures.
- `uptime_ms` is not a wall-clock timestamp; `ts` comes from the PC clock.
- Occupancy is advisory; staff-confirmed consultation state remains
  authoritative.
