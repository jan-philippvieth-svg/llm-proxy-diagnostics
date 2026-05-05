import type { DiagnosticEntry, RequestMode } from "./types.js";

type AvgBucket = { count: number; avgTotalRequestMs: number; avgTimeToFirstByteMs: number };

function avg(numbers: number[]): number | null {
  const values = numbers.filter((value) => Number.isFinite(value));
  if (values.length === 0) return null;
  return Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
}

function bucketBy(entries: DiagnosticEntry[], key: (entry: DiagnosticEntry) => string): Record<string, AvgBucket> {
  const result: Record<string, AvgBucket> = {};
  const groups = new Map<string, DiagnosticEntry[]>();
  for (const entry of entries) {
    const bucket = key(entry);
    groups.set(bucket, [...(groups.get(bucket) ?? []), entry]);
  }
  for (const [bucket, group] of groups) {
    result[bucket] = {
      count: group.length,
      avgTotalRequestMs: avg(group.map((entry) => entry.totalRequestMs ?? Number.NaN)) ?? 0,
      avgTimeToFirstByteMs: avg(group.map((entry) => entry.timeToFirstByteMs ?? Number.NaN)) ?? 0
    };
  }
  return result;
}

function avgMetricByMode(entries: DiagnosticEntry[], metric: (entry: DiagnosticEntry) => number): Record<RequestMode, number | null> {
  const modes: RequestMode[] = ["chat", "coding", "tool_call", "tool_result", "unknown"];
  return Object.fromEntries(
    modes.map((mode) => [mode, avg(entries.filter((entry) => entry.mode === mode).map(metric))])
  ) as Record<RequestMode, number | null>;
}

function correlation(xs: number[], ys: number[]): number | null {
  if (xs.length < 2 || xs.length !== ys.length) return null;
  const xAvg = xs.reduce((sum, value) => sum + value, 0) / xs.length;
  const yAvg = ys.reduce((sum, value) => sum + value, 0) / ys.length;
  let numerator = 0;
  let xDen = 0;
  let yDen = 0;
  for (let i = 0; i < xs.length; i += 1) {
    const x = xs[i] ?? 0;
    const y = ys[i] ?? 0;
    numerator += (x - xAvg) * (y - yAvg);
    xDen += (x - xAvg) ** 2;
    yDen += (y - yAvg) ** 2;
  }
  if (xDen === 0 || yDen === 0) return null;
  return Math.round((numerator / Math.sqrt(xDen * yDen)) * 1000) / 1000;
}

export function buildSummary(entries: DiagnosticEntry[]) {
  const validCorrelation = entries.filter((entry) => entry.totalRequestMs != null && Number.isFinite(entry.toolSchemaChars));
  const slowestRequests = [...entries]
    .sort((a, b) => (b.totalRequestMs ?? 0) - (a.totalRequestMs ?? 0))
    .slice(0, 10)
    .map((entry) => ({
      timestamp: entry.timestamp,
      requestId: entry.requestId,
      mode: entry.mode,
      model: entry.model,
      path: entry.path,
      totalRequestMs: entry.totalRequestMs,
      timeToFirstByteMs: entry.timeToFirstByteMs,
      promptTokens: entry.estimatedPromptTokens,
      toolSchemaChars: entry.toolSchemaChars,
      statusCode: entry.statusCode,
      error: entry.error
    }));

  return {
    totalRequests: entries.length,
    avgTotalRequestMs: avg(entries.map((entry) => entry.totalRequestMs ?? Number.NaN)),
    avgTimeToFirstByteMs: avg(entries.map((entry) => entry.timeToFirstByteMs ?? Number.NaN)),
    avgByMode: bucketBy(entries, (entry) => entry.mode),
    avgByModel: bucketBy(entries, (entry) => entry.model ?? "unknown"),
    slowestRequests,
    avgPromptTokensByMode: avgMetricByMode(entries, (entry) => entry.estimatedPromptTokens),
    avgToolSchemaCharsByMode: avgMetricByMode(entries, (entry) => entry.toolSchemaChars),
    toolSchemaCharsToTotalRequestMsCorrelation: correlation(
      validCorrelation.map((entry) => entry.toolSchemaChars),
      validCorrelation.map((entry) => entry.totalRequestMs ?? 0)
    )
  };
}

function fmtMs(value: number | null): string {
  return value == null ? "n/a" : `${value} ms`;
}

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function buildDashboard(entries: DiagnosticEntry[]): string {
  const summary = buildSummary(entries);
  const modeRows = Object.entries(summary.avgByMode)
    .map(([mode, bucket]) => `<tr><td>${escapeHtml(mode)}</td><td>${bucket.count}</td><td>${fmtMs(bucket.avgTotalRequestMs)}</td><td>${fmtMs(bucket.avgTimeToFirstByteMs)}</td></tr>`)
    .join("");
  const slowRows = summary.slowestRequests
    .map((entry) => `<tr><td>${escapeHtml(entry.requestId)}</td><td>${escapeHtml(entry.mode)}</td><td>${escapeHtml(entry.model)}</td><td>${fmtMs(entry.totalRequestMs)}</td><td>${fmtMs(entry.timeToFirstByteMs)}</td><td>${entry.toolSchemaChars}</td><td>${escapeHtml(entry.error)}</td></tr>`)
    .join("");
  const toolRows = [...entries]
    .sort((a, b) => b.toolSchemaChars - a.toolSchemaChars)
    .slice(0, 20)
    .map((entry) => `<tr><td>${escapeHtml(entry.requestId)}</td><td>${escapeHtml(entry.mode)}</td><td>${entry.toolCount}</td><td>${entry.toolSchemaChars}</td><td>${escapeHtml(entry.largestToolSchemaName)}</td><td>${entry.largestToolSchemaChars}</td></tr>`)
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>LLM Proxy Diagnostics</title>
  <style>
    :root { color-scheme: light dark; font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
    body { margin: 0; background: #f7f7f4; color: #1f2328; }
    main { max-width: 1180px; margin: 0 auto; padding: 32px 20px 56px; }
    h1 { font-size: 28px; margin: 0 0 24px; }
    h2 { font-size: 18px; margin: 28px 0 12px; }
    .metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; }
    .metric { border: 1px solid #d7d8d0; border-radius: 8px; padding: 14px; background: #fff; }
    .label { color: #687076; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; }
    .value { font-size: 24px; font-weight: 700; margin-top: 6px; }
    table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #d7d8d0; border-radius: 8px; overflow: hidden; }
    th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid #ecece7; font-size: 14px; vertical-align: top; }
    th { background: #ecece7; font-size: 12px; text-transform: uppercase; color: #555d64; }
    @media (prefers-color-scheme: dark) {
      body { background: #171819; color: #eceff3; }
      .metric, table { background: #202225; border-color: #3a3d42; }
      th { background: #2c2f34; color: #c8cdd3; }
      th, td { border-bottom-color: #34373d; }
      .label { color: #a6adb5; }
    }
  </style>
</head>
<body>
  <main>
    <h1>LLM Proxy Diagnostics</h1>
    <section class="metrics">
      <div class="metric"><div class="label">Requests</div><div class="value">${summary.totalRequests}</div></div>
      <div class="metric"><div class="label">Avg Total</div><div class="value">${fmtMs(summary.avgTotalRequestMs)}</div></div>
      <div class="metric"><div class="label">Avg TTFB</div><div class="value">${fmtMs(summary.avgTimeToFirstByteMs)}</div></div>
      <div class="metric"><div class="label">Tool/Latency Corr</div><div class="value">${escapeHtml(summary.toolSchemaCharsToTotalRequestMsCorrelation ?? "n/a")}</div></div>
    </section>
    <h2>Chat vs Coding</h2>
    <table><thead><tr><th>Mode</th><th>Count</th><th>Avg Total</th><th>Avg TTFB</th></tr></thead><tbody>${modeRows}</tbody></table>
    <h2>Slowest Requests</h2>
    <table><thead><tr><th>Request</th><th>Mode</th><th>Model</th><th>Total</th><th>TTFB</th><th>Tool Schema Chars</th><th>Error</th></tr></thead><tbody>${slowRows}</tbody></table>
    <h2>Tool Schema Sizes</h2>
    <table><thead><tr><th>Request</th><th>Mode</th><th>Tools</th><th>Schema Chars</th><th>Largest Tool</th><th>Largest Chars</th></tr></thead><tbody>${toolRows}</tbody></table>
  </main>
</body>
</html>`;
}
