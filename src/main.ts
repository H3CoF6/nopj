import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { CourseError, loadCourses, resumeTextbooks, submitCourseRatings, submitFinalEvaluation, type TextbookList } from "./courses.ts";
import { errorDetails } from "./diagnostics.ts";
import type { HttpsResponse } from "./https-session.ts";
import { LoginError, loginWithWeChat } from "./login.ts";
import { readSessionCache, saveSessionCache } from "./session-cache.ts";
import { Terminal } from "./terminal.ts";
import { completeTeacherEvaluations } from "./teachers.ts";
import { prepareTextbooks, submitTextbooks } from "./textbooks.ts";

declare const EAMS_DEBUG_DEFAULT: boolean;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(
      "用法：node main.mjs [--log | --no-log] [--fresh-login] [--textbooks | --final-submit]\n\n" +
      "登录电子科技大学 EAMS，随机为 5 条课程评教打五星，其余打四星。随后可逐本提交教材问卷和逐份提交教师评教。按 Ctrl+C 取消。\n" +
      "--textbooks 使用本地 EAMS 会话从教材评教继续。教师评教会保留可识别的完整答案，其余随机填写。\n" +
      "--final-submit 直接进入总提交。会话过期时可加 --fresh-login 重新扫码。\n" +
      "默认尝试恢复本地 EAMS 会话。换账号时可加 --fresh-login 重新扫码。\n" +
      `本地调试日志默认${EAMS_DEBUG_DEFAULT ? "开启" : "关闭"}。`,
    );
    return;
  }
  const flags = new Set(args);
  const resumeAtTextbooks = flags.has("--textbooks");
  const finalOnly = flags.has("--final-submit");
  const freshLogin = flags.has("--fresh-login");
  if (flags.size !== args.length || args.some(arg => !["--log", "--no-log", "--fresh-login", "--textbooks", "--final-submit"].includes(arg)) ||
      (flags.has("--log") && flags.has("--no-log")) || (resumeAtTextbooks && finalOnly) ||
      (resumeAtTextbooks && freshLogin)) {
    console.error("未知参数，请运行 node main.mjs --help。");
    process.exitCode = 1;
    return;
  }
  if (!process.stderr.isTTY) {
    console.error("请在交互式终端运行。");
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
  let archive: string | undefined;
  let archiveFailed = false;
  const capture = (page: string, response: HttpsResponse) => {
    try {
      archive ??= mkdtempSync(fileURLToPath(new URL("./.eams-final-", import.meta.url)));
      const { status, url, headers, body } = response;
      writeFileSync(join(archive, `${page}.json`), JSON.stringify({
        status, url: url.href, location: headers.location, contentType: headers["content-type"],
      }, null, 2) + "\n", { mode: 0o600 });
      if (body.length) writeFileSync(join(archive, `${page}.html`), body, { mode: 0o600 });
    } catch (error) {
      archiveFailed = true;
      log(`final archive failed ${errorDetails(error)}`);
    }
  };
  try {
    const cached = freshLogin ? undefined : readSessionCache(log);
    const { session, profile, resumed } = await loginWithWeChat(
      controller.signal, status => terminal.update(status), image => terminal.showQr(image), log,
      cached, resumeAtTextbooks || (finalOnly && !freshLogin),
    );
    signedIn = true;
    log("result success");
    terminal.finish(resumed ? "已恢复 EAMS 登录" : "EAMS 登录成功", true, profile);
    if (!saveSessionCache(session.cookies, log)) {
      process.stderr.write("  无法保存本地会话，下次可能需要重新扫码。\n");
    }
    if (!profile) process.stderr.write("  EAMS 首页未提供姓名和学号。\n");
    const progress = (message: string) => terminal.progress(message);
    const signal = controller.signal;
    const finalize = async (expectedSemester?: string) => {
      const list = await loadCourses(session, signal, progress, log);
      if (expectedSemester && list.semester !== expectedSemester) throw new CourseError("总提交页面的学期已变化。");
      if (list.canCancel && !list.canFinalize) {
        terminal.finish("EAMS 显示本学期评教已提交。", true);
        return;
      }
      if (!list.canFinalize) throw new CourseError("EAMS 当前没有开放评教总提交。");
      terminal.finish(`待总提交 · 学期 ${list.semester} · ${list.courses.length} 门课程`, true);
      if (!await confirm(signal, "总提交后不可更改。输入 submit 并按 Enter 确认 · Ctrl+C 退出", ["submit", "提交"], { emptyCancels: false })) {
        terminal.finish("终端输入已结束，未收到总提交确认。", false);
        return;
      }
      terminal.finish("已收到确认，正在发送总提交请求。", true);
      progress("正在等待 EAMS 响应并核对提交状态");
      const { status, verified } = await submitFinalEvaluation(session, signal, list, capture, log);
      if (!verified) throw new CourseError(`总提交返回 HTTP ${status}，未核实为已提交。请查看末页留档。`);
      terminal.finish("本学期评教已总提交 · EAMS 状态已核对", true);
    };
    try {
      if (finalOnly) {
        await finalize();
        return;
      }
      let textbooks: TextbookList;
      if (resumeAtTextbooks) {
        textbooks = await resumeTextbooks(session, controller.signal, progress, log);
      } else {
        if (!await confirm(controller.signal, "↵  按 Enter 随机评星并进入教材评价 · Ctrl+C 退出", "")) {
          log("courses result canceled");
          terminal.finish("已退出评教流程。", false);
          return;
        }
        log("courses confirmed");
        const list = await loadCourses(session, controller.signal, progress, log);
        terminal.showCourses(list.courses);
        if (!list.courses.length) return;
        const result = await submitCourseRatings(session, controller.signal, list, progress, log);
        terminal.finish(`已发送课程星级 · 五星 ${result.fiveStars} 条 · 四星 ${result.fourStars} 条`, true);
        textbooks = result.textbooks;
        log("courses result success");
      }
      terminal.showTextbooks(textbooks.headings, textbooks.books.map(book => book.row));
      const prepared = await prepareTextbooks(session, controller.signal, textbooks, progress, log);
      if (prepared.length) {
        terminal.showTextbookAnswers(prepared);
        if (!await confirm(controller.signal, `每份教材问卷只能提交一次。输入「提交」并按 Enter，逐本提交以上 ${prepared.length} 份问卷，再逐份提交教师评教 · 直接按 Enter 退出`, "提交")) {
          terminal.finish("已退出教材评教。", false);
          return;
        }
        const total = textbooks.books.length;
        let done = total - prepared.length;
        textbooks = await submitTextbooks(session, controller.signal, textbooks, prepared, progress,
          title => terminal.finish(`教材评教完成 · ${++done}/${total} · ${title}`, true), log);
        terminal.showTextbooks(textbooks.headings, textbooks.books.map(book => book.row));
      }
      const { total, confirmationStatus } = await completeTeacherEvaluations(session, signal, textbooks, progress, terminal.teacherProgress, log, capture);
      terminal.finish(`教师阶段已发送最终确认 · ${total} 份问卷 · HTTP ${confirmationStatus}`, true);
      await finalize(textbooks.semester);
    } finally {
      if (!saveSessionCache(session.cookies, log)) {
        process.stderr.write("  无法保存更新后的本地会话，下次可能需要重新扫码。\n");
      }
    }
  } catch (error) {
    const interrupted = controller.signal.aborted;
    log(`${signedIn ? "courses " : ""}result ${interrupted ? "canceled" : "failed"}`);
    if (!interrupted) log(`failure detail ${errorDetails(error)}`);
    const message = error instanceof CourseError ? error.message : interrupted
      ? signedIn ? "已取消评教流程。" : "已取消登录。"
      : error instanceof LoginError ? error.message
        : signedIn ? "评教流程发生错误。" : "登录过程中发生错误。";
    if (!interrupted && error instanceof CourseError) log(`courses failure ${error.message}`);
    terminal.finish(message, false);
    process.exitCode = interrupted ? 130 : 1;
  } finally {
    if (archive) process.stderr.write(`  末页留档 · ${basename(archive)}/\n`);
    if (archiveFailed) process.stderr.write("  部分末页留档写入失败。\n");
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}

async function confirm(signal: AbortSignal, prompt: string, expected: string | readonly string[], { emptyCancels = true } = {}): Promise<boolean> {
  signal.throwIfAborted();
  const input = createInterface({ input: process.stdin, terminal: false });
  const close = () => input.close();
  signal.addEventListener("abort", close, { once: true });
  try {
    process.stderr.write(`  ${prompt}\n`);
    const answers = typeof expected === "string" ? [expected] : expected;
    let reminderShown = false;
    for await (const line of input) {
      signal.throwIfAborted();
      const value = line.trim();
      if (answers.includes(value)) return true;
      if (!value && emptyCancels) return false;
      if (!emptyCancels) {
        if (!reminderShown) {
          process.stderr.write("  尚未提交。请输入 submit 后按 Enter。\n");
          reminderShown = true;
        }
        continue;
      }
      process.stderr.write(`  ${prompt}\n`);
    }
    signal.throwIfAborted();
    return false;
  } finally {
    signal.removeEventListener("abort", close);
    input.close();
    process.stdin.pause();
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
