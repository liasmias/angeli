import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Grundschutz für jede Antwort. Eine Content-Security-Policy fehlt noch
  // bewusst: next/font und Turnstile brauchen dafür eine Nonce im Proxy.
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
      {
        // Trikots und Screenshots: einen Tag lokal behalten, danach im
        // Hintergrund erneuern. Ein getauschtes Bild ist so am Folgetag da.
        source: "/:pfad(.*\\.(?:webp|png))",
        headers: [
          { key: "Cache-Control", value: "public, max-age=86400, stale-while-revalidate=604800" },
        ],
      },
    ];
  },
};

export default nextConfig;
