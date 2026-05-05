import { createReadStream, existsSync } from "node:fs";
import { mkdir, appendFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { DiagnosticEntry } from "./types.js";

export function resolveLogFile(logFile: string): string {
  return resolve(process.cwd(), logFile);
}

export async function ensureLogDir(logFile: string): Promise<void> {
  await mkdir(dirname(resolveLogFile(logFile)), { recursive: true });
}

export async function writeDiagnostic(logFile: string, entry: DiagnosticEntry): Promise<void> {
  await ensureLogDir(logFile);
  await appendFile(resolveLogFile(logFile), `${JSON.stringify(entry)}\n`, "utf8");
}

export async function logFileExists(logFile: string): Promise<boolean> {
  try {
    const info = await stat(resolveLogFile(logFile));
    return info.isFile();
  } catch {
    return false;
  }
}

export async function readLatestDiagnostics(logFile: string, limit: number): Promise<DiagnosticEntry[]> {
  const file = resolveLogFile(logFile);
  if (!existsSync(file)) return [];
  const lines: string[] = [];
  const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    lines.push(line);
    if (lines.length > limit) lines.shift();
  }
  return lines.map((line) => JSON.parse(line) as DiagnosticEntry);
}

export async function readAllDiagnostics(logFile: string): Promise<DiagnosticEntry[]> {
  const file = resolveLogFile(logFile);
  if (!existsSync(file)) return [];
  const entries: DiagnosticEntry[] = [];
  const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line) as DiagnosticEntry);
    } catch {
      // Ignore malformed historical lines so diagnostics endpoints stay available.
    }
  }
  return entries;
}
