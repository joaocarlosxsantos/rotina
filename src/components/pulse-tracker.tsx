"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";

export function PulseTracker() {
  const pathname = usePathname();
  const lastSentPath = useRef<string | null>(null);

  useEffect(() => {
    if (!pathname || lastSentPath.current === pathname) return;
    lastSentPath.current = pathname;

    try {
      void fetch("/api/pulse/hit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: pathname }),
        keepalive: true,
      }).catch(() => {});
    } catch {
      // Silencia erros de telemetria
    }
  }, [pathname]);

  return null;
}
