export type RequestMode = "chat" | "coding" | "tool_call" | "tool_result" | "unknown";

export interface Config {
  port: number;
  targetLlmUrl: string;
  logFile: string;
  enablePreviews: boolean;
  forwardUnknownPaths: boolean;
  requestTimeoutMs: number;
  maxBodySizeMb: number;
}

export interface ToolDiagnostics {
  toolCount: number;
  toolNames: string[];
  toolSchemaChars: number;
  toolSchemaCharsByTool: Record<string, number>;
  largestToolSchemaName: string | null;
  largestToolSchemaChars: number;
}

export interface ToolResultDiagnostics {
  toolResultCount: number;
  toolResultCharsTotal: number;
  largestToolResultChars: number;
}

export interface RequestAnalysis extends ToolDiagnostics, ToolResultDiagnostics {
  requestId: string;
  method: string;
  path: string;
  model: string | null;
  stream: boolean;
  mode: RequestMode;
  promptChars: number;
  estimatedPromptTokens: number;
  messageCount: number;
  systemPromptChars: number;
  hasTools: boolean;
  maxTokens: number | null;
  temperature: number | null;
  topP: number | null;
  preview?: string;
}

export interface TimingDiagnostics {
  requestReceivedAt: string;
  upstreamRequestStartedAt: string | null;
  firstByteReceivedAt: string | null;
  responseFinishedAt: string | null;
  proxyOverheadMs: number | null;
  timeToFirstByteMs: number | null;
  upstreamTotalMs: number | null;
  totalRequestMs: number | null;
}

export interface ResponseDiagnostics {
  statusCode: number;
  responseHeaders: Record<string, string>;
  responseChars: number;
  responseBytes: number;
  estimatedCompletionTokens: number;
  finishReason: string | null;
  error: string | null;
  sseLineCount: number;
  preview?: string;
}

export interface DiagnosticEntry extends RequestAnalysis, TimingDiagnostics, ResponseDiagnostics {
  timestamp: string;
}
