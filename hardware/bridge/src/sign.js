import { createHmac } from "node:crypto";

/**
 * Canonical string used by the backend (`hardware.service.ts`):
 * `{v}.{roomId}.{type}.{ts}.{seq}`.
 */
export function canonicalString(payload) {
  return `${payload.v ?? 1}.${payload.roomId}.${payload.type}.${payload.ts ?? ""}.${payload.seq ?? ""}`;
}

/** Optional HMAC-SHA256 signature (`DEVICE_HMAC_SECRET`). */
export function signPayload(payload, secret) {
  return createHmac("sha256", secret).update(canonicalString(payload)).digest("hex");
}
