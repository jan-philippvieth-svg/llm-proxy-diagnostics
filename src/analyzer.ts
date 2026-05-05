import { maskSecrets, safePreview } from "./masking.js";
import type { RequestAnalysis, RequestMode, ToolDiagnostics, ToolResultDiagnostics } from "./types.js";

const CODING_TERMS = /\b(code|function|file|edit|bash|read|write|refactor)\b/i;

function textLength(value: unknown): number {
  if (value == null) return 0;
  if (typeof value === "string") return value.length;
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + textLength(item), 0);
  if (typeof value === "object") return JSON.stringify(value).length;
  return String(value).length;
}

function getMessages(body: Record<string, unknown>): Array<Record<string, unknown>> {
  const messages = body.messages;
  if (Array.isArray(messages)) return messages.filter((m): m is Record<string, unknown> => typeof m === "object" && m !== null);
  return [];
}

function getToolName(tool: Record<string, unknown>, index: number): string {
  const fn = tool.function;
  if (typeof fn === "object" && fn !== null && typeof (fn as Record<string, unknown>).name === "string") {
    return (fn as Record<string, unknown>).name as string;
  }
  if (typeof tool.name === "string") return tool.name;
  return `tool_${index + 1}`;
}

function analyzeTools(body: Record<string, unknown>): ToolDiagnostics {
  const rawTools = body.tools;
  const tools = Array.isArray(rawTools) ? rawTools.filter((t): t is Record<string, unknown> => typeof t === "object" && t !== null) : [];
  const toolSchemaCharsByTool: Record<string, number> = {};
  let largestToolSchemaName: string | null = null;
  let largestToolSchemaChars = 0;

  tools.forEach((tool, index) => {
    const name = getToolName(tool, index);
    const chars = JSON.stringify(tool).length;
    toolSchemaCharsByTool[name] = chars;
    if (chars > largestToolSchemaChars) {
      largestToolSchemaChars = chars;
      largestToolSchemaName = name;
    }
  });

  const toolSchemaChars = Object.values(toolSchemaCharsByTool).reduce((sum, chars) => sum + chars, 0);
  return {
    toolCount: tools.length,
    toolNames: tools.map(getToolName),
    toolSchemaChars,
    toolSchemaCharsByTool,
    largestToolSchemaName,
    largestToolSchemaChars
  };
}

function analyzeToolResults(messages: Array<Record<string, unknown>>): ToolResultDiagnostics {
  let toolResultCount = 0;
  let toolResultCharsTotal = 0;
  let largestToolResultChars = 0;

  for (const message of messages) {
    const role = typeof message.role === "string" ? message.role : "";
    const hasToolResult = role === "tool" || "tool_result" in message;
    if (!hasToolResult) continue;

    const chars = textLength(message.content ?? message.tool_result);
    toolResultCount += 1;
    toolResultCharsTotal += chars;
    largestToolResultChars = Math.max(largestToolResultChars, chars);
  }

  return { toolResultCount, toolResultCharsTotal, largestToolResultChars };
}

function detectMode(body: Record<string, unknown>, messages: Array<Record<string, unknown>>, toolCount: number, toolResultCount: number): RequestMode {
  if (toolResultCount > 0) return "tool_result";

  const hasTools = toolCount > 0 || body.tool_choice != null;
  const text = messages.map((m) => `${String(m.role ?? "")} ${JSON.stringify(m.content ?? "")}`).join("\n");
  if (hasTools && CODING_TERMS.test(text)) return "coding";
  if (hasTools) return "tool_call";
  if (CODING_TERMS.test(text)) return "coding";
  if (messages.length > 0) return "chat";
  return "unknown";
}

export function analyzeRequest(params: {
  body: unknown;
  requestId: string;
  method: string;
  path: string;
  enablePreviews: boolean;
}): RequestAnalysis {
  const body = typeof params.body === "object" && params.body !== null ? (params.body as Record<string, unknown>) : {};
  const messages = getMessages(body);
  const tools = analyzeTools(body);
  const toolResults = analyzeToolResults(messages);

  const promptChars = messages.reduce((sum, message) => sum + textLength(message.content), 0);
  const systemPromptChars = messages
    .filter((message) => message.role === "system")
    .reduce((sum, message) => sum + textLength(message.content), 0);
  const mode = detectMode(body, messages, tools.toolCount, toolResults.toolResultCount);

  return {
    requestId: params.requestId,
    method: params.method,
    path: params.path,
    model: typeof body.model === "string" ? body.model : null,
    stream: body.stream === true,
    mode,
    promptChars,
    estimatedPromptTokens: Math.ceil(promptChars / 4),
    messageCount: messages.length,
    systemPromptChars,
    hasTools: tools.toolCount > 0,
    maxTokens: typeof body.max_tokens === "number" ? body.max_tokens : typeof body.maxTokens === "number" ? body.maxTokens : null,
    temperature: typeof body.temperature === "number" ? body.temperature : null,
    topP: typeof body.top_p === "number" ? body.top_p : null,
    ...tools,
    ...toolResults,
    ...(params.enablePreviews ? { preview: safePreview(maskSecrets(JSON.stringify(body))) } : {})
  };
}

export function extractFinishReason(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const obj = body as Record<string, unknown>;
  const choices = obj.choices;
  if (Array.isArray(choices)) {
    for (const choice of choices) {
      if (typeof choice === "object" && choice !== null && typeof (choice as Record<string, unknown>).finish_reason === "string") {
        return (choice as Record<string, unknown>).finish_reason as string;
      }
    }
  }
  if (typeof obj.stop_reason === "string") return obj.stop_reason;
  if (typeof obj.finish_reason === "string") return obj.finish_reason;
  return null;
}
