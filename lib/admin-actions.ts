"use server";

import { createHash, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import {
  ADMIN_COOKIE_NAME,
  ADMIN_SESSION_SECONDS,
  AdminAuthError,
  issueAdminToken,
  revokeAdminToken,
} from "./admin-auth";

const cookieOptions = (maxAge: number) => ({
  maxAge,
  path: "/",
  httpOnly: true,
  sameSite: "lax",
  secure: process.env.NODE_ENV === "production",
} as const);

const digest = (password: string) => createHash("sha256").update(password).digest();

export async function loginAction(formData: FormData): Promise<void> {
  const values = formData instanceof FormData ? formData.getAll("password") : [];
  const password = values[0];
  if (values.length !== 1 || typeof password !== "string" || !password || Buffer.byteLength(password) > 1024) {
    redirect("/admin/login?error=1");
  }
  const expected = process.env.ADMIN_PASSWORD;
  if (!expected) throw new AdminAuthError(503);
  if (!timingSafeEqual(digest(password), digest(expected))) redirect("/admin/login?error=1");

  const store = await cookies();
  const token = await issueAdminToken();
  await revokeAdminToken(store.get(ADMIN_COOKIE_NAME)?.value);
  store.set(ADMIN_COOKIE_NAME, token, cookieOptions(ADMIN_SESSION_SECONDS));
  redirect("/admin");
}

export async function logoutAction(): Promise<void> {
  const store = await cookies();
  await revokeAdminToken(store.get(ADMIN_COOKIE_NAME)?.value);
  store.set(ADMIN_COOKIE_NAME, "", cookieOptions(0));
  redirect("/admin/login");
}
