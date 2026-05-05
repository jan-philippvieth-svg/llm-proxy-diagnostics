import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildApp } from "./index.js";
import { buildMockUpstream } from "./mock-upstream.js";

async function postJson(url: string, body: unknown) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error(`${url} failed with ${response.status}: ${await response.text()}`);
  return response;
}

async function main() {
  const tempDir = await mkdtemp(join(tmpdir(), "diag-llm-proxy-"));
  const logFile = join(tempDir, "diagnostics.jsonl");
  const upstream = await buildMockUpstream({ firstChunkDelayMs: 20 });
  await upstream.listen({ port: 0, host: "127.0.0.1" });
  const upstreamAddress = upstream.server.address();
  if (typeof upstreamAddress !== "object" || upstreamAddress == null) throw new Error("Mock upstream did not bind");

  const proxy = await buildApp({
    port: 0,
    targetLlmUrl: `http://127.0.0.1:${upstreamAddress.port}`,
    logFile,
    enablePreviews: false,
    forwardUnknownPaths: true,
    requestTimeoutMs: 10_000,
    maxBodySizeMb: 2
  });
  await proxy.listen({ port: 0, host: "127.0.0.1" });
  const proxyAddress = proxy.server.address();
  if (typeof proxyAddress !== "object" || proxyAddress == null) throw new Error("Proxy did not bind");
  const baseUrl = `http://127.0.0.1:${proxyAddress.port}`;

  await postJson(`${baseUrl}/v1/chat/completions`, {
    model: "mock-chat",
    stream: false,
    messages: [{ role: "user", content: "hello" }]
  });

  const streamed = await postJson(`${baseUrl}/v1/chat/completions`, {
    model: "mock-coding",
    stream: true,
    messages: [{ role: "user", content: "please edit a file and refactor this function" }],
    tools: [
      {
        type: "function",
        function: {
          name: "Edit",
          description: "Edit a file",
          parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } }
        }
      }
    ]
  });
  await streamed.text();

  const summaryResponse = await fetch(`${baseUrl}/diagnostics/summary`);
  if (!summaryResponse.ok) throw new Error("summary endpoint failed");
  const summary = (await summaryResponse.json()) as { totalRequests: number; avgByMode: Record<string, { count: number }> };
  if (summary.totalRequests < 2) throw new Error(`expected at least 2 diagnostics, got ${summary.totalRequests}`);
  if (!summary.avgByMode.chat || !summary.avgByMode.coding) throw new Error("expected chat and coding buckets");

  const jsonl = await readFile(logFile, "utf8");
  const lines = jsonl.trim().split("\n");
  if (lines.length < 2) throw new Error("diagnostics JSONL was not written");

  await proxy.close();
  await upstream.close();
  await rm(tempDir, { recursive: true, force: true });
  console.log("Smoke test passed");
}

await main();
