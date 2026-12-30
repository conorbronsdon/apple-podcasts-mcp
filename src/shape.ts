import { resolveColumn, toNumber, type MetricKey } from "./tsv.js";
import type { FetchedReport } from "./types.js";

/** Recursively drop null, undefined, and empty-string fields to save tokens. */
export function stripNulls<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((v) => stripNulls(v)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === null || v === undefined || v === "") continue;
      out[k] = stripNulls(v);
    }
    return out as T;
  }
  return value;
}

/**
 * Metrics that are counts of events in the reporting period, so they add up
 * across periods.
 */
export const FLOW_METRICS: readonly MetricKey[] = [
  "plays",
  "uniqueListeners",
  "engagedListeners",
  "timeListened",
];

/** Add without float noise: Apple reports listening time as decimal hours. */
const add = (a: number, b: number): number => Math.round((a + b) * 1e6) / 1e6;

/**
 * Sum a flow metric across every row of one report.
 *
 * Returns undefined — not 0 — when the column is absent or holds no number, so
 * it reads as "unknown" rather than "zero activity". Apple blanks values under
 * 5 and drops rows under 5 listeners, so no number does not mean zero.
 */
export function sumMetric(
  report: FetchedReport,
  key: MetricKey,
): number | undefined {
  const column = resolveColumn(report.columns, key);
  if (!column) return undefined;
  let total: number | undefined;
  for (const row of report.rows) {
    const n = toNumber(row[column]);
    if (n === undefined) continue;
    total = add(total ?? 0, n);
  }
  return total;
}

/**
 * Whether Apple's privacy threshold hid anything in these reports: a blank cell
 * in a metric column, or a report with a header and no rows.
 */
export function hasWithheldValues(
  reports: FetchedReport[],
  keys: readonly MetricKey[],
): boolean {
  return reports.some((report) => {
    const columns = keys
      .map((key) => resolveColumn(report.columns, key))
      .filter((c): c is string => c !== undefined);
    return (
      report.rows.length === 0 ||
      report.rows.some((row) => columns.some((c) => row[c] === ""))
    );
  });
}

export interface PeriodPoint {
  date: string;
  rows: number;
  metrics: Partial<Record<MetricKey, number>>;
}

/** Per-period totals, oldest first, plus the sum of each flow metric. */
export function summarize(
  reports: FetchedReport[],
  keys: readonly MetricKey[],
): { series: PeriodPoint[]; totals: Partial<Record<MetricKey, number>> } {
  const series: PeriodPoint[] = [];
  const totals: Partial<Record<MetricKey, number>> = {};

  for (const report of reports) {
    const metrics: Partial<Record<MetricKey, number>> = {};
    for (const key of keys) {
      const value = sumMetric(report, key);
      if (value === undefined) continue;
      metrics[key] = value;
      if (FLOW_METRICS.includes(key)) {
        totals[key] = add(totals[key] ?? 0, value);
      }
    }
    series.push({ date: report.date, rows: report.rows.length, metrics });
  }

  return { series, totals };
}

export interface EpisodeRollup {
  episodeId?: string;
  episodeName?: string;
  /** Set only when the reports cover more than one show. */
  showName?: string;
  plays?: number;
  uniqueListeners?: number;
  engagedListeners?: number;
  timeListened?: number;
}

export type EpisodeSortKey = "plays" | "uniqueListeners" | "engagedListeners";

/**
 * Roll episode-level rows up across every period in the range, keyed by
 * episode id when Apple provides one and by episode name otherwise.
 *
 * Episode reports repeat a row per storefront in the non-worldwide variants,
 * so the same episode appears many times in one report; summing per key is
 * what turns that into a per-episode number.
 */
export function rollupEpisodes(
  reports: FetchedReport[],
  sortBy: EpisodeSortKey,
  limit: number,
): { episodes: EpisodeRollup[]; totalEpisodes: number } {
  const byKey = new Map<string, EpisodeRollup>();

  for (const report of reports) {
    const idCol = resolveColumn(report.columns, "episodeId");
    const nameCol = resolveColumn(report.columns, "episodeName");
    const showCol = resolveColumn(report.columns, "showName");
    const cols = {
      plays: resolveColumn(report.columns, "plays"),
      uniqueListeners: resolveColumn(report.columns, "uniqueListeners"),
      engagedListeners: resolveColumn(report.columns, "engagedListeners"),
      timeListened: resolveColumn(report.columns, "timeListened"),
    };

    for (const row of report.rows) {
      const id = idCol ? row[idCol] : undefined;
      const name = nameCol ? row[nameCol] : undefined;
      const key = id || name;
      if (!key) continue;

      let entry = byKey.get(key);
      if (!entry) {
        entry = { episodeId: id || undefined, episodeName: name || undefined };
        byKey.set(key, entry);
      }
      // A later report may carry a name the first one lacked.
      if (!entry.episodeName && name) entry.episodeName = name;
      if (showCol && row[showCol]) entry.showName = row[showCol];

      for (const metric of ["plays", "uniqueListeners", "engagedListeners", "timeListened"] as const) {
        const col = cols[metric];
        if (!col) continue;
        const n = toNumber(row[col]);
        if (n === undefined) continue;
        entry[metric] = add(entry[metric] ?? 0, n);
      }
    }
  }

  const all = [...byKey.values()];
  if (new Set(all.map((e) => e.showName)).size <= 1) {
    for (const entry of all) delete entry.showName;
  }
  all.sort((a, b) => (b[sortBy] ?? 0) - (a[sortBy] ?? 0));
  return {
    episodes: all.slice(0, Math.max(1, limit)),
    totalEpisodes: all.length,
  };
}

/**
 * Per-show totals, for a vendor number that covers several shows. The show
 * report has one row per show, so a single total would present them as one.
 * Returns undefined when there is only one show, or no column to tell.
 */
export function splitByShow(
  reports: FetchedReport[],
  keys: readonly MetricKey[],
):
  | { showId?: string; showName?: string; totals: Partial<Record<MetricKey, number>> }[]
  | undefined {
  const byShow = new Map<string, { name?: string; id?: string; reports: FetchedReport[] }>();
  for (const report of reports) {
    const idCol = resolveColumn(report.columns, "showId");
    const nameCol = resolveColumn(report.columns, "showName");
    const rowsByShow = new Map<string, FetchedReport>();
    for (const row of report.rows) {
      const id = idCol ? row[idCol] : undefined;
      const name = nameCol ? row[nameCol] : undefined;
      const key = id || name;
      if (!key) continue;
      let part = rowsByShow.get(key);
      if (!part) {
        part = { ...report, rows: [] };
        rowsByShow.set(key, part);
        const show = byShow.get(key) ?? { id, name, reports: [] };
        show.reports.push(part);
        byShow.set(key, show);
      }
      part.rows.push(row);
    }
  }
  if (byShow.size <= 1) return undefined;
  return [...byShow.values()]
    .map((s) => ({
      showId: s.id,
      showName: s.name,
      totals: summarize(s.reports, keys).totals,
    }))
    .sort((a, b) => (b.totals.plays ?? 0) - (a.totals.plays ?? 0));
}

export interface TrendPoint {
  date: string;
  value: number;
}

/**
 * Build a per-period series for one metric, plus first/latest/change.
 *
 * `change` is latest minus first. Whether that is meaningful depends on what
 * Apple's column actually is: if it is a running follower total, the change is
 * net growth over the window; if it is new followers in the period, the series
 * is a flow and `total` is the number to read. Callers surface the resolved
 * column name so the distinction is visible rather than assumed.
 */
export function trend(
  reports: FetchedReport[],
  key: MetricKey,
): {
  points: TrendPoint[];
  first?: number;
  latest?: number;
  change?: number;
  total?: number;
} {
  const points: TrendPoint[] = [];
  for (const report of reports) {
    const value = sumMetric(report, key);
    if (value === undefined) continue;
    points.push({ date: report.date, value });
  }
  if (points.length === 0) return { points };

  const first = points[0].value;
  const latest = points[points.length - 1].value;
  return {
    points,
    first,
    latest,
    change: latest - first,
    total: points.reduce((a, p) => a + p.value, 0),
  };
}
