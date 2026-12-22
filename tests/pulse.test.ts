import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { handleHealth } from "../src/app/api/health/route";
import { handleHit } from "../src/app/api/pulse/hit/route";
import { handleSnapshot } from "../src/app/api/pulse/snapshot/route";
import { activities, calendarAccounts, completions, routines, userSettings } from "../src/db/schema";
import { buildPulseSnapshot } from "../src/lib/pulse-snapshot";
import { withDatabase } from "./helpers";

const VALID_SECRET = "pulse-report-secret-with-at-least-32-chars";

function assertExactKeys(obj: Record<string, unknown>, allowedKeys: string[], label: string) {
  const actual = Object.keys(obj).sort();
  const allowed = new Set(allowedKeys);
  for (const key of actual) {
    assert.ok(allowed.has(key), `${label} possui chave extra proibida: ${key}`);
  }
}

test("GET /api/health retorna 200 healthy com Cache-Control: no-store quando banco responde", async () => {
  await withDatabase(async (db) => {
    const res = await handleHealth(async () => db);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await res.json(), { ok: true, status: "healthy" });
  });
});

test("GET /api/health retorna 503 unhealthy sem vazar erro bruto em falha ou timeout", async () => {
  const resError = await handleHealth(async () => {
    throw new Error("postgres://user:super-secret-pass@db.internal:5432/rotina");
  });
  assert.equal(resError.status, 503);
  assert.equal(resError.headers.get("Cache-Control"), "no-store");
  const errorText = await resError.text();
  assert.deepEqual(JSON.parse(errorText), { ok: false, status: "unhealthy" });
  assert.ok(!errorText.includes("super-secret-pass"));

  const resTimeout = await handleHealth(
    () => new Promise(() => {}),
    20,
  );
  assert.equal(resTimeout.status, 503);
  assert.equal(resTimeout.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await resTimeout.json(), { ok: false, status: "unhealthy" });
});

test("GET /api/pulse/snapshot rejeita 401 com no-store quando token está ausente, inválido ou segredo < 32 chars", async () => {
  const resolveDb = async () => {
    throw new Error("não deveria consultar o banco");
  };

  const cases: { headers: Record<string, string>; secret: string }[] = [
    { headers: {}, secret: VALID_SECRET },
    { headers: { authorization: "Basic abc" }, secret: VALID_SECRET },
    { headers: { authorization: `Bearer ${"x".repeat(VALID_SECRET.length)}` }, secret: VALID_SECRET },
    { headers: { authorization: `Bearer ${VALID_SECRET}` }, secret: "short-secret-under-32" },
  ];

  for (const c of cases) {
    const req = new NextRequest("https://rotina.exemplo.test/api/pulse/snapshot", {
      headers: c.headers,
    });
    const res = await handleSnapshot(req, { resolveDb, secret: c.secret });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await res.json(), { error: "unauthorized" });
  }
});

test("GET /api/pulse/snapshot retorna 200 PulseProductSnapshotV1 estrito sem vazar refreshTokenEnc", async () => {
  await withDatabase(async (db) => {
    await db.execute(sql`truncate calendar_accounts, user_settings, completions, activities, routines restart identity cascade`);

    const now = new Date("2026-12-21T15:00:00.000Z");
    const todayUser = "user-today";
    const weekUser = "user-week";
    const baselineUser = "user-old-baseline";

    const r1 = randomUUID();
    const r2 = randomUUID();
    const rArchived = randomUUID();
    const a1 = randomUUID();
    const aArchived = randomUUID();

    await db.insert(userSettings).values([
      { userId: todayUser, petKind: "gato", updatedAt: new Date("2026-12-21T10:00:00.000Z") },
      { userId: weekUser, petKind: "original", updatedAt: new Date("2026-12-18T10:00:00.000Z") },
      { userId: baselineUser, petKind: "dragao", updatedAt: new Date("2025-01-10T10:00:00.000Z") },
    ]);

    await db.insert(routines).values([
      { id: r1, userId: todayUser, name: "Manhã", weekdays: 127, createdAt: new Date("2026-12-21T10:05:00.000Z") },
      { id: r2, userId: weekUser, name: "Noite", weekdays: 127, createdAt: new Date("2026-12-18T10:05:00.000Z") },
      { id: rArchived, userId: baselineUser, name: "Antiga", weekdays: 127, archivedAt: new Date("2026-01-01T00:00:00.000Z"), createdAt: new Date("2025-01-10T10:05:00.000Z") },
    ]);

    await db.insert(activities).values([
      { id: a1, userId: todayUser, routineId: r1, name: "Água", createdAt: new Date("2026-12-21T10:10:00.000Z") },
      { id: aArchived, userId: weekUser, routineId: r2, name: "Arquivada", archivedAt: new Date("2026-12-19T00:00:00.000Z"), createdAt: new Date("2026-12-18T10:10:00.000Z") },
    ]);

    await db.insert(completions).values([
      {
        id: randomUUID(),
        userId: todayUser,
        activityId: a1,
        day: "2026-12-21",
        points: 10,
        status: "completed",
        bonus: 0,
        eventOrder: 1,
        balanceAfter: 10,
      },
      {
        id: randomUUID(),
        userId: weekUser,
        activityId: aArchived,
        day: "2026-12-01",
        points: -5,
        status: "skipped",
        bonus: 0,
        eventOrder: 1,
        balanceAfter: 0,
      },
      {
        id: randomUUID(),
        userId: todayUser,
        activityId: a1,
        day: "2026-12-20",
        points: -5,
        status: "skipped",
        bonus: 0,
        eventOrder: 2,
        balanceAfter: 5,
      },
    ]);

    await db.insert(calendarAccounts).values({
      id: randomUUID(),
      userId: todayUser,
      googleSub: "sub-123",
      email: "segredo-email@exemplo.test",
      refreshTokenEnc: "SUPER-SECRET-REFRESH-TOKEN-DO-NOT-LEAK",
    });

    const req = new NextRequest("https://rotina.exemplo.test/api/pulse/snapshot", {
      headers: { authorization: `Bearer ${VALID_SECRET}` },
    });
    const res = await handleSnapshot(req, {
      resolveDb: async () => db,
      secret: VALID_SECRET,
      now,
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Cache-Control"), "no-store");

    const rawText = await res.text();
    assert.ok(!rawText.includes("refreshTokenEnc"));
    assert.ok(!rawText.includes("SUPER-SECRET-REFRESH-TOKEN-DO-NOT-LEAK"));
    assert.ok(!rawText.includes("segredo-email@exemplo.test"));

    const body = JSON.parse(rawText) as Awaited<ReturnType<typeof buildPulseSnapshot>>;
    assertExactKeys(
      body as unknown as Record<string, unknown>,
      ["schemaVersion", "generatedAt", "health", "kpis", "users", "userList", "series", "breakdowns", "adoption"],
      "root",
    );
    assert.equal(body.schemaVersion, 1);
    assert.equal(body.generatedAt, now.toISOString());
    assertExactKeys(body.health as unknown as Record<string, unknown>, ["dbOk", "latencyMs"], "health");
    assert.equal(body.health.dbOk, true);
    assert.ok(Number.isFinite(body.health.latencyMs) && body.health.latencyMs >= 0);

    assert.ok(body.users);
    assertExactKeys(
      body.users as unknown as Record<string, unknown>,
      ["total", "today", "last7d", "last30d", "onboardedPct", "active7d", "active30d", "dailyNew30d", "growthTimeline", "segments"],
      "users",
    );
    assert.equal(body.users.total, 3);
    assert.equal(body.users.today, 1);
    assert.equal(body.users.last7d, 2);
    assert.equal(body.users.last30d, 2);
    assert.equal(body.users.active7d, 1);
    assert.equal(body.users.active30d, 2);
    assert.equal(body.users.dailyNew30d.length, 30);
    assert.equal(body.users.growthTimeline.length, 365);
    assert.equal(body.users.growthTimeline[0].totalUsers, 1);
    assert.equal(body.users.growthTimeline[364].totalUsers, 3);
    assert.equal(body.users.segments?.length, 3);

    assert.ok(body.kpis);
    for (const kpi of body.kpis) {
      assertExactKeys(kpi as unknown as Record<string, unknown>, ["key", "label", "value", "format", "hint"], "kpi");
    }
    assert.equal(body.kpis.find((k) => k.key === "routines")?.value, 2);
    assert.equal(body.kpis.find((k) => k.key === "activities")?.value, 1);
    assert.equal(body.kpis.find((k) => k.key === "completions")?.value, 3);

    assert.ok(body.series);
    assert.deepEqual(
      body.series.map((s) => s.key),
      ["completions_daily_30d", "skips_daily_30d"],
    );
    for (const series of body.series) {
      assertExactKeys(series as unknown as Record<string, unknown>, ["key", "title", "subtitle", "unit", "points"], "series");
      assert.equal(series.points.length, 30);
      for (const point of series.points) {
        assertExactKeys(point as unknown as Record<string, unknown>, ["day", "value"], "series point");
      }
    }
    const completionsSeries = body.series[0];
    assert.equal(completionsSeries.points[28].value, 1); // 2026-12-20 (skip também conta como linha)
    assert.equal(completionsSeries.points[29].value, 1); // 2026-12-21
    assert.equal(completionsSeries.points[0].day, "2026-11-22");
    assert.equal(completionsSeries.points[29].day, "2026-12-21");
    const skipsSeries = body.series[1];
    assert.equal(skipsSeries.points[9].value, 1); // 2026-12-01 (dentro da janela 30d)
    assert.equal(skipsSeries.points[28].value, 1); // 2026-12-20
    assert.equal(skipsSeries.points[29].value, 0);
    assert.equal(skipsSeries.points.reduce((sum, p) => sum + p.value, 0), 2);

    assert.ok(body.breakdowns);
    assert.deepEqual(
      body.breakdowns.map((b) => b.key),
      ["completions_by_status", "activities_by_schedule", "pets_distribution"],
    );
    for (const breakdown of body.breakdowns) {
      assertExactKeys(breakdown as unknown as Record<string, unknown>, ["key", "title", "subtitle", "items"], "breakdown");
      assert.ok(breakdown.items.length <= 100);
      for (const item of breakdown.items) {
        assertExactKeys(item as unknown as Record<string, unknown>, ["label", "count"], "breakdown item");
        assert.ok(Number.isInteger(item.count) && item.count >= 0);
      }
    }
    const byStatus = body.breakdowns[0];
    assert.deepEqual(byStatus.items, [
      { label: "Concluídas", count: 1 },
      { label: "Puladas", count: 2 },
    ]);
    const bySchedule = body.breakdowns[1];
    assert.deepEqual(bySchedule.items, [
      { label: "Recorrentes (semana)", count: 0 },
      { label: "Data única", count: 0 },
      { label: "Herdam da rotina", count: 1 },
    ]);
    const pets = body.breakdowns[2];
    assert.equal(pets.items.reduce((sum, item) => sum + item.count, 0), 3);
    assert.ok(pets.items.some((item) => item.label === "Ursinho" && item.count === 1));
    assert.ok(pets.items.some((item) => item.label === "Gatinho" && item.count === 1));
    assert.ok(pets.items.some((item) => item.label === "Dragãozinho" && item.count === 1));

    assert.ok(body.adoption);
    const adoptionMap = new Map(body.adoption.map((a) => [a.key, a.value]));
    assert.equal(adoptionMap.get("routines_active"), 2);
    assert.equal(adoptionMap.get("activities_active"), 1);
    assert.equal(adoptionMap.get("completions_completed"), 1);
    assert.equal(adoptionMap.get("completions_skipped"), 2);
    assert.equal(body.adoption.find((a) => a.key === "completions_skipped")?.tone, "default");
    assert.equal(adoptionMap.get("calendar_accounts"), 1);
    assert.equal(adoptionMap.get("custom_pets"), 2);
  });
});

test("POST /api/pulse/hit sempre retorna 204, bloqueia cross-origin/payloads inválidos e encaminha hits válidos", async () => {
  const forwarded: { url: string; init: RequestInit }[] = [];
  const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    forwarded.push({ url: String(url), init: init ?? {} });
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  const opts = {
    ingestUrl: "https://mutano-pulse.vercel.app/api/v1/ingest/hit",
    siteKey: "rotina_site_key_123",
    fetchImpl: mockFetch,
  };

  // Cross-origin bloqueado
  const crossOriginReq = new NextRequest("https://rotina.exemplo.test/api/pulse/hit", {
    method: "POST",
    headers: {
      host: "rotina.exemplo.test",
      origin: "https://atacante.exemplo.test",
      "sec-fetch-site": "cross-site",
      "content-type": "application/json",
    },
    body: JSON.stringify({ path: "/rotinas" }),
  });
  const crossRes = await handleHit(crossOriginReq, opts);
  assert.equal(crossRes.status, 204);
  assert.equal(forwarded.length, 0);

  // Payload > 512 bytes descartado
  const hugeReq = new NextRequest("https://rotina.exemplo.test/api/pulse/hit", {
    method: "POST",
    headers: {
      host: "rotina.exemplo.test",
      origin: "https://rotina.exemplo.test",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    body: JSON.stringify({ path: "/rotinas", pad: "a".repeat(600) }),
  });
  assert.equal((await handleHit(hugeReq, opts)).status, 204);
  assert.equal(forwarded.length, 0);

  // Rotas descartadas (/api, /_next, estáticos, traversal)
  for (const badPath of ["/api/health", "/_next/static/chunk.js", "/icon.png", "/../etc/passwd", "sem-barra"]) {
    const req = new NextRequest("https://rotina.exemplo.test/api/pulse/hit", {
      method: "POST",
      headers: {
        host: "rotina.exemplo.test",
        origin: "https://rotina.exemplo.test",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ path: badPath }),
    });
    assert.equal((await handleHit(req, opts)).status, 204);
    assert.equal(forwarded.length, 0);
  }

  // Hit válido encaminhado
  const validReq = new NextRequest("https://rotina.exemplo.test/api/pulse/hit", {
    method: "POST",
    headers: {
      host: "rotina.exemplo.test",
      origin: "https://rotina.exemplo.test",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    body: JSON.stringify({ path: "/rotinas" }),
  });
  const validRes = await handleHit(validReq, opts);
  assert.equal(validRes.status, 204);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].url, opts.ingestUrl);
  assert.equal(forwarded[0].init.method, "POST");
  assert.deepEqual(JSON.parse(String(forwarded[0].init.body)), {
    siteKey: opts.siteKey,
    path: "/rotinas",
  });
  assert.equal((forwarded[0].init.headers as Record<string, string>).Origin, "https://rotina.exemplo.test");

  // Falha no fetch é silenciada e continua retornando 204
  const failRes = await handleHit(
    new NextRequest("https://rotina.exemplo.test/api/pulse/hit", {
      method: "POST",
      headers: {
        host: "rotina.exemplo.test",
        origin: "https://rotina.exemplo.test",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ path: "/" }),
    }),
    {
      ...opts,
      fetchImpl: (async () => {
        throw new Error("network down");
      }) as typeof fetch,
    },
  );
  assert.equal(failRes.status, 204);
});
