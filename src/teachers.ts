import { randomInt } from "node:crypto";
import { appendFileSync } from "node:fs";
import { load } from "cheerio";
import { CourseError, readPage, teacherQuestionnaire, type TextbookList } from "./courses.ts";
import type { HttpsSession } from "./https-session.ts";
import { eams, setChallengeCookie } from "./login.ts";

const selector = 'form[name="qtnaireEvaForm"]';
const questionnaireCounter = /需评价课程共\s*(\d+)\s*门[，,]\s*当前第\s*(\d+)\s*门/;
const checkComment = new URL("evaluate!checkedTextEvaluate.action", eams);
const aiFields = ["aiContent", "aiAuxiliary", "aiAgent"] as const;
const challengeAttempts = 10;

export interface TeacherEvaluation {
  teacher: string;
  course: string;
  courseCode: string;
  stars: string;
  index: number;
  total: number;
  prefilled: boolean;
}

interface Questionnaire extends TeacherEvaluation {
  id: string;
  starField: string;
  indicators: string[];
  checked: string[];
  ai: (string | undefined)[];
  comment: string;
  nextIndex: string;
}

export type TeacherProgress = (item: TeacherEvaluation, phase: "checking" | "saving" | "verifying" | "done" | "retained" | "confirmed") => void;

export async function completeTeacherEvaluations(
  session: HttpsSession,
  signal: AbortSignal,
  textbooks: TextbookList,
  loading: (message: string) => void,
  progress: TeacherProgress,
): Promise<{ total: number; confirmationStatus: number }> {
  if (textbooks.books.some(book => book.evaluationId) || !textbooks.teacherEntry) {
    throw new CourseError("教材评教全部完成后才能进入教师评教。");
  }
  const entry = textbooks.teacherEntry;
  const { semester } = textbooks;
  const open = async (index: number, referer: URL) => {
    const form = new URLSearchParams(entry);
    form.set("index", String(index));
    const page = await readPage(session, signal, teacherQuestionnaire, referer, "教师问卷", selector, form, challengeAttempts);
    return readQuestionnaire(page, semester, index);
  };

  loading("正在进入教师评教");
  let item = await open(0, textbooks.url);
  const { total } = item;
  const ids = new Set<string>();
  const usedComments = new Set<string>();
  const choices = new Set(commentChoices());
  const availableComments = [...choices];
  if (availableComments.length < total) throw new CourseError("可用的不重复评语数量不足。");

  // EAMS 会在保存问卷后对同一门课程的教师问卷重新排序，按固定位置回读会读到别人的问卷，
  // 因此按 evaResult.id 从原位置附近开始环状扫描定位。
  const locate = async (id: string, start: number): Promise<Questionnaire | undefined> => {
    for (let step = 0; step < total; step++) {
      const position = (start + step) % total;
      const candidate = await open(position, teacherQuestionnaire);
      if (candidate.total !== total) throw new CourseError("教师评教清单发生变化。");
      if (candidate.id === id) return candidate;
    }
    return undefined;
  };

  const checkDuplicate = async (candidate: string) => {
    const check = new URLSearchParams({ semesterId: semester, evaText: candidate, evaResultId: item.id });
    try {
      const page = await readPage(session, signal, checkComment, teacherQuestionnaire, "教师评语查重",
        "body:not(:has(script))", check, challengeAttempts);
      const result = page("body").text().trim();
      if (result === "success" || result === "failure") return result === "success";
      throw new CourseError("服务器返回了无法识别的评语查重结果。");
    } catch (error) {
      signal.throwIfAborted();
      throw new CourseError(`${item.teacher} · 评语查重失败。`, { cause: error });
    }
  };

  for (let index = 0; ; index++) {
    signal.throwIfAborted();
    if (item.total !== total || ids.has(item.id)) throw new CourseError("教师评教清单发生变化。");
    ids.add(item.id);
    const last = index + 1 === total;
    progress(item, "checking");
    const savedAi = item.ai;
    const retain = choices.has(item.comment) && !usedComments.has(item.comment) && item.checked.length === 3 &&
      savedAi.every((answer): answer is string => answer !== undefined);
    let indicators: string[];
    let ai: string[];
    let comment: string | undefined;
    if (retain) {
      if (!last) {
        usedComments.add(item.comment);
        progress(item, "retained");
        item = await open(index + 1, teacherQuestionnaire);
        continue;
      }
      if (!await checkDuplicate(item.comment)) throw new CourseError(`${item.teacher} · 已保存的评语未通过查重。`);
      indicators = item.checked;
      ai = savedAi;
      comment = item.comment;
    } else {
      const chosen = new Set(item.indicators);
      while (chosen.size > 3) chosen.delete([...chosen][randomInt(chosen.size)]);
      indicators = [...chosen];
      ai = aiFields.map(() => String(randomInt(2) === 1));
      while (availableComments.length >= total - index) {
        const [candidate] = availableComments.splice(randomInt(availableComments.length), 1);
        if (candidate === item.comment || usedComments.has(candidate)) continue;
        if (await checkDuplicate(candidate)) {
          comment = candidate;
          break;
        }
      }
    }
    if (!comment) throw new CourseError(`${item.teacher} · 找不到通过查重的评语。`);

    const form = new URLSearchParams();
    aiFields.forEach((field, index) => form.set(field, ai[index]));
    for (const indicator of indicators) form.append("evaIndex", indicator);
    form.set("evaText", comment);
    form.set("semester.id", semester);
    form.set("evaResult.id", item.id);
    form.set(item.starField, item.stars);
    form.set("index", item.nextIndex);
    form.set("evaIndexIds", indicators.join(","));

    progress(item, "saving");
    let next: Questionnaire | undefined;
    let response: Awaited<ReturnType<typeof session.read>> | undefined;
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(70_000)]);
      const send = () => session.read(teacherQuestionnaire, deadline, teacherQuestionnaire, { ajax: true, form });
      response = await send();
      for (let attempt = 1; attempt <= challengeAttempts && response.status === 202 && response.body.includes("$_ts.nsd"); attempt++) {
        try {
          await setChallengeCookie(session, response, deadline);
        } catch (error) {
          deadline.throwIfAborted();
          if (attempt === challengeAttempts) throw error;
        }
        response = await send();
      }
      if (last) {
        if (response.status !== 200 && response.status !== 302 && response.status !== 303) {
          throw new CourseError(`教师评教确认返回 HTTP ${response.status}。`);
        }
        progress(item, "confirmed");
        return { total, confirmationStatus: response.status };
      }
      progress(item, "verifying");
      const saved = await locate(item.id, item.index);
      if (!saved) throw new Error(`Saved questionnaire ${item.id} was not found after submission (HTTP ${response.status})`);
      if (saved.comment !== comment || saved.stars !== item.stars ||
          saved.checked.join(",") !== indicators.join(",") || ai.some((answer, index) => answer !== saved.ai[index])) {
        throw new Error(`Teacher answers did not match after submission (HTTP ${response.status}): ` +
          `id ${saved.id === item.id ? "ok" : `${saved.id}≠${item.id}`}; ` +
          `stars ${saved.stars === item.stars ? "ok" : `${saved.stars}≠${item.stars}`}; ` +
          `checked ${saved.checked.join(",") === indicators.join(",") ? "ok" : `${saved.checked.join(",")}≠${indicators.join(",")}`}; ` +
          `comment ${saved.comment === comment ? "ok" : `saved=${JSON.stringify(saved.comment.slice(0, 60))}`}; ` +
          `ai ${saved.ai.join(",") === ai.join(",") ? "ok" : `${saved.ai.join(",")}≠${ai.join(",")}`}`);
      }
      if (response.status === 200) {
        try {
          next = readQuestionnaire(load(response.body.toString("utf8")), semester, index + 1);
        } catch (error) {
          if (!(error instanceof CourseError)) throw error;
        }
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      try {
        appendFileSync(new URL("./.eams-debug.log", import.meta.url), `${JSON.stringify({
          time: new Date().toISOString(), index, total, teacher: item.teacher, course: item.course,
          id: item.id, status: response?.status, detail, comment, indicators, ai, stars: item.stars,
          body: response?.body.toString("utf8").slice(0, 30000),
        })}\n`);
      } catch {
        // Diagnostics are best effort.
      }
      if (last && error instanceof CourseError) throw error;
      throw new CourseError(`无法确认「${item.teacher} · ${item.course}」的提交结果（${detail}），请先核对该问卷。`, { cause: error });
    }
    usedComments.add(comment);
    progress(item, "done");
    item = next ?? await open(index + 1, teacherQuestionnaire);
  }
}

function readQuestionnaire(page: ReturnType<typeof load>, semester: string, index: number): Questionnaire {
  const invalid = () => new CourseError(`第 ${index + 1} 份教师问卷的字段或导航格式无法识别。`);
  const form = page(selector);
  const counter = questionnaireCounter.exec(form.text());
  const total = Number(counter?.[1]);
  const hidden = (name: string) => form.find(`input[type="hidden"][name="${name}"]`).val();
  const id = hidden("evaResult.id");
  const table = form.find("table.infoTitle2").first();
  const cells = table.find("tr").eq(1).children("td");
  const [courseCode, , course, teacher] = cells.map((_, cell) => page(cell).text().replace(/[\p{Cc}\s]+/gu, " ").trim()).get();
  const star = form.find('input[type="hidden"][id^="starNum_"]');
  const starId = /^starNum_(\d+)$/.exec(star.attr("id") ?? "")?.[1];
  const stars = star.val();
  const next = form.find('input[type="button"][onclick]').toArray()
    .map(button => /^validate_\(\s*['"](-?\d+)['"]\s*,\s*1\s*\)\s*;?$/.exec(page(button).attr("onclick") ?? "")?.[1])
    .filter(value => value !== undefined);
  const options = form.find('input[type="checkbox"][name="evaIndex"]');
  const indicators = options.map((_, option) => page(option).attr("value") ?? "").get();
  const checked = options.filter("[checked]").map((_, option) => page(option).attr("value") ?? "").get();
  const ai = aiFields.map(name => {
    const options = form.find(`input[type="radio"][name="${name}"]`);
    if (options.length !== 2 || options.filter('[value="true"]').length !== 1 ||
        options.filter('[value="false"]').length !== 1 || options.filter("[checked]").length > 1) throw invalid();
    return options.filter("[checked]").attr("value");
  });
  const textarea = form.find('textarea[name="evaText"]');
  if (form.length !== 1 || form.attr("method")?.toLowerCase() !== "post" || hidden("semester.id") !== semester ||
      !total || Number(counter?.[2]) !== index + 1 || index >= total || typeof id !== "string" || !/^\d+$/.test(id) ||
      !courseCode || !course || !teacher || star.length !== 1 || !starId || typeof stars !== "string" || !/^[1-5]$/.test(stars) ||
      textarea.length !== 1 || indicators.length < 3 || indicators.some(value => !/^\d+$/.test(value)) ||
      new Set(indicators).size !== indicators.length || next.length !== 1 || next[0] !== String(index + 1)) throw invalid();
  const comment = textarea.text();
  return { id, starField: `starNum${starId}`, teacher, course, courseCode, stars, index, total,
    indicators, checked, ai, comment, prefilled: Boolean(comment.trim()), nextIndex: next[0] };
}

function commentChoices(): string[] {
  const topics = ["复习提纲", "课堂例题", "课后练习", "每章的知识小结", "参考阅读资料"];
  const uses = ["方便期末复习时查找", "便于梳理各章的重点", "便于按自己的节奏回顾", "方便课后核对自己对概念的理解"];
  const details = ["如果能标出对应章节，会更容易定位。", "也期待看到一两道附带解题思路的例题。", "可以优先补充容易混淆的知识点。", "如有时间，希望附上几条拓展资料的索引。"];
  return topics.flatMap(topic => uses.flatMap(use => details.map(detail => `希望课程主页能集中整理${topic}，${use}。${detail}`)));
}
