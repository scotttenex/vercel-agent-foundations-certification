import "server-only";
import { readFile } from "node:fs/promises";
import { getContext } from "@vercel/oidc";
import { saveMemoryInputSchema } from "./admin-sandbox-contract";

export async function hasPrivateMemoryInput(input: unknown) {
  const parsed = saveMemoryInputSchema.safeParse(input);
  if (!parsed.success) return false;
  const text = `${parsed.data.key} ${parsed.data.text}`;
  const credentials = [process.env.ADMIN_PASSWORD, process.env.BYPASS_SECRET, process.env.AI_GATEWAY_API_KEY,
    process.env.KV_REST_API_TOKEN, process.env.UPSTASH_REDIS_REST_TOKEN, process.env.VERCEL_TOKEN,
    process.env.VERCEL_OIDC_TOKEN, getContext().headers?.["x-vercel-oidc-token"]];
  if (/\b(password|credential|api[ _-]?key|access[ _-]?token|private[ _-]?key)\b/i.test(text) ||
      /[^\s@]+@[^\s@]+\.[^\s@]+/.test(text) || credentials.some(value => value && text.includes(value))) return true;

  // Inspect an available file-backed token without invoking OIDC refresh.
  const tokenFile = process.env.VERCEL_OIDC_TOKEN_FILE;
  if (!tokenFile) return false;
  const fileToken = (await readFile(tokenFile, "utf8").catch(() => "")).trim();
  return Boolean(fileToken && text.includes(fileToken));
}
