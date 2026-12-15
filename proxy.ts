import { NextResponse, type NextRequest } from "next/server";
import { decideAccess, LOGIN_PATH } from "@/src/auth/access-policy";
import { verifySessionToken } from "@/src/auth/session-token";

const AUTH_COOKIE_NAME = "budgetspin_session";

export async function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  const session = request.cookies.get(AUTH_COOKIE_NAME)?.value;
  const isAuthenticated = session ? await verifySessionToken(session) : false;

  switch (decideAccess(pathname, isAuthenticated)) {
    case "allow":
      return NextResponse.next();
    case "redirect-home":
      return NextResponse.redirect(new URL("/", request.url));
    case "unauthorized":
      // API clients (fetch, schedulers) get JSON they can handle, not a
      // redirect to an HTML login page.
      return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
    case "redirect-login": {
      const loginUrl = new URL(LOGIN_PATH, request.url);
      loginUrl.searchParams.set("next", `${pathname}${search}`);
      return NextResponse.redirect(loginUrl);
    }
  }
}

// Only build output and the exact favicon files skip the proxy. `/api` is no
// longer excluded: every API route goes through decideAccess, which lets
// through only the exact token-authenticated ingest paths
// (src/auth/access-policy.ts).
export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon\\.ico$|favicon\\.svg$).*)"]
};
