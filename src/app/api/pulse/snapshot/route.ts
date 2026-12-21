import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getDatabase, type Database } from "@/db/client";
import { buildPulseSnapshot } from "@/lib/pulse-snapshot";

export const dynamic = "force-dynamic";

const MIN_SECRET_LENGTH = 32;
const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

export function isAuthorizedSnapshotRequest(
  authorizationHeader: string | null,
  secret: string | undefined = process.env.PULSE_REPORT_SECRET,
): boolean {
  if (!secret || secret.length < MIN_SECRET_LENGTH) return false;
  if (!authorizationHeader) return false;

  const prefix = "Bearer ";
  if (!authorizationHeader.startsWith(prefix)) return false;

  const providedToken = authorizationHeader.slice(prefix.length);
  if (!providedToken) return false;

  const expectedBuf = Buffer.from(secret, "utf8");
  const providedBuf = Buffer.from(providedToken, "utf8");
  if (expectedBuf.length !== providedBuf.length) return false;

  return timingSafeEqual(providedBuf, expectedBuf);
}

export async function handleSnapshot(
  request: NextRequest,
  options: {
    resolveDb?: () => Promise<Database>;
    secret?: string;
    now?: Date;
  } = {},
): Promise<NextResponse> {
  const secret = options.secret ?? process.env.PULSE_REPORT_SECRET;
  if (!isAuthorizedSnapshotRequest(request.headers.get("authorization"), secret)) {
    return NextResponse.json(
      { error: "unauthorized" },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  try {
    const db = await (options.resolveDb ?? getDatabase)();
    const snapshot = await buildPulseSnapshot(db, options.now);
    return NextResponse.json(snapshot, {
      status: 200,
      headers: NO_STORE_HEADERS,
    });
  } catch {
    return NextResponse.json(
      { error: "unavailable" },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  return handleSnapshot(request);
}
