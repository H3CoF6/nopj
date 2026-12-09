import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { CookieJar, type SerializedCookieJar } from "tough-cookie";
import { eams } from "./login.ts";

const cache = new URL("./.eams-session.json", import.meta.url);

export function readSessionCache(log: (message: string) => void): CookieJar | undefined {
  try {
    const data = JSON.parse(readFileSync(cache, "utf8")) as SerializedCookieJar;
    data.cookies = data.cookies.filter(cookie => cookie.domain === eams.hostname);
    return CookieJar.deserializeSync(data);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") log("session cache read failed");
  }
}

export function saveSessionCache(jar: CookieJar, log: (message: string) => void): boolean {
  const temp = new URL(`./.eams-session.${randomUUID()}.tmp`, cache);
  try {
    const data = jar.serializeSync();
    if (!data) throw new Error("Unable to serialize EAMS session");
    data.cookies = data.cookies.filter(cookie => cookie.domain === eams.hostname);
    writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: "wx" });
    renameSync(temp, cache);
    return true;
  } catch {
    log("session cache write failed");
    try {
      rmSync(temp, { force: true });
    } catch {
      log("session cache cleanup failed");
    }
    return false;
  }
}
