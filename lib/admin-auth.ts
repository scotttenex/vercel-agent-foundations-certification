import "server-only";

import { randomBytes, randomUUID } from "node:crypto";
import { cookies } from "next/headers";
import { hash, sessionKey } from "./shopping-session";

export const ADMIN_COOKIE_NAME = "admin_auth";
export const ADMIN_SESSION_SECONDS = 24 * 60 * 60;
export type AdminIdentity = { id: string; ownerHash: string; expiresAt: number; verifiedAt: number };

export class AdminAuthError extends Error {
  readonly status: 401 | 503;

  constructor(status: 401 | 503) {
    super(status === 401 ? "Admin sign-in required." : "Admin authentication is temporarily unavailable.");
    this.name = "AdminAuthError";
    this.status = status;
  }
}

const digestPattern = /^[a-f0-9]{64}$/;
const identityKey = (ownerHash: string) => `shipshop:admin:auth:${hash(sessionKey(ownerHash))}`;

async function redis(command: string[], signal?: AbortSignal): Promise<unknown> {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new AdminAuthError(503);

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(command),
      cache: "no-store",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new AdminAuthError(503);
    const payload = await response.json();
    if (payload.error || !("result" in payload)) throw new AdminAuthError(503);
    return payload.result;
  } catch {
    throw new AdminAuthError(503);
  }
}

export async function issueAdminToken(): Promise<string> {
  const token = randomBytes(32).toString("hex");
  const expiresAt = Date.now() + ADMIN_SESSION_SECONDS * 1000;
  const data = JSON.stringify({ id: randomUUID(), expiresAt });
  const result = await redis(["SET", identityKey(hash(token)), data, "PXAT", String(expiresAt), "NX"]);
  if (result !== "OK") throw new AdminAuthError(503);
  return token;
}

async function lookupIdentity(ownerHash: string, signal?: AbortSignal): Promise<Omit<AdminIdentity, "verifiedAt">> {
  if (!process.env.ADMIN_PASSWORD) throw new AdminAuthError(503);
  // As in shopping-session, route reads to the primary so logout is immediately visible.
  const raw = await redis(["EVAL", "return redis.call('GET', KEYS[1])", "1", identityKey(ownerHash)], signal);
  if (raw === null) throw new AdminAuthError(401);
  if (typeof raw !== "string") throw new AdminAuthError(503);

  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    throw new AdminAuthError(503);
  }
  if (typeof record?.id !== "string" || !record.id || !Number.isSafeInteger(record.expiresAt)) {
    throw new AdminAuthError(503);
  }
  return { id: record.id, ownerHash, expiresAt: record.expiresAt };
}

async function readByHash(ownerHash: string, expectedId?: string, signal?: AbortSignal): Promise<AdminIdentity> {
  // A slow positive reply can predate logout. Measure from lookup start and
  // retry only a stale, otherwise valid identity.
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted();
    const startedAt = Date.now();
    const identity = await lookupIdentity(ownerHash, signal);
    signal?.throwIfAborted();
    const now = Date.now();
    if (identity.expiresAt <= now || (expectedId !== undefined && identity.id !== expectedId)) {
      throw new AdminAuthError(401);
    }
    if (now - startedAt < 5000) return { ...identity, verifiedAt: startedAt };
  }
  throw new AdminAuthError(503);
}

// Durable steps recheck the saved identity without receiving the bearer cookie.
export async function readAdminIdentity(id: string, ownerHash: string, signal?: AbortSignal): Promise<AdminIdentity> {
  if (!id || typeof ownerHash !== "string" || !digestPattern.test(ownerHash)) throw new AdminAuthError(401);
  return readByHash(ownerHash, id, signal);
}

export async function requireAdminSession(request?: Request): Promise<AdminIdentity> {
  const prefix = `${ADMIN_COOKIE_NAME}=`;
  const token = request
    ? request.headers.get("cookie")?.split(/;\s*/).findLast(part => part.startsWith(prefix))?.slice(prefix.length)
    : (await cookies()).get(ADMIN_COOKIE_NAME)?.value;
  if (!token || !digestPattern.test(token)) throw new AdminAuthError(401);
  return readByHash(hash(token));
}

export async function revokeAdminToken(token: string | undefined): Promise<void> {
  if (!token || !digestPattern.test(token)) return;
  const removed = await redis(["DEL", identityKey(hash(token))]);
  if (removed !== 0 && removed !== 1) throw new AdminAuthError(503);
}
