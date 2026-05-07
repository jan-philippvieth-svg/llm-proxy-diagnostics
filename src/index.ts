import Fastify from "fastify";
import { pathToFileURL } from "node:url";
import { buildDashboard, buildSummary } from "./diagnostics.js";
import { ensureLogDir, logFileExists, readAllDiagnostics, readLatestDiagnostics } from "./logger.js";
import { registerProxyRoutes } from "./proxy.js";
import type { Config } from "./types.js";

function boolEnv(name: string, fallback: boolean): boolean {
  const value = process.env[name];
  if (value == null) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function intEnv(name: string, fallback: number): number {
  const value = process.env[name];
  if (value == null) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function loadConfig(): Config {
  const targetLlmUrl = process.env.TARGET_LLM_URL;
  if (!targetLlmUrl) {
    throw new Error("TARGET_LLM_URL is required. Set it via environment or docker compose .env.");
  }

  return {
    port: intEnv("PORT", 3002),
    targetLlmUrl,
    logFile: process.env.LOG_FILE ?? "data/diagnostics.jsonl",
    enablePreviews: boolEnv("ENABLE_PREVIEWS", false),
    forwardUnknownPaths: boolEnv("FORWARD_UNKNOWN_PATHS", true),
    requestTimeoutMs: intEnv("REQUEST_TIMEOUT_MS", 600_000),
    maxBodySizeMb: intEnv("MAX_BODY_SIZE_MB", 20)
  };
}

export async function buildApp(config = loadConfig()) {
  await ensureLogDir(config.logFile);
  const app = Fastify({
    logger: true,
    bodyLimit: config.maxBodySizeMb * 1024 * 1024
  });

  app.addContentTypeParser("*", { parseAs: "string", bodyLimit: config.maxBodySizeMb * 1024 * 1024 }, (request, body, done) => {
    const raw = Buffer.isBuffer(body) ? body.toString("utf8") : body;
    (request as typeof request & { rawBody?: string }).rawBody = raw;
    const contentType = request.headers["content-type"] ?? "";
    if (contentType.includes("application/json") && raw.length > 0) {
      try {
        done(null, JSON.parse(raw));
      } catch (error) {
        done(error as Error);
      }
      return;
    }
    done(null, raw);
  });

  app.get("/health", async () => ({
    status: "ok",
    uptime: process.uptime(),
    targetUrl: config.targetLlmUrl,
    logFileExists: await logFileExists(config.logFile)
  }));

  app.get("/diagnostics/latest", async (request) => {
    const query = request.query as { limit?: string };
    const parsed = Number.parseInt(query.limit ?? "20", 10);
    const limit = Math.min(Math.max(Number.isFinite(parsed) ? parsed : 20, 1), 200);
    return readLatestDiagnostics(config.logFile, limit);
  });

  app.get("/diagnostics/summary", async () => buildSummary(await readAllDiagnostics(config.logFile)));

  app.get("/diagnostics/dashboard", async (_request, reply) => {
    reply.type("text/html; charset=utf-8");
    return buildDashboard(await readAllDiagnostics(config.logFile));
  });

  registerProxyRoutes(app, config);
  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = loadConfig();
  const app = await buildApp(config);
  await app.listen({ port: config.port, host: "0.0.0.0" });
}
