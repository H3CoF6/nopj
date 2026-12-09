import { randomInt } from "node:crypto";
import { load } from "cheerio";
import { errorDetails } from "./diagnostics.ts";
import type { HttpsResponse, HttpsSession, ReadOptions } from "./https-session.ts";
import { eams, home, setChallengeCookie } from "./login.ts";

export interface Course {
  evaluationId: string;
  code: string;
  name: string;
  department: string;
  teacher: string;
  rating: string;
}

export class CourseError extends Error {}

interface CourseList {
  courses: Course[];
  semester: string;
  search: URL;
  canContinue: boolean;
  canFinalize: boolean;
  canCancel: boolean;
  fiveStarRange?: { min: number; max: number };
}

const index = new URL("evaluate.action", eams);
const searchPath = new URL("evaluate!search.action", eams).pathname;
const finalSubmit = new URL("evaluate!save.action.action", eams);
export const textbookIndex = new URL("evaluate!textbookEvalIndex.action", eams);
export const textbookQuestionnaire = new URL("evaluate!textbookEval.action", eams);
export const teacherQuestionnaire = new URL("evaluate!loadQtnaire.action", eams);
const courseTable = "#evaluateForm table.gridtable";
const textbookTable = "#qtForm .grid table.gridtable";
const headings = ["课程序号", "课程名称", "开课院系", "任课教师"];
const textbookHeadings = ["教材名称", "教材ISBN", "课程名称", "课程代码", "问卷", "操作"];
const cellText = (value: string) => value.replace(/[\u0000-\u001f\u007f-\u009f\s]+/gu, " ").trim();

export interface Textbook {
  row: string[];
  evaluationId?: string;
}

export interface TextbookList {
  headings: string[];
  books: Textbook[];
  semester: string;
  url: URL;
  teacherEntry?: URLSearchParams;
}

export async function loadCourses(
  session: HttpsSession,
  signal: AbortSignal,
  progress: (message: string) => void,
  log: (message: string) => void,
): Promise<CourseList> {
  const { action, semester } = await loadEvaluationEntry(session, signal, progress, log);
  const search = action && URL.canParse(action, index) ? new URL(action, index) : undefined;
  if (!search || search.origin !== eams.origin || search.pathname !== searchPath ||
      search.username || search.password) {
    throw new CourseError("评教入口缺少有效的课程查询地址。");
  }

  progress("正在查询本学期课程");
  const list = await readPage(session, signal, log, search, index, "课程查询", courseTable,
    new URLSearchParams({ "semester.id": semester }));
  const table = list(courseTable);
  const columns = table.find("thead tr").first().children("th").map((_, th) => cellText(list(th).text())).get();
  const [code, name, department, teacher] = headings.map(heading => columns.indexOf(heading));
  if ([code, name, department, teacher].includes(-1)) {
    throw new CourseError("EAMS 返回的课程表缺少必需的列。");
  }

  const courses: Course[] = [];
  for (const row of table.find("tbody > tr").toArray()) {
    const cells = list(row).children("td");
    if (cells.length === 1 && cells.attr("colspan") === String(columns.length)) continue;
    if (cells.length !== columns.length) throw new CourseError("EAMS 返回的课程表包含无法识别的数据行。");
    const values = cells.map((_, td) => cellText(list(td).text())).get();
    if (!values[code] || !values[name]) throw new CourseError("EAMS 返回的课程记录缺少课程序号或名称。");
    const rating = cells.find('input[type="hidden"][id^="starNum_"]');
    const evaluationId = /^starNum_(\d+)$/.exec(rating.attr("id") ?? "")?.[1];
    if (rating.length !== 1 || !evaluationId) throw new CourseError("EAMS 返回的课程记录缺少有效的评教 ID。");
    courses.push({ evaluationId, code: values[code], name: values[name], department: values[department], teacher: values[teacher],
      rating: rating.attr("value") ?? "" });
  }
  log(`courses count ${courses.length}`);
  const evaluationForm = list("#evaluateForm");
  const controls = evaluationForm.find("input[type=button], button").map((_, button) => list(button).attr("onclick") ?? "").get();
  const canContinue = controls.some(action => /^\s*loadQtnaire\(\);?\s*$/.test(action));
  const saveAction = evaluationForm.attr("action");
  const canFinalize = evaluationForm.attr("method")?.toLowerCase() === "post" && Boolean(saveAction && URL.canParse(saveAction, search) &&
    new URL(saveAction, search).href === finalSubmit.href && controls.some(handler => /^\s*save\(\s*1\s*\);?\s*$/.test(handler)));
  const canCancel = controls.some(handler => /^\s*cancel\(\);?\s*$/.test(handler));
  const range = /评价优秀课程\s*[:：]\s*(\d+)\s*[-－–—]\s*(\d+)\s*门五星课程/.exec(cellText(list("body").text()));
  const fiveStarRange = range ? { min: Number(range[1]), max: Number(range[2]) } : undefined;
  return { courses, semester, search, canContinue, canFinalize, canCancel, fiveStarRange };
}

export async function submitFinalEvaluation(
  session: HttpsSession,
  signal: AbortSignal,
  list: CourseList,
  capture: (page: "final-submit" | "final-redirect" | "final-status", response: HttpsResponse) => void,
  log: (message: string) => void,
): Promise<{ status: number; verified: boolean }> {
  if (!list.canFinalize || list.canCancel || !list.courses.length) throw new CourseError("EAMS 当前没有开放评教总提交。");
  const { courses, semester, search, fiveStarRange } = list;
  const ratings = new Map(courses.map(course => [course.evaluationId, course.rating]));
  if (ratings.size !== courses.length || [...ratings.values()].some(rating => !/^[1-5]$/.test(rating))) {
    throw new CourseError("总提交需要有效且完整的课程星级。");
  }
  const fiveStars = courses.filter(course => course.rating === "5").length;
  if (fiveStarRange && (fiveStars < fiveStarRange.min || fiveStars > fiveStarRange.max)) {
    throw new CourseError(`总提交要求 ${fiveStarRange.min}–${fiveStarRange.max} 门五星；当前有 ${fiveStars} 门。`);
  }
  const form = new URLSearchParams({ "semester.id": semester, status: "1" });
  for (const [id, rating] of ratings) form.append(`starNum${id}`, rating);
  const referer = new URL(search);
  referer.searchParams.set("language", "zh");
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
  const send = async () => {
    try {
      deadline.throwIfAborted();
      log("final submit request started");
      const response = await session.read(finalSubmit, deadline, referer, { ajax: true, form });
      log(`final submit response HTTP ${response.status}`);
      return response;
    } catch (error) {
      signal.throwIfAborted();
      throw new CourseError("总提交响应未收到，结果未知，请核对服务端状态。", { cause: error });
    }
  };
  let response = await send();
  for (let attempt = 0; response.status === 202 && response.body.includes("$_ts.nsd") && attempt < 5; attempt++) {
    try {
      await setChallengeCookie(session, response, deadline);
    } catch (error) {
      capture("final-submit", response);
      signal.throwIfAborted();
      throw new CourseError("总提交遇到瑞数验证，未取得提交结果。", { cause: error });
    }
    response = await send();
  }
  capture("final-submit", response);
  const { status } = response;
  if (status === 302 || status === 303) {
    const location = response.headers.location;
    const target = location && URL.canParse(location, response.url) ? new URL(location, response.url) : undefined;
    if (target?.origin === eams.origin && !target.username && !target.password) {
      try {
        const page = await session.read(target, AbortSignal.any([signal, AbortSignal.timeout(15_000)]), response.url, { sameOriginOnly: true });
        capture("final-redirect", page);
      } catch (error) {
        signal.throwIfAborted();
        log(`final redirect capture failed ${errorDetails(error)}`);
      }
    }
  } else if (status !== 200) {
    throw new CourseError(`总提交返回 HTTP ${status}，请核对留档。`);
  }
  try {
    const page = await readPage(session, signal, log, search, index, "总提交状态", "#evaluateForm",
      new URLSearchParams({ "semester.id": semester }), 6, result => capture("final-status", result));
    const controls = page("#evaluateForm input[type=button], #evaluateForm button");
    const verified = controls.toArray().some(button => /^\s*cancel\(\);?\s*$/.test(page(button).attr("onclick") ?? ""));
    return { status, verified };
  } catch (error) {
    signal.throwIfAborted();
    log(`final status verification failed ${errorDetails(error)}`);
    return { status, verified: false };
  }
}

async function loadEvaluationEntry(
  session: HttpsSession,
  signal: AbortSignal,
  progress: (message: string) => void,
  log: (message: string) => void,
) {
  progress("正在打开学生评教");
  const page = await readPage(session, signal, log, index, home, "评教入口", "#evaluateIndexForm");
  const form = page("#evaluateIndexForm");
  const semester = form.find('input[name="semester.id"]').val();
  if (form.attr("method")?.toLowerCase() !== "post" || typeof semester !== "string" || !/^\d+$/.test(semester)) {
    throw new CourseError("评教入口缺少有效的查询表单或学期。");
  }
  return { action: form.attr("action"), semester };
}

export async function resumeTextbooks(
  session: HttpsSession,
  signal: AbortSignal,
  progress: (message: string) => void,
  log: (message: string) => void,
): Promise<TextbookList> {
  const { semester } = await loadEvaluationEntry(session, signal, progress, log);
  progress("正在读取教材评价");
  const url = new URL(textbookIndex);
  url.searchParams.set("semester.id", semester);
  return loadTextbooks(session, signal, log, url, index, semester);
}

export async function submitCourseRatings(
  session: HttpsSession,
  signal: AbortSignal,
  list: CourseList,
  progress: (message: string) => void,
  log: (message: string) => void,
): Promise<{ fiveStars: number; fourStars: number; textbooks: TextbookList }> {
  const { courses, semester, search, canContinue, fiveStarRange } = list;
  if (!canContinue) throw new CourseError("课程评教页面没有提供进入教材评价的入口。");

  const evaluationIds = courses.map(course => course.evaluationId);
  if (new Set(evaluationIds).size !== evaluationIds.length) {
    throw new CourseError("EAMS 返回了重复的课程评教 ID。");
  }
  const fiveStars = Math.min(5, evaluationIds.length);
  if (fiveStarRange && (fiveStars < fiveStarRange.min || fiveStars > fiveStarRange.max)) {
    throw new CourseError(`本学期要求 ${fiveStarRange.min}–${fiveStarRange.max} 条五星评教，当前计划为 ${fiveStars} 条。`);
  }
  const shuffled = [...evaluationIds];
  for (let i = 0; i < fiveStars; i++) {
    const j = randomInt(i, shuffled.length);
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const selected = new Set(shuffled.slice(0, fiveStars));
  const form = new URLSearchParams({ "semester.id": semester, index: "0", start: "1" });
  for (const id of evaluationIds) form.append(`starNum${id}`, selected.has(id) ? "5" : "4");

  progress("正在发送课程星级并读取教材评价");
  const textbooks = await loadTextbooks(session, signal, log, textbookIndex, search, semester, form);
  return { fiveStars, fourStars: courses.length - fiveStars, textbooks };
}

export async function loadTextbooks(
  session: HttpsSession,
  signal: AbortSignal,
  log: (message: string) => void,
  url: URL,
  referer: URL,
  semester: string,
  form?: URLSearchParams,
): Promise<TextbookList> {
  const page = await readPage(session, signal, log, url, referer, "教材评价清单", textbookTable, form);
  if (page('#qtForm input[name="semester.id"]').val() !== semester) {
    throw new CourseError("教材评价清单的学期与请求不一致。");
  }
  const table = page(textbookTable).first();
  const columns = table.find("thead tr").first().children("th").map((_, th) => cellText(page(th).text())).get();
  const positions = textbookHeadings.map(heading => columns.indexOf(heading));
  if (positions.includes(-1)) throw new CourseError("EAMS 返回的教材表缺少必需的列。");

  const books: Textbook[] = [];
  const ids = new Set<string>();
  for (const row of table.find("tbody > tr").toArray()) {
    const cells = page(row).children("td");
    if (cells.length === 1 && cells.attr("colspan") === String(columns.length)) continue;
    if (cells.length !== columns.length) throw new CourseError("EAMS 返回的教材表包含无法识别的数据行。");
    const values = positions.map(position => cellText(cells.eq(position).text()));
    const action = cells.eq(positions[5]).find("a[href]");
    if (action.length === 0 && values[5] === "评教完成") {
      books.push({ row: values });
      continue;
    }
    const href = action.attr("href");
    const link = href && URL.canParse(href, url) ? new URL(href, url) : undefined;
    const evaluationId = link?.searchParams.get("evaTextbook.id") ?? "";
    if (action.length !== 1 || link?.origin !== eams.origin || link.pathname !== textbookQuestionnaire.pathname ||
        link.username || link.password || link.hash || link.searchParams.size !== 1 ||
        !/^\d+$/.test(evaluationId) || ids.has(evaluationId)) {
      throw new CourseError("教材清单含有无法识别或重复的评教入口。");
    }
    ids.add(evaluationId);
    books.push({ row: values, evaluationId });
  }
  log(`textbooks count ${books.length}, pending ${ids.size}`);
  const entry = page("#qtForm");
  const action = entry.attr("action");
  const student = entry.find('input[type="hidden"][name="std.id"]').val();
  const entryIndex = entry.find('input[type="hidden"][name="index"]').val();
  const teacherEntry = action && URL.canParse(action, url) && new URL(action, url).href === teacherQuestionnaire.href &&
    entry.attr("method")?.toLowerCase() === "post" && typeof student === "string" && /^\d+$/.test(student) && entryIndex === "0"
    ? new URLSearchParams({ "std.id": student, "semester.id": semester, index: entryIndex })
    : undefined;
  return { headings: textbookHeadings, books, semester, url, teacherEntry };
}

export async function readPage(
  session: HttpsSession,
  signal: AbortSignal,
  log: (message: string) => void,
  url: URL,
  referer: URL,
  stage: string,
  selector: string,
  form?: URLSearchParams,
  challengeAttempts = 6,
  capture?: (response: HttpsResponse) => void,
) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(40_000)]);
  const options: ReadOptions = { ajax: true, form };
  const request = async () => {
    try {
      const response = await session.read(url, deadline, referer, options);
      return { response, html: load(response.body.toString("utf8")) };
    } catch (error) {
      if (signal.aborted) throw error;
      log(`courses request failure ${url.pathname} ${errorDetails(error)}`);
      throw new CourseError(deadline.aborted ? `${stage}请求超时。` : `${stage}请求失败，请检查网络。`, { cause: error });
    }
  };
  let { response, html } = await request();
  for (let attempt = 1; response.url.pathname === url.pathname && !html(selector).length && response.body.includes("$_ts.nsd"); attempt++) {
    log(`courses challenge ${url.pathname} attempt ${attempt}`);
    if (attempt > challengeAttempts) throw new CourseError(`${stage}更新验证 Cookie 后仍被瑞数拦截，请稍后重试。`);
    try {
      await setChallengeCookie(session, response, deadline);
    } catch (error) {
      if (signal.aborted) throw error;
      log(`courses challenge failure ${url.pathname} ${errorDetails(error)}`);
      if (attempt >= challengeAttempts || deadline.aborted) {
        throw new CourseError(deadline.aborted
          ? `${stage}处理验证页面超时，请稍后重试。`
          : `${stage}遇到瑞数拦截，验证求解多次失败，请稍后重试。`, { cause: error });
      }
      ({ response, html } = await request());
      continue;
    }
    ({ response, html } = await request());
  }
  capture?.(response);
  if ((response.status >= 300 && response.status < 400) || response.url.pathname !== url.pathname) {
    throw new CourseError(`${stage}被重定向，EAMS 会话可能已失效，请重新登录。`);
  }
  if (response.status !== 200) throw new CourseError(`${stage}返回 HTTP ${response.status}。`);
  if (!html(selector).length) throw new CourseError(`${stage}返回的页面缺少预期内容。`);
  return html;
}
