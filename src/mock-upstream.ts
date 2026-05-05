import Fastify from "fastify";
import { pathToFileURL } from "node:url";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function buildMockUpstream(options: { firstChunkDelayMs?: number } = {}) {
  const app = Fastify({ logger: false });
  const firstChunkDelayMs = options.firstChunkDelayMs ?? Number.parseInt(process.env.MOCK_FIRST_CHUNK_DELAY_MS ?? "25", 10);

  app.get("/health", async () => ({ status: "ok", upstream: "mock" }));

  app.post("/messages", async (request) => {
    const body = request.body as { stream?: boolean };
    if (body.stream) {
      return streamResponse(firstChunkDelayMs, "message_stop");
    }
    return {
      id: "msg_mock",
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "Mock Anthropic-compatible response." }],
      stop_reason: "end_turn"
    };
  });

  app.post("/v1/chat/completions", async (request, reply) => {
    const body = request.body as { stream?: boolean; model?: string };
    if (body.stream) {
      reply.header("content-type", "text/event-stream; charset=utf-8");
      return streamResponse(firstChunkDelayMs, "stop");
    }
    return {
      id: "chatcmpl_mock",
      object: "chat.completion",
      model: body.model ?? "mock-model",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Mock OpenAI-compatible response." },
          finish_reason: "stop"
        }
      ]
    };
  });

  return app;
}

function streamResponse(firstChunkDelayMs: number, finishReason: string) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      await delay(firstChunkDelayMs);
      controller.enqueue(encoder.encode(`data: {"choices":[{"delta":{"content":"Mock"},"finish_reason":null}]}\n\n`));
      await delay(10);
      controller.enqueue(encoder.encode(`data: {"choices":[{"delta":{"content":" stream"},"finish_reason":"${finishReason}"}]}\n\n`));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number.parseInt(process.env.MOCK_PORT ?? "4020", 10);
  const app = await buildMockUpstream();
  await app.listen({ port, host: "0.0.0.0" });
  app.log.info(`Mock upstream listening on ${port}`);
}
