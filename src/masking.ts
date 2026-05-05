const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[MASKED_PRIVATE_KEY]"],
  [/\bsk-[A-Za-z0-9_-]{12,}\b/g, "sk-[MASKED]"],
  [/\b(api[_-]?key|access[_-]?token|secret|password)\s*=\s*["']?[^"'&\s]{6,}/gi, "$1=[MASKED]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer [MASKED]"],
  [/\bx-api-key\b\s*[:=]\s*["']?[^"',\s]{6,}/gi, "x-api-key: [MASKED]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[MASKED_JWT]"],
  [/\b[A-Za-z0-9_-]{48,}\b/g, "[MASKED_TOKEN]"]
];

export function maskSecrets(text: string): string {
  let masked = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    masked = masked.replace(pattern, replacement);
  }
  return masked;
}

export function safePreview(value: unknown, maxChars = 200): string {
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  return maskSecrets((raw ?? "").slice(0, maxChars));
}
