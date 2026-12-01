import type { NextConfig } from "next";

// SEC-17 response headers on every page and route (P6 security review finding S-02). Scripts are limited to this
// origin; inline scripts are still allowed because Next.js injects them and a per-request nonce would make every page
// dynamic (recorded as open in SECURITY-REVIEW.md). Images and realtime may come from the Supabase project only.
function securityHeaders() {
  const dev = process.env.NODE_ENV !== "production";
  let supabase = "";
  try { supabase = process.env.SUPABASE_URL ? new URL(process.env.SUPABASE_URL).origin : ""; } catch { supabase = ""; }
  const realtime = supabase ? `${supabase} ${supabase.replace(/^http/, "ws")}` : "";
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'", // inline styles are needed by the canvas library (SEC-17)
    `img-src 'self' blob: data:${supabase ? ` ${supabase}` : ""}`,
    `connect-src 'self'${realtime ? ` ${realtime}` : ""}${dev ? " ws: wss:" : ""}`,
    "font-src 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; ");
  return [
    { key: "Content-Security-Policy", value: csp },
    { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "X-Frame-Options", value: "DENY" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
  ];
}

const nextConfig: NextConfig = {
  // PGlite (WASM) is loaded only by the local `pglite:memory` dev database; keep it out of the bundle.
  serverExternalPackages: ["@electric-sql/pglite"],
  poweredByHeader: false,
  // SEC-12: share pages leak nothing through Referer, are never indexed and never cached. These come after the
  // site-wide headers so their Referrer-Policy (no-referrer) wins on /b and /f.
  async headers() {
    const shareHeaders = [
      { key: "Referrer-Policy", value: "no-referrer" },
      { key: "X-Robots-Tag", value: "noindex, nofollow" },
      { key: "Cache-Control", value: "no-store" },
    ];
    return [
      { source: "/:path*", headers: securityHeaders() },
      { source: "/b/:path*", headers: shareHeaders },
      { source: "/f/:path*", headers: shareHeaders }, // public forum (FH-1201)
      { source: "/api/share/:path*", headers: shareHeaders }, // the share API sets these too (SEC-12)
    ];
  },
};

export default nextConfig;
