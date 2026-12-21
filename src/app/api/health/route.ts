import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDatabase, type Database } from "@/db/client";

export const dynamic = "force-dynamic";

const HEALTH_TIMEOUT_MS = 3000;
const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

export async function handleHealth(
  resolveDb: () => Promise<Database> = getDatabase,
  timeoutMs = HEALTH_TIMEOUT_MS,
): Promise<NextResponse> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("health_timeout")), timeoutMs);
    });

    const queryPromise = (async () => {
      const db = await resolveDb();
      await db.execute(sql`SELECT 1`);
    })();

    await Promise.race([queryPromise, timeoutPromise]);

    return NextResponse.json(
      { ok: true, status: "healthy" },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  } catch {
    return NextResponse.json(
      { ok: false, status: "unhealthy" },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function GET(): Promise<NextResponse> {
  return handleHealth();
}
