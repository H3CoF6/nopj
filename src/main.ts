import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { CourseError, loadCourses } from "./courses.ts";
import { errorDetails } from "./diagnostics.ts";
import { LoginError, loginWithWeChat } from "./login.ts";
import { readSessionCache, saveSessionCache } from "./session-cache.ts";
import { Terminal } from "./terminal.ts";

declare const EAMS_DEBUG_DEFAULT: boolean;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(
      "用法：node main.mjs [--log | --no-log] [--fresh-login]\n\n" +
      "使用微信扫码登录电子科技大学 EAMS，查询本学期评教课程。按 Ctrl+C 取消。\n" +
      "默认尝试恢复本地 EAMS 会话。换账号时可加 --fresh-login 重新扫码。\n" +
      `本地调试日志默认${EAMS_DEBUG_DEFAULT ? "开启" : "关闭"}。`,
    );
    return;
  }
  const flags = new Set(args);
  if (flags.size !== args.length || args.some(arg => !["--log", "--no-log", "--fresh-login"].includes(arg)) ||
      (flags.has("--log") && flags.has("--no-log"))) {
    console.error("未知参数，请运行 node main.mjs --help。");
    process.exitCode = 1;
    return;
  }
  if (!process.stderr.isTTY) {
    console.error("请在交互式终端运行，以便显示微信二维码。");
    process.exitCode = 1;
    return;
  }

  const log = createLogger(flags.has("--log") || (!flags.has("--no-log") && EAMS_DEBUG_DEFAULT));
  const terminal = new Terminal();
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  let signedIn = false;
  try {
    const cached = flags.has("--fresh-login") ? undefined : readSessionCache(log);
    const { session, profile, resumed } = await loginWithWeChat(
      controller.signal, status => terminal.update(status), image => terminal.showQr(image), log,
      cached,
    );
    signedIn = true;
    log("result success");
    terminal.finish(resumed ? "已恢复 EAMS 登录" : "EAMS 登录成功", true, profile);
    if (!saveSessionCache(session.cookies, log)) {
      process.stderr.write("  无法保存本地会话，下次可能需要重新扫码。\n");
    }
    if (!profile) process.stderr.write("  EAMS 首页未提供姓名和学号。\n");
    if (!await confirmCourses(controller.signal)) {
      log("courses result canceled");
      terminal.finish("已退出评教流程。", false);
      return;
    }
    log("courses confirmed");
    const courses = await loadCourses(session, controller.signal, message => terminal.progress(message), log);
    if (!saveSessionCache(session.cookies, log)) {
      process.stderr.write("  无法保存更新后的本地会话，下次可能需要重新扫码。\n");
    }
    terminal.showCourses(courses);
    log("courses result success");
  } catch (error) {
    const interrupted = controller.signal.aborted;
    log(`${signedIn ? "courses " : ""}result ${interrupted ? "canceled" : "failed"}`);
    if (!interrupted) log(`failure detail ${errorDetails(error)}`);
    const message = interrupted
      ? signedIn ? "已取消评教流程。" : "已取消登录。"
      : error instanceof LoginError || error instanceof CourseError ? error.message
        : signedIn ? "查询评教课程时发生错误。" : "登录过程中发生错误。";
    if (!interrupted && error instanceof CourseError) log(`courses failure ${error.message}`);
    terminal.finish(message, false);
    process.exitCode = interrupted ? 130 : 1;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}

async function confirmCourses(signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  const input = createInterface({ input: process.stdin, terminal: false });
  const close = () => input.close();
  signal.addEventListener("abort", close, { once: true });
  try {
    process.stderr.write("  ↵  按 Enter 开始评教流程，查询本学期课程 · Ctrl+C 退出\n");
    for await (const line of input) {
      signal.throwIfAborted();
      if (!line.trim()) return true;
    }
    signal.throwIfAborted();
    return false;
  } finally {
    signal.removeEventListener("abort", close);
    input.close();
  }
}

function createLogger(enabled: boolean): (message: string) => void {
  const file = new URL("./.eams-debug.log", import.meta.url);
  const log = (message: string) => {
    if (!enabled) return;
    try {
      appendFileSync(file, `${new Date().toISOString()} [${process.pid}] ${message}\n`, { mode: 0o600 });
    } catch {
      enabled = false;
    }
  };
  if (enabled) {
    log("session start");
    if (!enabled) console.error("无法写入 .eams-debug.log。");
  }
  return log;
}

await main();
