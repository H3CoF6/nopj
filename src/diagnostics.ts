// Keep response data, credentials and arbitrary exception messages out of logs.
export function errorDetails(error: unknown): string {
  const details: string[] = [];
  const seen = new Set<unknown>();
  let current = error;
  while (current instanceof Error && !seen.has(current) && seen.size < 4) {
    seen.add(current);
    const name = ["Error", "TypeError", "RangeError", "SyntaxError", "AbortError", "TimeoutError"].includes(current.name)
      ? current.name : "Error";
    const category = /Cannot (?:read|set) properties of (undefined|null)/.exec(current.message)?.[0];
    const code = (current as NodeJS.ErrnoException).code;
    const safeCode = typeof code === "string" && /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ABORT_ERR)$/.test(code)
      ? ` code=${code}` : "";
    const frames = (current.stack ?? "").split("\n").slice(1)
      .filter(line => /^\s+at /.test(line))
      .map(line => /[/\\]([A-Za-z0-9_.-]+\.(?:cjs|mjs|js|ts):\d+:\d+)\)?$/.exec(line)?.[1])
      .filter((frame): frame is string => Boolean(frame)).slice(0, 6);
    details.push(`${name}${safeCode}${category ? ` category=${category}` : ""}${frames.length ? ` frames=${frames.join(",")}` : ""}`);
    current = current.cause;
  }
  return details.join(" caused-by ") || "UnknownError";
}
