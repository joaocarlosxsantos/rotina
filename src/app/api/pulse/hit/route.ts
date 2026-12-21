import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 512;
const FORWARD_TIMEOUT_MS = 2000;
const STATIC_EXTENSION_RE =
  /\.(?:png|jpe?g|gif|webp|avif|svg|ico|css|js|mjs|cjs|map|woff2?|ttf|eot|otf|json|xml|txt|webmanifest|pdf|mp4|webm)$/i;
const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

function noContent(): NextResponse {
  return new NextResponse(null, { status: 204, headers: NO_STORE_HEADERS });
}

function isSameOriginRequest(request: NextRequest): boolean {
  const secFetchSite = request.headers.get("sec-fetch-site");
  if (secFetchSite !== null && secFetchSite !== "same-origin") {
    return false;
  }

  const host = request.headers.get("host");
  const origin = request.headers.get("origin");

  if (origin !== null) {
    if (!host) return false;
    try {
      const originHost = new URL(origin).host.toLowerCase();
      return originHost === host.toLowerCase();
    } catch {
      return false;
    }
  }

  return secFetchSite === "same-origin";
}

function resolveCurrentOrigin(request: NextRequest): string | null {
  const origin = request.headers.get("origin");
  if (origin) {
    try {
      return new URL(origin).origin;
    } catch {
      return null;
    }
  }

  const host = request.headers.get("host");
  if (!host) return null;
  const proto = request.headers.get("x-forwarded-proto") ?? "https";
  return `${proto}://${host}`;
}

async function readLimitedBody(
  request: NextRequest,
  limitBytes: number,
): Promise<string | null> {
  if (!request.body) return null;

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limitBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

export function validateHitPath(rawPath: unknown): string | null {
  if (typeof rawPath !== "string") return null;
  const path = rawPath.trim();
  if (path.length < 1 || path.length > 256) return null;
  if (!path.startsWith("/") || path.startsWith("//")) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(path) || path.includes("..")) return null;

  const pathname = path.split("?")[0]?.split("#")[0] ?? path;
  if (pathname === "/api" || pathname.startsWith("/api/")) return null;
  if (pathname === "/_next" || pathname.startsWith("/_next/")) return null;
  if (STATIC_EXTENSION_RE.test(pathname)) return null;

  return path;
}

export async function handleHit(
  request: NextRequest,
  options: {
    ingestUrl?: string;
    siteKey?: string;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<NextResponse> {
  if (!isSameOriginRequest(request)) {
    return noContent();
  }

  const rawBody = await readLimitedBody(request, MAX_BODY_BYTES);
  if (!rawBody) {
    return noContent();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return noContent();
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return noContent();
  }

  const path = validateHitPath((parsed as Record<string, unknown>).path);
  if (!path) {
    return noContent();
  }

  const ingestUrl = (options.ingestUrl ?? process.env.PULSE_INGEST_URL)?.trim();
  const siteKey = (options.siteKey ?? process.env.PULSE_SITE_KEY)?.trim();
  if (!ingestUrl || !siteKey) {
    return noContent();
  }

  const currentOrigin = resolveCurrentOrigin(request);
  if (!currentOrigin) {
    return noContent();
  }

  try {
    const doFetch = options.fetchImpl ?? fetch;
    await doFetch(ingestUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: currentOrigin,
      },
      body: JSON.stringify({ siteKey, path }),
      signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
    });
  } catch {
    // Silencia erros de telemetria
  }

  return noContent();
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  return handleHit(request);
}
