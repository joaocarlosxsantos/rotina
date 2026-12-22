import { sql } from "drizzle-orm";
import type { Database } from "@/db/client";
import { isPetKind, PET_CATALOG } from "./pets";

export interface PulseKpi {
  key: string;
  label: string;
  value: number;
  format?: "number" | "percent" | "ms" | "bytes";
  hint?: string;
}

export interface PulseDailyCount {
  day: string;
  count: number;
}

export interface PulseGrowthPoint {
  day: string;
  newUsers: number;
  totalUsers: number;
}

export interface PulseSegment {
  key: string;
  label: string;
  count: number;
}

export interface PulseUsersSnapshot {
  total: number;
  today: number;
  last7d: number;
  last30d: number;
  active7d?: number;
  active30d?: number;
  dailyNew30d: PulseDailyCount[];
  growthTimeline: PulseGrowthPoint[];
  segments?: PulseSegment[];
}

export interface PulseSeriesPoint {
  day: string;
  value: number;
}

export interface PulseSeries {
  key: string;
  title: string;
  subtitle?: string;
  unit?: string;
  points: PulseSeriesPoint[];
}

export interface PulseBreakdownItem {
  label: string;
  count: number;
}

export interface PulseBreakdown {
  key: string;
  title: string;
  items: PulseBreakdownItem[];
}

export interface PulseAdoptionItem {
  key: string;
  label: string;
  value: number;
  tone?: "default" | "ok" | "warn" | "danger";
}

export interface PulseProductSnapshotV1 {
  schemaVersion: 1;
  generatedAt: string;
  health: {
    dbOk: boolean;
    latencyMs: number;
  };
  kpis?: PulseKpi[];
  users?: PulseUsersSnapshot;
  series?: PulseSeries[];
  breakdowns?: PulseBreakdown[];
  adoption?: PulseAdoptionItem[];
}

function utcDayString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addUtcDays(date: Date, deltaDays: number): Date {
  const copy = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  copy.setUTCDate(copy.getUTCDate() + deltaDays);
  return copy;
}

function buildUtcDayRange(endDate: Date, days: number): string[] {
  const result: string[] = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    result.push(utcDayString(addUtcDays(endDate, -i)));
  }
  return result;
}

function toCount(value: unknown): number {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.trunc(n);
}

export async function buildPulseSnapshot(
  db: Database,
  now: Date = new Date(),
): Promise<PulseProductSnapshotV1> {
  const startedAt = Date.now();
  const todayStr = utcDayString(now);
  const start7dStr = utcDayString(addUtcDays(now, -6));
  const start30dStr = utcDayString(addUtcDays(now, -29));
  const start365dStr = utcDayString(addUtcDays(now, -364));

  const [
    userFirstSeenResult,
    activeUsersResult,
    petSegmentsResult,
    countsResult,
    dailyCompletionsResult,
  ] = await Promise.all([
    db.execute(sql`
      SELECT
        to_char((MIN(ts) AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS first_day,
        COUNT(*)::int AS user_count
      FROM (
        SELECT user_id, updated_at AS ts FROM user_settings WHERE user_id IS NOT NULL
        UNION ALL
        SELECT user_id, created_at AS ts FROM routines WHERE user_id IS NOT NULL
      ) raw_users
      GROUP BY user_id
    `),
    db.execute(sql`
      SELECT
        COUNT(DISTINCT CASE WHEN day >= ${start7dStr}::date THEN user_id END)::int AS active_7d,
        COUNT(DISTINCT CASE WHEN day >= ${start30dStr}::date THEN user_id END)::int AS active_30d,
        COUNT(*) FILTER (WHERE day >= ${start7dStr}::date)::int AS completions_7d,
        COUNT(*) FILTER (WHERE day >= ${start30dStr}::date)::int AS completions_30d
      FROM completions
    `),
    db.execute(sql`
      SELECT pet_kind, COUNT(*)::int AS cnt
      FROM user_settings
      GROUP BY pet_kind
      ORDER BY cnt DESC, pet_kind ASC
    `),
    db.execute(sql`
      SELECT
        (SELECT COUNT(*)::int FROM routines WHERE archived_at IS NULL) AS routines_active,
        (SELECT COUNT(*)::int FROM activities WHERE archived_at IS NULL) AS activities_active,
        (SELECT COUNT(*)::int FROM completions) AS completions_total,
        (SELECT COUNT(*)::int FROM completions WHERE status = 'completed') AS completions_completed,
        (SELECT COUNT(*)::int FROM completions WHERE status = 'skipped') AS completions_skipped,
        (SELECT COUNT(*)::int FROM calendar_accounts) AS calendar_accounts,
        (SELECT COUNT(*)::int FROM user_settings WHERE pet_kind <> 'original') AS custom_pets,
        (SELECT COUNT(*)::int FROM activities WHERE archived_at IS NULL AND weekdays IS NOT NULL) AS activities_weekdays,
        (SELECT COUNT(*)::int FROM activities WHERE archived_at IS NULL AND once_date IS NOT NULL) AS activities_once,
        (SELECT COUNT(*)::int FROM activities WHERE archived_at IS NULL AND weekdays IS NULL AND once_date IS NULL) AS activities_inherited
    `),
    db.execute(sql`
      SELECT
        to_char(day, 'YYYY-MM-DD') AS day_str,
        COUNT(*)::int AS cnt,
        COUNT(*) FILTER (WHERE status = 'skipped')::int AS skipped_cnt
      FROM completions
      WHERE day >= ${start30dStr}::date AND day <= ${todayStr}::date
      GROUP BY day
      ORDER BY day ASC
    `),
  ]);

  const latencyMs = Math.max(0, Date.now() - startedAt);

  // Aggregate distinct users by first_day (each row in userFirstSeenResult is one distinct user)
  const firstSeenRows = (userFirstSeenResult as { rows: { first_day: string | null }[] }).rows;
  const usersByDay = new Map<string, number>();
  let totalUsers = 0;
  let todayUsers = 0;
  let last7dUsers = 0;
  let last30dUsers = 0;
  let baselineBefore365d = 0;
  let earliestDayInWindow: string | null = null;

  for (const row of firstSeenRows) {
    const day = row.first_day;
    if (!day) continue;
    totalUsers += 1;
    if (day === todayStr) todayUsers += 1;
    if (day >= start7dStr && day <= todayStr) last7dUsers += 1;
    if (day >= start30dStr && day <= todayStr) last30dUsers += 1;

    if (day < start365dStr) {
      baselineBefore365d += 1;
    } else if (day <= todayStr) {
      usersByDay.set(day, (usersByDay.get(day) ?? 0) + 1);
      if (earliestDayInWindow === null || day < earliestDayInWindow) {
        earliestDayInWindow = day;
      }
    }
  }

  const days30d = buildUtcDayRange(now, 30);
  const dailyNew30d: PulseDailyCount[] = days30d.map((day) => ({
    day,
    count: usersByDay.get(day) ?? 0,
  }));

  const growthTimeline: PulseGrowthPoint[] = [];
  if (totalUsers > 0) {
    const timelineStart =
      baselineBefore365d > 0 || earliestDayInWindow === null
        ? start365dStr
        : earliestDayInWindow;
    const startDate = new Date(`${timelineStart}T00:00:00.000Z`);
    const endDate = new Date(`${todayStr}T00:00:00.000Z`);
    let runningTotal = baselineBefore365d;

    for (let cursor = startDate; cursor <= endDate; cursor = addUtcDays(cursor, 1)) {
      const day = utcDayString(cursor);
      const newUsers = usersByDay.get(day) ?? 0;
      runningTotal += newUsers;
      growthTimeline.push({
        day,
        newUsers,
        totalUsers: runningTotal,
      });
    }
  }

  const activeRow =
    (activeUsersResult as {
      rows: {
        active_7d?: unknown;
        active_30d?: unknown;
        completions_7d?: unknown;
        completions_30d?: unknown;
      }[];
    }).rows[0] ?? {};

  const active7d = toCount(activeRow.active_7d);
  const active30d = toCount(activeRow.active_30d);
  const completions7d = toCount(activeRow.completions_7d);
  const completions30d = toCount(activeRow.completions_30d);

  const segmentRows = (petSegmentsResult as { rows: { pet_kind: string; cnt: unknown }[] }).rows;
  const segments: PulseSegment[] = segmentRows.slice(0, 32).map((row) => {
    const key = String(row.pet_kind || "original").slice(0, 128);
    const label = (isPetKind(key) ? PET_CATALOG[key].name : key).slice(0, 200);
    return {
      key,
      label,
      count: toCount(row.cnt),
    };
  });

  const countsRow =
    (countsResult as {
      rows: {
        routines_active?: unknown;
        activities_active?: unknown;
        completions_total?: unknown;
        completions_completed?: unknown;
        completions_skipped?: unknown;
        calendar_accounts?: unknown;
        custom_pets?: unknown;
        activities_weekdays?: unknown;
        activities_once?: unknown;
        activities_inherited?: unknown;
      }[];
    }).rows[0] ?? {};

  const routinesActive = toCount(countsRow.routines_active);
  const activitiesActive = toCount(countsRow.activities_active);
  const completionsTotal = toCount(countsRow.completions_total);
  const completionsCompleted = toCount(countsRow.completions_completed);
  const completionsSkipped = toCount(countsRow.completions_skipped);
  const calendarAccountsCount = toCount(countsRow.calendar_accounts);
  const customPetsCount = toCount(countsRow.custom_pets);
  const activitiesWeekdays = toCount(countsRow.activities_weekdays);
  const activitiesOnce = toCount(countsRow.activities_once);
  const activitiesInherited = toCount(countsRow.activities_inherited);

  const completionByDay = new Map<string, number>();
  const skipByDay = new Map<string, number>();
  for (const row of (
    dailyCompletionsResult as { rows: { day_str: string; cnt: unknown; skipped_cnt: unknown }[] }
  ).rows) {
    completionByDay.set(row.day_str, toCount(row.cnt));
    skipByDay.set(row.day_str, toCount(row.skipped_cnt));
  }

  const completionsSeriesPoints: PulseSeriesPoint[] = days30d.map((day) => ({
    day,
    value: completionByDay.get(day) ?? 0,
  }));
  const skipsSeriesPoints: PulseSeriesPoint[] = days30d.map((day) => ({
    day,
    value: skipByDay.get(day) ?? 0,
  }));

  const breakdowns: PulseBreakdown[] = [
    {
      key: "completions_by_status",
      title: "Conclusões por status",
      items: [
        { label: "Concluídas", count: completionsCompleted },
        { label: "Puladas", count: completionsSkipped },
      ],
    },
    {
      key: "activities_by_schedule",
      title: "Atividades ativas por agenda",
      items: [
        { label: "Recorrentes (semana)", count: activitiesWeekdays },
        { label: "Data única", count: activitiesOnce },
        { label: "Herdam da rotina", count: activitiesInherited },
      ],
    },
    {
      key: "pets_distribution",
      title: "Pets escolhidos",
      items: segments.map((segment) => ({ label: segment.label, count: segment.count })),
    },
  ];

  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    health: {
      dbOk: true,
      latencyMs,
    },
    kpis: [
      {
        key: "routines",
        label: "Rotinas ativas",
        value: routinesActive,
        format: "number",
      },
      {
        key: "activities",
        label: "Atividades ativas",
        value: activitiesActive,
        format: "number",
      },
      {
        key: "completions",
        label: "Conclusões totais",
        value: completionsTotal,
        format: "number",
        hint: `7d: ${completions7d} · 30d: ${completions30d}`,
      },
    ],
    users: {
      total: totalUsers,
      today: todayUsers,
      last7d: last7dUsers,
      last30d: last30dUsers,
      active7d,
      active30d,
      dailyNew30d,
      growthTimeline,
      segments,
    },
    series: [
      {
        key: "completions_daily_30d",
        title: "Conclusões diárias (30d)",
        unit: "conclusões",
        points: completionsSeriesPoints,
      },
      {
        key: "skips_daily_30d",
        title: "Puladas diárias (30d)",
        unit: "puladas",
        points: skipsSeriesPoints,
      },
    ],
    breakdowns,
    adoption: [
      {
        key: "routines_active",
        label: "Rotinas ativas",
        value: routinesActive,
        tone: "default",
      },
      {
        key: "activities_active",
        label: "Atividades ativas",
        value: activitiesActive,
        tone: "default",
      },
      {
        key: "completions_completed",
        label: "Conclusões realizadas",
        value: completionsCompleted,
        tone: "ok",
      },
      {
        key: "completions_skipped",
        label: "Atividades puladas",
        value: completionsSkipped,
        tone: "default",
      },
      {
        key: "calendar_accounts",
        label: "Contas Google Calendar",
        value: calendarAccountsCount,
        tone: "default",
      },
      {
        key: "custom_pets",
        label: "Pets personalizados",
        value: customPetsCount,
        tone: "ok",
      },
    ],
  };
}
