import { appendFileSync } from "node:fs";

const logFile = new URL("./.eams-debug.log", import.meta.url);

export function writeDebugLog(event: string, data: Record<string, unknown> = {}): void {
  try {
    appendFileSync(logFile, `${JSON.stringify({ time: new Date().toISOString(), event, ...data })}\n`);
  } catch {
    // Diagnostics are best effort.
  }
}

export function describeError(error: unknown, depth = 0): Record<string, unknown> {
  if (!(error instanceof Error)) return { message: String(error) };
  const cause = depth < 4 && error.cause !== undefined ? describeError(error.cause, depth + 1) : undefined;
  return {
    name: error.name,
    message: error.message,
    stack: error.stack?.split("\n").slice(0, 12).join("\n"),
    ...(cause ? { cause } : {}),
  };
}
