import { randomInt } from "node:crypto";
import { load } from "cheerio";
import { errorDetails } from "./diagnostics.ts";
import type { HttpsSession, ReadOptions } from "./https-session.ts";
import { eams, home, setChallengeCookie } from "./login.ts";

export interface Course {
  evaluationId: string;
  code: string;
  name: string;
  department: string;
  teacher: string;
}

export class CourseError extends Error {}

interface CourseList {
  courses: Course[];
  semester: string;
  search: URL;
  canContinue: boolean;
  fiveStarRange?: { min: number; max: number };
}

const index = new URL("evaluate.action", eams);
const searchPath = new URL("evaluate!search.action", eams).pathname;
const textbookIndex = new URL("evaluate!textbookEvalIndex.action", eams);
const courseTable = "#evaluateForm table.gridtable";
const textbookTable = "#qtForm .grid table.gridtable";
const headings = ["课程序号", "课程名称", "开课院系", "任课教师"];
const textbookHeadings = ["教材名称", "教材ISBN", "课程名称", "课程代码", "问卷", "操作"];
const challengeAttempts = 6;
const cellText = (value: string) => value.replace(/[\u0000-\u001f\u007f-\u009f\s]+/gu, " ").trim();

export async function loadCourses(
  session: HttpsSession,
  signal: AbortSignal,
  progress: (message: string) => void,
  log: (message: string) => void,
): Promise<CourseList> {
  progress("正在打开学生评教");
  const page = await readPage(session, signal, log, index, home, "评教入口", "#evaluateIndexForm");
  const form = page("#evaluateIndexForm");
  const action = form.attr("action");
  const semester = form.find('input[name="semester.id"]').val();
  const search = action && URL.canParse(action, index) ? new URL(action, index) : undefined;
  if (!search || search.origin !== eams.origin || search.pathname !== searchPath ||
      search.username || search.password || form.attr("method")?.toLowerCase() !== "post" ||
      typeof semester !== "string" || !/^\d+$/.test(semester)) {
    throw new CourseError("评教入口缺少有效的课程查询表单或学期。");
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
    courses.push({ evaluationId, code: values[code], name: values[name], department: values[department], teacher: values[teacher] });
  }
  log(`courses count ${courses.length}`);
  const canContinue = list("#evaluateForm input[type=button]").toArray()
    .some(button => /^\s*loadQtnaire\(\);?\s*$/.test(list(button).attr("onclick") ?? ""));
  const range = /评价优秀课程\s*[:：]\s*(\d+)\s*[-－–—]\s*(\d+)\s*门五星课程/.exec(cellText(list("body").text()));
  const fiveStarRange = range ? { min: Number(range[1]), max: Number(range[2]) } : undefined;
  return { courses, semester, search, canContinue, fiveStarRange };
}

export async function submitCourseRatings(
  session: HttpsSession,
  signal: AbortSignal,
  list: CourseList,
  progress: (message: string) => void,
  log: (message: string) => void,
): Promise<{ fiveStars: number; fourStars: number; textbooks: { headings: string[]; rows: string[][] } }> {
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
  const page = await readPage(session, signal, log, textbookIndex, search, "进入教材评价", textbookTable, form);
  const table = page(textbookTable).first();
  const columns = table.find("thead tr").first().children("th").map((_, th) => cellText(page(th).text())).get();
  const positions = textbookHeadings.map(heading => columns.indexOf(heading));
  if (positions.includes(-1)) throw new CourseError("EAMS 返回的教材表缺少必需的列。");

  const rows: string[][] = [];
  for (const row of table.find("tbody > tr").toArray()) {
    const cells = page(row).children("td");
    if (cells.length === 1 && cells.attr("colspan") === String(columns.length)) continue;
    if (cells.length !== columns.length) throw new CourseError("EAMS 返回的教材表包含无法识别的数据行。");
    rows.push(positions.map(position => cellText(cells.eq(position).text())));
  }
  log(`textbooks count ${rows.length}`);
  return { fiveStars, fourStars: courses.length - fiveStars, textbooks: { headings: textbookHeadings, rows } };
}

async function readPage(
  session: HttpsSession,
  signal: AbortSignal,
  log: (message: string) => void,
  url: URL,
  referer: URL,
  stage: string,
  selector: string,
  form?: URLSearchParams,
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
  if ((response.status >= 300 && response.status < 400) || response.url.pathname !== url.pathname) {
    throw new CourseError(`${stage}被重定向，EAMS 会话可能已失效，请重新登录。`);
  }
  if (response.status !== 200) throw new CourseError(`${stage}返回 HTTP ${response.status}。`);
  if (!html(selector).length) throw new CourseError(`${stage}返回的页面缺少预期内容。`);
  return html;
}
