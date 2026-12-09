import { appendFileSync } from "node:fs";
import type { Browser } from "playwright";
import { createLoginPage, launchBrowser, LoginError, loginWithWeChat } from "./login.ts";
import { Terminal } from "./terminal.ts";

declare const EAMS_DEBUG_DEFAULT: boolean;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(
      "用法：node main.mjs [--log | --no-log]\n\n" +
      "使用微信扫码登录电子科技大学 EAMS。按 Ctrl+C 取消。\n" +
      `本地调试日志默认${EAMS_DEBUG_DEFAULT ? "开启" : "关闭"}。`,
    );
    return;
  }
  if (args.length > 1 || (args.length === 1 && args[0] !== "--log" && args[0] !== "--no-log")) {
    console.error("未知参数，请运行 node main.mjs --help。");
    process.exitCode = 1;
    return;
  }
  if (!process.stderr.isTTY) {
    console.error("请在交互式终端运行，以便显示微信二维码。");
    process.exitCode = 1;
    return;
  }

  const log = createLogger(args[0] === "--log" || (args[0] !== "--no-log" && EAMS_DEBUG_DEFAULT));
  const terminal = new Terminal();
  terminal.update("initializing");
  let browser: Browser | undefined;
  let interrupted = false;
  const cancel = () => {
    interrupted = true;
    void browser?.close().catch(() => {});
  };
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    log("browser launch");
    browser = await launchBrowser();
    log("browser ready");
    if (interrupted) throw new LoginError("已取消登录。");
    const page = await createLoginPage(browser);
    await loginWithWeChat(page, status => terminal.update(status), image => terminal.showQr(image), log);
    log("result success");
    terminal.finish("EAMS 登录成功，已取得会话 Cookie。", true);
  } catch (error) {
    log(`result ${interrupted ? "canceled" : "failed"}`);
    const message = interrupted
      ? "已取消登录。"
      : error instanceof LoginError ? error.message : "登录过程中发生错误。";
    terminal.finish(message, false);
    process.exitCode = interrupted ? 130 : 1;
  } finally {
    await browser?.close().catch(() => {});
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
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
