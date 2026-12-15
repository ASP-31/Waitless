/**
 * Queue actions triggered from the room board.
 *
 * The board only emits short commands (`CALL_NEXT`, `START`, `COMPLETE`,
 * `SKIP`). This client logs in as staff, resolves the room's doctor through
 * the existing hardware rooms endpoint, and uses the normal queue API so all
 * state-machine, audit and socket behaviour stays in one place in the API.
 */

const silentLogger = { info() {}, warn() {}, debug() {} };

const CALLABLE = ["WAITING", "NOTIFIED", "BOOKED", "DELAYED", "SKIPPED"];

function errorMessage(result) {
  return (
    result.body?.error?.message ??
    (result.text ? result.text.slice(0, 160) : `HTTP ${result.status}`)
  );
}

function entryToken(data) {
  return data?.entry?.appointment?.tokenNumber ?? 0;
}

export function createActionClient({
  apiBase,
  roomId,
  identifier,
  password,
  fetchImpl = fetch,
  logger = silentLogger,
} = {}) {
  if (!apiBase) throw new Error("apiBase is required");
  if (!roomId) throw new Error("roomId is required");
  if (!identifier || !password) {
    throw new Error("staff identifier and password are required for board actions");
  }

  let token = null;

  async function rawRequest(method, path, { body, auth = true } = {}) {
    const headers = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (auth && token) headers.authorization = `Bearer ${token}`;

    const response = await fetchImpl(`${apiBase}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    const text = await response.text().catch(() => "");
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, body: json, text };
  }

  async function login() {
    const result = await rawRequest("POST", "/auth/login", {
      body: { identifier, password },
      auth: false,
    });
    const accessToken = result.body?.data?.accessToken;
    if (result.status < 200 || result.status >= 300 || typeof accessToken !== "string") {
      throw new Error(`staff login failed (HTTP ${result.status}): ${errorMessage(result)}`);
    }
    token = accessToken;
    logger.debug("staff login ok (access token updated)");
    return token;
  }

  async function authedRequest(method, path, body) {
    if (!token) await login();
    let result = await rawRequest(method, path, { body });
    if (result.status === 401) {
      // Access tokens are short-lived; re-login once and retry the action.
      token = null;
      await login();
      result = await rawRequest(method, path, { body });
    }
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`${method} ${path} failed (HTTP ${result.status}): ${errorMessage(result)}`);
    }
    return result.body?.data;
  }

  async function getRoom() {
    const data = await authedRequest("GET", "/hardware/rooms");
    const rooms = data?.rooms ?? [];
    const room = rooms.find((item) => item.code === roomId) ?? rooms.find((item) => item.id === roomId);
    if (!room) throw new Error(`room not found: ${roomId}`);
    return room;
  }

  async function getEntries(doctorId) {
    const data = await authedRequest("GET", `/queue/${encodeURIComponent(doctorId)}`);
    return data?.entries ?? [];
  }

  function currentStatus(entries) {
    if (entries.some((entry) => entry.status === "IN_CONSULTATION")) return "IN_CONSULTATION";
    if (entries.some((entry) => entry.status === "CALLED")) return "CALLED";
    return "IDLE";
  }

  function pickTarget(entries, statuses) {
    return (
      entries
        .filter((entry) => statuses.includes(entry.status))
        .sort((a, b) => (a.position ?? 999) - (b.position ?? 999))[0] ?? null
    );
  }

  /** Minimal room/queue snapshot the board needs to drive its LED. */
  async function fetchState() {
    const room = await getRoom();
    const base = { room: room.code ?? roomId, online: true, occupancy: room.occupancy ?? "UNKNOWN" };
    const doctorId = room.doctor?.id;
    if (!doctorId) {
      return { ...base, status: "IDLE", token: 0 };
    }
    const entries = await getEntries(doctorId);
    const active =
      entries.find((entry) => ["CALLED", "IN_CONSULTATION"].includes(entry.status)) ??
      pickTarget(entries, ["WAITING", "NOTIFIED", "DELAYED", "BOOKED"]) ??
      pickTarget(entries, ["SKIPPED"]);
    return {
      ...base,
      status: currentStatus(entries),
      token: active?.appointment?.tokenNumber ?? 0,
    };
  }

  /** Run one board command against the queue API. Never throws on API errors. */
  async function execute(command) {
    try {
      const room = await getRoom();
      const doctorId = room.doctor?.id;
      if (!doctorId) {
        return { ok: false, action: command, message: "No doctor is assigned to this room" };
      }
      const entries = await getEntries(doctorId);

      if (command === "CALL_NEXT") {
        if (entries.some((entry) => entry.status === "CALLED")) {
          return { ok: false, action: command, message: "A patient is already called" };
        }
        const target = pickTarget(entries, CALLABLE);
        if (!target) {
          return { ok: false, action: command, message: "No waiting patient to call" };
        }
        const data = await authedRequest("PATCH", `/queue/entries/${encodeURIComponent(target.id)}/call`);
        const tokenNumber = entryToken(data);
        return { ok: true, action: command, message: `Called token #${tokenNumber}`, token: tokenNumber };
      }

      if (command === "START") {
        if (entries.some((entry) => entry.status === "IN_CONSULTATION")) {
          return { ok: false, action: command, message: "A consultation is already running" };
        }
        const target = pickTarget(entries, ["CALLED"]);
        if (!target) {
          return { ok: false, action: command, message: "No called patient; call a patient first" };
        }
        const data = await authedRequest("PATCH", `/queue/entries/${encodeURIComponent(target.id)}/start`);
        const tokenNumber = entryToken(data);
        return { ok: true, action: command, message: `Started consultation for token #${tokenNumber}`, token: tokenNumber };
      }

      if (command === "COMPLETE") {
        const target = pickTarget(entries, ["IN_CONSULTATION"]);
        if (!target) {
          return { ok: false, action: command, message: "No consultation is running" };
        }
        const data = await authedRequest("PATCH", `/queue/entries/${encodeURIComponent(target.id)}/complete`);
        const tokenNumber = entryToken(data);
        return { ok: true, action: command, message: `Completed consultation for token #${tokenNumber}`, token: tokenNumber };
      }

      if (command === "SKIP") {
        const target = pickTarget(entries, ["CALLED"]) ?? pickTarget(entries, ["DELAYED"]);
        if (!target) {
          return { ok: false, action: command, message: "No called or delayed patient to skip" };
        }
        const data = await authedRequest("PATCH", `/queue/entries/${encodeURIComponent(target.id)}/skip`, {
          reason: "Skipped from room board",
        });
        const tokenNumber = entryToken(data);
        return { ok: true, action: command, message: `Skipped token #${tokenNumber}`, token: tokenNumber };
      }

      return { ok: false, action: command, message: `Unknown command: ${command}` };
    } catch (error) {
      return {
        ok: false,
        action: command,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return { execute, fetchState };
}
