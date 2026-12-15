# Waitless

Smart hospital appointment, queue and notification platform.

> Status: v1 complete. See `waitless-implementation-plan.md` for the roadmap, phase status and change log.

## Stack

| Layer | Tech |
| --- | --- |
| Web | React 19, Vite, TypeScript, Tailwind v4, shadcn/ui |
| API | Node 22, Express 5, TypeScript |
| Data | PostgreSQL 16, Prisma 6 |
| Realtime | Socket.IO |
| Jobs | Redis 7, BullMQ-compatible scheduler |
| Hardware | MQTT (Mosquitto), NXP FRDM-MCXN236 |

## Prerequisites

- Node.js 22.12+ (`node -v`)
- pnpm 10 (`npm i -g pnpm@10`)
- Docker Desktop (for Postgres, Redis, Mosquitto)

## Quick start

```bash
pnpm install
cp .env.example .env          # PowerShell: Copy-Item .env.example .env
pnpm infra:up                 # postgres + redis + mosquitto
pnpm db:migrate               # create schema
pnpm db:seed                  # demo hospital data
pnpm dev                      # api :4000, web :5173
```

Verify:

- API health — <http://localhost:4000/api/v1/health>
- Web app — <http://localhost:5173>

Seeded staff accounts:

- Admin — `admin@waitless.local` / `Admin@12345`
- Front desk — `frontdesk@waitless.local` / `Admin@12345`

## Screenshots

| Landing page | Admin dashboard |
| --- | --- |
| ![Landing page](docs/screenshots/01-landing.png) | ![Admin dashboard](docs/screenshots/02-admin-dashboard.png) |

| Admin appointments | Import CSV dialog |
| --- | --- |
| ![Admin appointments](docs/screenshots/03-admin-appointments.png) | ![Import CSV dialog](docs/screenshots/04-import-csv-dialog.png) |

| Queue management | Settings — hardware rooms |
| --- | --- |
| ![Queue management](docs/screenshots/05-admin-queue.png) | ![Settings hardware rooms](docs/screenshots/06-settings-hardware.png) |

The screenshots use the seeded demo data on a local stack (API on `:4000`, web on `:5173`).

## Repository layout

```
apps/api        Express + Prisma backend
apps/web        React frontend
packages/shared Shared enums, zod schemas, pure domain logic
hardware        NXP firmware notes, simulator, wiring docs
docs            ADRs, API/RBAC/state-machine/runbook docs, screenshots
infra           Docker service configuration
```

## Common commands

| Command | Purpose |
| --- | --- |
| `pnpm dev` | Run API + web with hot reload |
| `pnpm build` | Build both apps |
| `pnpm lint` / `pnpm typecheck` / `pnpm test` | Quality gates |
| `pnpm db:migrate` | Create/apply a dev migration |
| `pnpm db:seed` | Seed demo data |
| `pnpm db:reset` | Drop, migrate, seed |
| `pnpm db:studio` | Prisma Studio |
| `pnpm infra:down` | Stop containers (keeps volumes) |

## What is implemented

- Staff credential auth (Argon2id, rotating refresh cookie, rate limits) and patient name + mobile sessions.
- Department, doctor, room and weekly schedule management with availability generation.
- Remote/QR booking, walk-ins, per-doctor daily tokens and cancellation/reschedule.
- Queue call/start/complete/skip/requeue, ETA recalculation and a database-driven grace/delay/auto-skip scheduler.
- Socket.IO queue/appointment/notification updates and an in-app notification centre.
- Appointment swaps with same-day/same-doctor rules, expiry, consent and atomic exchange.
- MQTT + HTTP hardware ingest with room association hints and an admin hardware view.
- FRDM-MCXN236 prototype firmware `0.2.0-sim` (debounced SW2 occupancy toggle, queue gestures, heartbeat, state-driven RGB LED) and a serial-to-HTTP bridge in `hardware/bridge`.
- Admin analytics, CSV export and audit log visibility.
- Appointments CSV import with a downloadable template (see below).
- Hardware simulator: `node hardware/simulator/publish.mjs --room OPD-1 --pattern in-out`.

## Appointments CSV import

Open **Admin → Appointments** and click **Import CSV**. Each valid row becomes a walk-in booking and goes through the normal slot, token and audit rules. Failed rows are listed with their row number and reason; the other rows still import. The **Download template** button in the dialog saves `appointments-template.csv` with the correct headers and one example row.

CSV columns (case-insensitive header):

- Required: `patientName`, `patientPhone`, `slotStart`, and `doctorId` or `doctorName`.
- Optional: `notes`.
- `slotStart` is an ISO time, for example `2026-12-16T09:00:00+05:30`.
- The slot must be free and in the future. Maximum 500 rows per file.

## Hardware demo (FRDM-MCXN236)

Steps to run the full stack with the board:

1. Start the backend from the Quick start steps (Docker, migrate, seed, `pnpm dev`).
2. Install bridge dependencies once: `cd hardware/bridge` then `npm install`.
3. Find the board port: `node src/index.js --list` (often `COM4`).
4. Start the bridge from `hardware/bridge`:

   ```powershell
   node src/index.js --room OPD-1 --port COM4 --email admin@waitless.local --password Admin@12345
   ```

5. Open the admin page (Settings → Rooms & live occupancy) and watch the board actions.

SW2 gestures on the board:

| Gesture | Action |
| --- | --- |
| 1 click | Toggle simulated room occupancy (`OCCUPIED` / `VACANT`) |
| 2 clicks | Call the next waiting patient (`CALL_NEXT`) |
| 3 clicks | Start the consultation (`START`) |
| 4 clicks | Complete the consultation (`COMPLETE`) |
| Hold 1.5 s or more | Skip the called or delayed patient (`SKIP`) |

Board LED: green = idle, blue = a patient is called, red = consultation in progress or room occupied, blue blinking = bridge/API offline.

See `hardware/firmware/README.md` for the firmware and `hardware/bridge/README.md` for the bridge, serial protocol and tests.

## Troubleshooting

- **`docker` engine not running** — start Docker Desktop and wait for the whale icon.
- **Port already in use** — set `POSTGRES_PORT` / `REDIS_PORT` in `.env` and update `DATABASE_URL` / `REDIS_URL`.
- **Prisma client missing** — run `pnpm db:generate`.
- **pnpm blocks build scripts** — packages are allow-listed in `pnpm-workspace.yaml` under `onlyBuiltDependencies`.
- **Migration drift after pulling** — run `pnpm db:migrate`; the slot uniqueness index is a partial index created by migration SQL.
