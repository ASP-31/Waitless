# Hardware Contract (Waitless)

## MQTT topics
- `waitless/rooms/{roomId}/occupancy` → `{ v:1, roomId, type:"OCCUPIED"|"VACANT", ts, seq, sig }`
- `waitless/rooms/{roomId}/heartbeat` → `{ v:1, ts, rssi, fw }`

## HTTP fallback
- `POST /api/v1/hardware/events` with same payload shape (`roomId`, `type`, `ts`, `seq`, optional `payload`)

## Auth & integrity
- Device auth via MQTT broker credentials/ACL (Mosquitto config in `infra/mosquitto/`)
- Optional HMAC-SHA256 body signature field `sig` using `DEVICE_HMAC_SECRET`.
  Canonical string: `{v}.{roomId}.{type}.{ts}.{seq}` (for example
  `1.OPD-1.VACANT.1760000000000.42`). Signature is optional for simulators but
  rejected when present and invalid.

## Idempotency & processing
- Events persisted with `dedupeKey` (`roomId:seq:type`) and unique index; replays ignored
- Same-state repeats inside `SENSOR_DEBOUNCE_SECONDS` (default 5) are dropped as flapping
- Backend records events and treats occupancy as staff-assist hints (not authoritative patient identity)
- Rooms are associated to doctors through `Doctor.roomId`; an unassigned room records the event with `doctorId = null`
- `VACANT` while the room's doctor has an `IN_CONSULTATION` entry sets `result = SUGGESTED_END` and emits `hardware:occupancy`
- Auto-complete only when `HARDWARE_AUTO_COMPLETE=true` and vacancy persists `AUTO_COMPLETE_DEBOUNCE_MINUTES`

## Failure modes
- Missing/unknown room: rejected (404) by HTTP ingest; MQTT subscriber logs and skips
- Duplicate seq/replay: accepted as duplicate/no-op
- Broker/device offline: heartbeat absence can be surfaced in admin views (future enhancement)

## Simulator
- `node hardware/simulator/publish.mjs --room OPD-1 --pattern in-out` (requires `mqtt` installed at repo root/api context or run with dependencies available)

## Serial bridge (FRDM-MCXN236 prototype)
- The board emits `WAITLESS_BOOT`, `WAITLESS_EVENT`, `WAITLESS_CMD` and
  `WAITLESS_HEARTBEAT` lines on its USB VCOM port at `115200` baud.
- `node hardware/bridge/src/index.js --room OPD-1 --port COM4` maps occupancy
  lines to `POST /api/v1/hardware/events`, supplying `roomId`, `ts` and a
  persistent `seq`.
- The firmware `seq` is session-only and is preserved as `payload.board_seq`;
  the bridge owns the backend sequence. See `hardware/bridge/README.md`.
- The heartbeat has no `rssi` because the bare board has no radio.

## Board commands (SW2 → queue actions)

The board has one button (`SW2`) and no display. Gestures emit a command line
instead of an occupancy event:

```text
WAITLESS_CMD {"v":1,"cmd":"CALL_NEXT","seq":1,"uptime_ms":5200}
```

| Gesture | `cmd` | Queue API call made by the bridge |
| --- | --- | --- |
| 2 clicks | `CALL_NEXT` | `PATCH /api/v1/queue/entries/:id/call` (next waiting entry) |
| 3 clicks | `START` | `PATCH /api/v1/queue/entries/:id/start` (the `CALLED` entry) |
| 4 clicks | `COMPLETE` | `PATCH /api/v1/queue/entries/:id/complete` (the `IN_CONSULTATION` entry) |
| Hold ≥ 1.5 s | `SKIP` | `PATCH /api/v1/queue/entries/:id/skip` (the `CALLED` or `DELAYED` entry) |
| 1 click | — | Existing occupancy toggle: `WAITLESS_EVENT` `OCCUPIED`/`VACANT` |
| 5+ clicks | — | Ignored |

- Commands are not sent to the hardware event endpoint. The bridge needs staff
  credentials (`--email`/`--password` or `BRIDGE_STAFF_EMAIL` /
  `BRIDGE_STAFF_PASSWORD`) and uses the normal staff API, so the state machine,
  audit log, notifications and socket updates stay unchanged.
- A command with no valid target is logged and the queue is unchanged.
- `seq` is a session-only command counter (separate from the occupancy event
  counter).

## Board state (software → LEDs)

After boot, after every board command and on the poll interval (default 3 s),
the bridge writes a state line to the board:

```text
WAITLESS_STATE {"v":1,"room":"OPD-1","online":true,"occupancy":"VACANT","status":"IDLE","token":3}
```

- `status`: `IN_CONSULTATION` if any entry is in consultation, else `CALLED` if
  someone is called, else `IDLE`.
- `token`: the active or next token (0 when none). It is for logs/captures; the
  LED only uses `online`, `status` and `occupancy`.
- `online:false` is sent when the bridge cannot reach the API.
- LED meaning: green = idle/vacant, blue = called, red = in consultation (or
  occupancy `OCCUPIED`), blue blink = offline.
- The board receives this line over the LPUART4 RX interrupt. The main loop
  drops any partial line after a receive overrun or an overlong line.
- This state path only drives the LED; the authoritative queue state remains in
  the API and admin UI.

