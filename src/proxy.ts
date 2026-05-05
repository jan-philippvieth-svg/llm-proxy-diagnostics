import { Readable, Transform } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { analyzeRequest, extractFinishReason } from "./analyzer.js";
import { writeDiagnostic } from "./logger.js";
import { maskSecrets, safePreview } from "./masking.js";
import type { Config, DiagnosticEntry, ResponseDiagnostics } from "./types.js";

const PROXY_PATHS = new Set(["/v1/chat/completions", "/messages", "/health"]);
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade"
]);
const RELEVANT_RESPONSE_HEADERS = ["content-type", "content-length", "x-request-id", "x-correlation-id"];

function nowIso(): string {
  return new Date().toISOString();
}

function elapsedMs(start: bigint, end: bigint): number {
  return Math.round(Number(end - start) / 1_000_000);
}

export function getCorrelationId(request: FastifyRequest): string {
  const raw = request.headers["x-correlation-id"];
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (Array.isArray(raw) && raw[0]) return raw[0];
  return `diag_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function getRawBody(request: FastifyRequest): string | undefined {
  const candidate = (request as FastifyRequest & { rawBody?: string | Buffer }).rawBody;
  if (Buffer.isBuffer(candidate)) return candidate.toString("utf8");
  if (typeof candidate === "string") return candidate;
  const rawCandidate = (request.raw as typeof request.raw & { rawBody?: string | Buffer }).rawBody;
  if (Buffer.isBuffer(rawCandidate)) return rawCandidate.toString("utf8");
  if (typeof rawCandidate === "string") return rawCandidate;
  return undefined;
}

function parseBody(request: FastifyRequest): unknown {
  const raw = getRawBody(request);
  if (!raw) return request.body;
  try {
    return JSON.parse(raw);
  } catch {
    return request.body;
  }
}

function shouldProxyPath(path: string, config: Config): boolean {
  return PROXY_PATHS.has(path) || config.forwardUnknownPaths;
}

function buildTargetUrl(request: FastifyRequest, config: Config): URL {
  const target = new URL(config.targetLlmUrl);
  const incoming = new URL(request.url, "http://proxy.local");
  target.pathname = `${target.pathname.replace(/\/$/, "")}${incoming.pathname}`;
  target.search = incoming.search;
  return target;
}

function buildForwardHeaders(request: FastifyRequest, correlationId: string): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || lower === "host" || lower === "content-length") continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else if (value != null) {
      headers.set(name, String(value));
    }
  }
  headers.set("x-correlation-id", correlationId);
  return headers;
}

function copyResponseHeaders(upstream: Response, reply: FastifyReply, correlationId: string): Record<string, string> {
  const relevant: Record<string, string> = {};
  upstream.headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (!HOP_BY_HOP_HEADERS.has(lower)) reply.header(name, value);
    if (RELEVANT_RESPONSE_HEADERS.includes(lower)) relevant[lower] = value;
  });
  reply.header("x-correlation-id", correlationId);
  relevant["x-correlation-id"] = correlationId;
  return relevant;
}

function getFetchBody(request: FastifyRequest): string | undefined {
  if (request.method === "GET" || request.method === "HEAD") return undefined;
  const raw = getRawBody(request);
  if (raw != null) return raw;
  if (request.body == null) return undefined;
  return typeof request.body === "string" ? request.body : JSON.stringify(request.body);
}

function isJsonResponse(upstream: Response): boolean {
  return upstream.headers.get("content-type")?.toLowerCase().includes("application/json") ?? false;
}

function createMeasuredStream(params: {
  upstream: Response;
  requestStartedAt: bigint;
  upstreamStartedAt: bigint;
  requestReceivedAtIso: string;
  upstreamStartedAtIso: string;
  responseHeaders: Record<string, string>;
  analysis: ReturnType<typeof analyzeRequest>;
  config: Config;
  reply: FastifyReply;
}): Readable {
  const decoder = new TextDecoder();
  let responseBytes = 0;
  let responseChars = 0;
  let sseLineCount = 0;
  let firstByteAt: bigint | null = null;
  let firstByteAtIso: string | null = null;
  let decodedTail = "";
  let parseBuffer = "";
  let finishReason: string | null = null;
  const shouldTryJsonParse = isJsonResponse(params.upstream) && params.analysis.stream === false;
  const maxParseChars = 1_000_000;

  const transform = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (firstByteAt == null) {
        firstByteAt = process.hrtime.bigint();
        firstByteAtIso = nowIso();
      }

      responseBytes += chunk.byteLength;
      const decoded = decoder.decode(chunk, { stream: true });
      responseChars += decoded.length;
      decodedTail += decoded;
      if (decodedTail.length > 2048) decodedTail = decodedTail.slice(-2048);
      sseLineCount += decoded.split(/\r?\n/).filter((line) => line.startsWith("data:")).length;
      const match = decoded.match(/"finish_reason"\s*:\s*"([^"]+)"/) ?? decoded.match(/"stop_reason"\s*:\s*"([^"]+)"/);
      if (match?.[1]) finishReason = match[1];
      if (shouldTryJsonParse && parseBuffer.length < maxParseChars) parseBuffer += decoded;

      callback(null, chunk);
    },
    flush(callback) {
      const tail = decoder.decode();
      if (tail) {
        responseChars += tail.length;
        if (shouldTryJsonParse && parseBuffer.length < maxParseChars) parseBuffer += tail;
      }
      callback();
    }
  });

  transform.on("end", () => {
    if (shouldTryJsonParse && parseBuffer.length > 0 && parseBuffer.length < maxParseChars) {
      try {
        finishReason = extractFinishReason(JSON.parse(parseBuffer)) ?? finishReason;
      } catch {
        // Keep streaming behavior independent from diagnostics parsing.
      }
    }
  });

  params.reply.raw.on("finish", () => {
    const finishedAt = process.hrtime.bigint();
    const responseDiagnostics: ResponseDiagnostics = {
      statusCode: params.upstream.status,
      responseHeaders: params.responseHeaders,
      responseChars,
      responseBytes,
      estimatedCompletionTokens: Math.ceil(responseChars / 4),
      finishReason,
      error: params.upstream.ok ? null : `Upstream returned HTTP ${params.upstream.status}`,
      sseLineCount,
      ...(params.config.enablePreviews ? { preview: safePreview(maskSecrets(decodedTail)) } : {})
    };
    const entry: DiagnosticEntry = {
      timestamp: nowIso(),
      ...params.analysis,
      requestReceivedAt: params.requestReceivedAtIso,
      upstreamRequestStartedAt: params.upstreamStartedAtIso,
      firstByteReceivedAt: firstByteAtIso,
      responseFinishedAt: nowIso(),
      proxyOverheadMs: elapsedMs(params.requestStartedAt, params.upstreamStartedAt),
      timeToFirstByteMs: firstByteAt == null ? null : elapsedMs(params.upstreamStartedAt, firstByteAt),
      upstreamTotalMs: elapsedMs(params.upstreamStartedAt, finishedAt),
      totalRequestMs: elapsedMs(params.requestStartedAt, finishedAt),
      ...responseDiagnostics
    };
    void writeDiagnostic(params.config.logFile, entry);
  });

  const body = params.upstream.body;
  if (!body) {
    transform.end();
    return transform;
  }
  return Readable.fromWeb(body as unknown as Parameters<typeof Readable.fromWeb>[0]).pipe(transform);
}

async function logProxyError(params: {
  config: Config;
  analysis: ReturnType<typeof analyzeRequest>;
  requestStartedAt: bigint;
  requestReceivedAtIso: string;
  upstreamStartedAt: bigint | null;
  upstreamStartedAtIso: string | null;
  statusCode: number;
  error: string;
}): Promise<void> {
  const finishedAt = process.hrtime.bigint();
  await writeDiagnostic(params.config.logFile, {
    timestamp: nowIso(),
    ...params.analysis,
    requestReceivedAt: params.requestReceivedAtIso,
    upstreamRequestStartedAt: params.upstreamStartedAtIso,
    firstByteReceivedAt: null,
    responseFinishedAt: nowIso(),
    proxyOverheadMs: params.upstreamStartedAt == null ? null : elapsedMs(params.requestStartedAt, params.upstreamStartedAt),
    timeToFirstByteMs: null,
    upstreamTotalMs: params.upstreamStartedAt == null ? null : elapsedMs(params.upstreamStartedAt, finishedAt),
    totalRequestMs: elapsedMs(params.requestStartedAt, finishedAt),
    statusCode: params.statusCode,
    responseHeaders: {},
    responseChars: 0,
    responseBytes: 0,
    estimatedCompletionTokens: 0,
    finishReason: null,
    error: params.error,
    sseLineCount: 0
  });
}

export async function proxyRequest(request: FastifyRequest, reply: FastifyReply, config: Config): Promise<void> {
  const requestStartedAt = process.hrtime.bigint();
  const requestReceivedAtIso = nowIso();
  const path = new URL(request.url, "http://proxy.local").pathname;
  const correlationId = getCorrelationId(request);
  reply.header("x-correlation-id", correlationId);

  const body = parseBody(request);
  const analysis = analyzeRequest({
    body,
    requestId: correlationId,
    method: request.method,
    path,
    enablePreviews: config.enablePreviews
  });

  if (!shouldProxyPath(path, config)) {
    reply.code(404).send({ error: "Unknown path", requestId: correlationId });
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.requestTimeoutMs);
  let upstreamStartedAt: bigint | null = null;
  let upstreamStartedAtIso: string | null = null;

  try {
    const targetUrl = buildTargetUrl(request, config);
    upstreamStartedAt = process.hrtime.bigint();
    upstreamStartedAtIso = nowIso();
    const fetchBody = getFetchBody(request);
    const init: RequestInit = {
      method: request.method,
      headers: buildForwardHeaders(request, correlationId),
      signal: controller.signal
    };
    if (fetchBody != null) init.body = fetchBody;
    const upstream = await fetch(targetUrl, init);
    clearTimeout(timeout);

    const responseHeaders = copyResponseHeaders(upstream, reply, correlationId);
    const stream = createMeasuredStream({
      upstream,
      requestStartedAt,
      upstreamStartedAt,
      requestReceivedAtIso,
      upstreamStartedAtIso,
      responseHeaders,
      analysis,
      config,
      reply
    });

    reply.code(upstream.status).send(stream);
  } catch (error) {
    clearTimeout(timeout);
    const aborted = error instanceof Error && error.name === "AbortError";
    const statusCode = aborted ? 504 : 502;
    const message = aborted ? `Upstream timeout after ${config.requestTimeoutMs} ms` : `Upstream fetch failed: ${error instanceof Error ? error.message : String(error)}`;
    await logProxyError({
      config,
      analysis,
      requestStartedAt,
      requestReceivedAtIso,
      upstreamStartedAt,
      upstreamStartedAtIso,
      statusCode,
      error: message
    });
    reply.code(statusCode).send({ error: maskSecrets(message), requestId: correlationId });
  }
}

export function registerProxyRoutes(app: FastifyInstance, config: Config): void {
  app.all("/*", async (request, reply) => proxyRequest(request, reply, config));
}
