import { parseExpression } from "@babel/parser";
import { CourseError, loadTextbooks, readPage, textbookIndex, textbookQuestionnaire, type TextbookList } from "./courses.ts";
import { errorDetails } from "./diagnostics.ts";
import type { HttpsSession } from "./https-session.ts";
import { eams, setChallengeCookie } from "./login.ts";

const finishAnswer = new URL("evaluate!finishAnswer.action", eams);
const formSelector = "#app-main #actionForm";

interface PreparedTextbook {
  id: string;
  title: string;
  row: string[];
  url: URL;
  form: URLSearchParams;
  answers: { question: string; option: string; score: number }[];
}

export async function prepareTextbooks(
  session: HttpsSession,
  signal: AbortSignal,
  list: TextbookList,
  progress: (message: string) => void,
  log: (message: string) => void,
): Promise<PreparedTextbook[]> {
  const prepared: PreparedTextbook[] = [];
  for (const { row, evaluationId: id } of list.books) {
    if (!id) continue;
    const [title] = row;
    progress(`正在读取教材问卷 · ${title}`);
    const url = new URL(textbookQuestionnaire);
    url.searchParams.set("evaTextbook.id", id);
    url.searchParams.set("_", String(Date.now()));
    const page = await readPage(session, signal, log, url, list.url, "教材问卷", formSelector);
    const form = page(formSelector);
    const action = form.attr("action");
    const endpoint = action && URL.canParse(action, url) ? new URL(action, url) : undefined;
    const fields = new URLSearchParams();
    for (const name of ["evaTextbook.id", "questionnaire.id", "semester.id"]) {
      const input = form.find(`input[type="hidden"][name="${name}"]`);
      const value = input.val();
      if (input.length !== 1 || typeof value !== "string" || !/^\d+$/.test(value)) {
        throw new CourseError(`《${title}》的问卷缺少有效的 ${name}。`);
      }
      fields.set(name, value);
    }
    if (form.length !== 1 || endpoint?.href !== finishAnswer.href || form.attr("method")?.toLowerCase() !== "post" ||
        fields.get("evaTextbook.id") !== id || fields.get("semester.id") !== list.semester) {
      throw new CourseError(`《${title}》的问卷表单与教材清单不一致。`);
    }
    const answers = readAnswers(page("script").toArray().map(script => page(script).text()), title);
    for (const [index, { question, option, score }] of answers.entries()) {
      fields.set(`result1_${index}.questionName`, question);
      fields.set(`result1_${index}.content`, option);
      fields.set(`result1_${index}.score`, String(score));
    }
    fields.set("result1Num", String(answers.length));
    fields.set("result2Num", "0");
    prepared.push({ id, title, row, url, form: fields, answers });
  }
  return prepared;
}

function readAnswers(scripts: string[], title: string): PreparedTextbook["answers"] {
  const invalid = () => new CourseError(`《${title}》的问卷格式或选项无法识别。`);
  const script = scripts.find(value => /\bQUESTIONS\s*=\s*new Questions\(/.test(value));
  const literal = script && /\bQUESTIONS\s*=\s*new Questions\(\s*eval\(\s*('(?:\\[\s\S]|[^'\\])*')\s*\)\s*\)/.exec(script)?.[1];
  if (!literal || !script || !/\bCONFLICTS\s*=\s*new QuestionConflicts\(\s*\[\s*\]\s*\)/.test(script)) throw invalid();

  let questions: unknown;
  try {
    const expression = parseExpression(literal);
    if (expression.type !== "StringLiteral") throw invalid();
    questions = JSON.parse(expression.value);
  } catch {
    throw invalid();
  }
  if (!Array.isArray(questions)) throw invalid();
  const answers: PreparedTextbook["answers"] = [];
  const names = new Set<string>();
  for (const question of questions) {
    if (question?.type === "subtitle") continue;
    if (question?.type !== "question" || question.objective !== true || question.questionType !== "选择题" ||
        typeof question.name !== "string" || !question.name.trim() || names.has(question.name) ||
        !isWeight(question.proportion) || !Array.isArray(question.options) || !question.options.length) {
      throw invalid();
    }
    const options = question.options as { name: string; proportion: number }[];
    if (options.some(option => typeof option?.name !== "string" || !option.name.trim() || !isWeight(option.proportion))) {
      throw invalid();
    }
    const highest = Math.max(...options.map(option => option.proportion));
    const choices = options.filter(option => option.proportion === highest);
    if (choices.length !== 1) throw invalid();
    names.add(question.name);
    answers.push({
      question: question.name,
      option: choices[0].name,
      score: Number((question.proportion * highest * 100).toFixed(10)),
    });
  }
  if (!answers.length) throw invalid();
  return answers;
}

function isWeight(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

export async function submitTextbooks(
  session: HttpsSession,
  signal: AbortSignal,
  list: TextbookList,
  prepared: PreparedTextbook[],
  progress: (message: string) => void,
  completed: (title: string) => void,
  log: (message: string) => void,
): Promise<TextbookList> {
  for (const book of prepared) {
    signal.throwIfAborted();
    if (!list.books.some(entry => entry.evaluationId === book.id && sameBook(entry.row, book.row))) {
      throw new CourseError(`《${book.title}》的评教状态已变化，请重新读取教材清单。`);
    }
    progress(`正在提交教材评教 · ${book.title}`);
    const previousCount = completedCount(list, book.row);
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(40_000)]);
      const send = () => session.read(finishAnswer, deadline, book.url, { ajax: true, form: book.form });
      let response = await send();
      for (let attempt = 1; attempt <= 3 && response.status === 202 && response.body.includes("$_ts.nsd"); attempt++) {
        // Reconcile the one-time submission before retrying an intercepted request.
        const current = await loadTextbooks(session, deadline, log, list.url, book.url, list.semester);
        if (!current.books.some(entry => entry.evaluationId === book.id && sameBook(entry.row, book.row)) ||
            completedCount(current, book.row) !== previousCount) {
          throw new Error("Textbook state changed after interception");
        }
        for (let solve = 1; ; solve++) {
          try {
            await setChallengeCookie(session, response, deadline);
            break;
          } catch (error) {
            log(`textbooks challenge failure ${errorDetails(error)}`);
            deadline.throwIfAborted();
            if (solve === 3) throw error;
          }
        }
        response = await send();
      }
      const location = response.headers.location;
      const next = location && URL.canParse(location, finishAnswer) ? new URL(location, finishAnswer) : undefined;
      if (response.status !== 302 || next?.origin !== eams.origin || next.pathname !== textbookIndex.pathname ||
          next.username || next.password || next.hash || next.searchParams.getAll("semester.id").length !== 1 ||
          next.searchParams.get("semester.id") !== list.semester) {
        throw new Error(`Unexpected textbook submit response (HTTP ${response.status})`);
      }
      const updated = await loadTextbooks(session, deadline, log, next, book.url, list.semester);
      if (updated.books.some(entry => entry.evaluationId === book.id) ||
          completedCount(updated, book.row) !== previousCount + 1) {
        throw new Error("Textbook was not marked complete");
      }
      list = updated;
    } catch (error) {
      throw new CourseError(`无法确认《${book.title}》的提交结果。请先重新读取教材清单，核对后再继续。`, { cause: error });
    }
    completed(book.title);
  }
  return list;
}

function completedCount(list: TextbookList, row: string[]): number {
  return list.books.filter(entry => !entry.evaluationId && sameBook(entry.row, row)).length;
}

function sameBook(left: string[], right: string[]): boolean {
  return left.slice(0, 5).every((value, index) => value === right[index]);
}
