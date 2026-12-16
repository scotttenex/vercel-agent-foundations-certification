import { NextResponse, type NextRequest } from "next/server";
import { ADMIN_COOKIE_NAME, AdminAuthError, requireAdminSession } from "@/lib/admin-auth";

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (pathname !== "/admin/login" && pathname !== "/admin/login/") {
    try {
      await requireAdminSession(request);
    } catch (error) {
      if (error instanceof AdminAuthError && error.status === 401) {
        return NextResponse.redirect(new URL("/admin/login", request.url), request.method === "POST" ? 303 : 307);
      }
      return new NextResponse("Admin authentication is temporarily unavailable.", {
        status: 503,
        headers: { "Cache-Control": "no-store" },
      });
    }
  }

  const response = NextResponse.next();
  if (request.method === "POST") {
    // Next's action cookie store deduplicates by name, even for different paths.
    // Expire the legacy path separately without masking the token needed by logout.
    const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
    response.headers.append("Set-Cookie", `${ADMIN_COOKIE_NAME}=; Path=/admin; Max-Age=0; HttpOnly; SameSite=Lax${secure}`);
  }
  return response;
}

export const config = {
  matcher: ["/admin/:path*"],
};
