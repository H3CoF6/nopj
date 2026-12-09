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

const index = new URL("evaluate.action", eams);
const searchPath = new URL("evaluate!search.action", eams).pathname;
const courseTable = "#evaluateForm table.gridtable";
const headings = ["课程序号", "课程名称", "开课院系", "任课教师"];
const challengeAttempts = 6;
const cellText = (value: string) => value.replace(/[\u0000-\u001f\u007f-\u009f\s]+/gu, " ").trim();

export async function loadCourses(
  session: HttpsSession,
  signal: AbortSignal,
  progress: (message: string) => void,
  log: (message: string) => void,
): Promise<Course[]> {
  progress("正在打开学生评教");
  const page = await readPage(index, home, "评教入口", "#evaluateIndexForm");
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
  const list = await readPage(search, index, "课程查询", courseTable, new URLSearchParams({ "semester.id": semester }));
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
  return courses;

  async function readPage(url: URL, referer: URL, stage: string, selector: string, form?: URLSearchParams) {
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
}
