# diagnose-llm-proxy

Thin diagnostic proxy for local LLM/MLX servers. It sits between Claude Code, an agent, or a frontend and an existing upstream server, forwards requests as neutrally as possible, returns the upstream response, and writes timing plus request-shape diagnostics to JSONL.

It is a measuring layer, not an optimizer, router, cache, or final security gateway.

## Architecture

```text
Client
  -> Diagnose-Proxy :3002
  -> Zielsystem / LLM Backend
```

Default Docker proxy port: `3002`

Default log file: `data/diagnostics.jsonl`

## Installation With Docker

1. Clone the repository:

```bash
git clone <repo-url>
cd diagnose-llm-proxy
```

2. Create `.env`:

```bash
cat > .env <<'EOF'
PORT=3002
TARGET_LLM_URL=http://your-llm-backend:4000
LOG_FILE=data/diagnostics.jsonl
ENABLE_PREVIEWS=false
FORWARD_UNKNOWN_PATHS=true
REQUEST_TIMEOUT_MS=600000
MAX_BODY_SIZE_MB=20
EOF
```

Example:

```env
PORT=3002
TARGET_LLM_URL=http://your-llm-backend:4000
LOG_FILE=data/diagnostics.jsonl
ENABLE_PREVIEWS=false
FORWARD_UNKNOWN_PATHS=true
REQUEST_TIMEOUT_MS=600000
MAX_BODY_SIZE_MB=20
```

3. Start the proxy:

```bash
docker compose up -d
```

4. Change the endpoint in the existing client/system to the diagnose proxy:

```text
http://<proxy-host>:3002
```

Example for Claude Code or an Anthropic-compatible client:

```bash
ANTHROPIC_BASE_URL=http://raspberrypi.local:3002
```

The proxy then forwards to `TARGET_LLM_URL`, for example:

```text
http://your-llm-backend:4000
```

## What It Measures

- `request_received_at`
- `upstream_request_started_at`
- `first_byte_received_at`
- `response_finished_at`
- `proxy_overhead_ms`
- `time_to_first_byte_ms`
- `upstream_total_ms`
- `total_request_ms`
- request mode: `chat`, `coding`, `tool_call`, `tool_result`, `unknown`
- prompt chars and estimated prompt tokens
- message count and system prompt size
- tool count, tool names, schema sizes, largest schema
- tool-result count and largest tool-result size
- response status, approximate response chars, estimated completion tokens
- SSE line count for streaming responses

Token counts are estimated with a simple heuristic:

```text
estimated_tokens = ceil(chars / 4)
```

No external tokenizer is used.

## Safety Defaults

The proxy does not store full prompts or full responses.

By default `ENABLE_PREVIEWS=false`. If previews are enabled, previews are capped to 200 characters and passed through `maskSecrets()`.

The masking function targets common secret shapes:

- `sk-...`
- `api_key=...`
- `Bearer ...`
- `x-api-key`
- JWT-like tokens
- private keys
- long random token strings

## Local Node Setup

```bash
cd diagnose-llm-proxy
npm install
npm run build
export TARGET_LLM_URL=http://your-llm-backend:4000
npm start
```

PowerShell:

```powershell
$env:TARGET_LLM_URL="http://your-llm-backend:4000"
npm.cmd start
```

For development:

```bash
npm run dev
```

Run the smoke test:

```bash
npm run smoke
```

The smoke test starts an in-process mock upstream, sends one chat request and one coding/tools request, checks that JSONL was written, and verifies `/diagnostics/summary`.

## Configuration

Required runtime environment:

```env
PORT=3002
TARGET_LLM_URL=http://your-llm-backend:4000
LOG_FILE=data/diagnostics.jsonl
ENABLE_PREVIEWS=false
FORWARD_UNKNOWN_PATHS=true
REQUEST_TIMEOUT_MS=600000
MAX_BODY_SIZE_MB=20
```

### Raspberry Pi Proxy

Use this on the Raspberry Pi running the proxy:

```env
PORT=3002
TARGET_LLM_URL=http://your-mac-studio:4000
LOG_FILE=data/diagnostics.jsonl
ENABLE_PREVIEWS=false
FORWARD_UNKNOWN_PATHS=true
REQUEST_TIMEOUT_MS=600000
MAX_BODY_SIZE_MB=20
```

### Mac Studio MLX Target

Example target URL for a server running on the Mac Studio:

```env
TARGET_LLM_URL=http://your-mac-studio:4000
```

## Claude Code Example

Point Claude Code or an Anthropic-compatible client at the proxy:

```bash
ANTHROPIC_BASE_URL=http://raspberrypi.local:3002
```

The proxy forwards Anthropic-style `POST /messages` to:

```text
http://your-llm-backend:4000/messages
```

OpenAI-compatible requests such as `POST /v1/chat/completions` are forwarded to:

```text
http://your-llm-backend:4000/v1/chat/completions
```

## Supported Routes

Proxy routes:

- `POST /v1/chat/completions`
- `POST /messages`
- unknown paths when `FORWARD_UNKNOWN_PATHS=true`

Diagnostic routes:

- `GET /health`
- `GET /diagnostics/latest?limit=20`
- `GET /diagnostics/summary`
- `GET /diagnostics/dashboard`

`GET /health` returns proxy health:

```json
{
  "status": "ok",
  "uptime": 12.3,
  "targetUrl": "http://your-llm-backend:4000",
  "logFileExists": true
}
```

## Example Diagnostics Entry

```json
{
  "timestamp": "2026-05-04T12:00:00.000Z",
  "requestId": "diag_1777896000000_ab12cd34",
  "method": "POST",
  "path": "/v1/chat/completions",
  "mode": "coding",
  "model": "mlx-qwen3.5-27b",
  "stream": true,
  "messageCount": 4,
  "promptChars": 48200,
  "estimatedPromptTokens": 12050,
  "systemPromptChars": 9500,
  "toolCount": 12,
  "toolSchemaChars": 19000,
  "largestToolSchemaName": "Edit",
  "largestToolSchemaChars": 4200,
  "maxTokens": 4096,
  "timeToFirstByteMs": 85000,
  "upstreamTotalMs": 360000,
  "totalRequestMs": 360120,
  "responseChars": 3200,
  "estimatedCompletionTokens": 800,
  "statusCode": 200,
  "error": null
}
```

## Comparing Chat vs Coding

Use the summary endpoint:

```bash
curl http://raspberrypi.local:3002/diagnostics/summary
```

Look at:

- `avgByMode.chat.avgTotalRequestMs`
- `avgByMode.chat.avgTimeToFirstByteMs`
- `avgByMode.coding.avgTotalRequestMs`
- `avgByMode.coding.avgTimeToFirstByteMs`
- `avgPromptTokensByMode`
- `avgToolSchemaCharsByMode`
- `toolSchemaCharsToTotalRequestMsCorrelation`

Or open:

```text
http://raspberrypi.local:3002/diagnostics/dashboard
```

## How To Interpret Problems

Problem likely lies in the model when:

- `timeToFirstByteMs` is high even for small chat requests
- prompt tokens and tool schema chars are low
- upstream returns HTTP 200 but first token takes a long time

Problem likely lies in tool schemas when:

- `coding` or `tool_call` is much slower than `chat`
- `toolSchemaChars` is high
- `largestToolSchemaChars` is dominated by one tool
- `toolSchemaCharsToTotalRequestMsCorrelation` is strongly positive

Problem likely lies in tool results when:

- requests with `mode=tool_result` are slow
- `toolResultCharsTotal` or `largestToolResultChars` is high
- prompt tokens jump after a tool execution

Problem likely lies in missing or broken streaming when:

- upstream claims `stream=true`, but client sees output only at the end
- `timeToFirstByteMs` is close to `upstreamTotalMs`
- `sseLineCount` is zero for expected SSE responses

Problem likely lies in upstream or timeout when:

- status code is `502` or `504`
- `error` contains timeout or fetch failure
- `upstream_total_ms` approaches `REQUEST_TIMEOUT_MS`

## Notes

The proxy is deliberately neutral. It does not optimize prompts, trim tool schemas, alter routing, cache responses, or retry model calls. Its job is to preserve behavior and measure what happened.
