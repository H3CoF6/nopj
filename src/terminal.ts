import jpeg from "jpeg-js";
import jsQR from "jsqr";
import { PNG } from "pngjs";
import QRCode from "qrcode";
import stringWidth from "string-width";
import type { Course } from "./courses.ts";
import { LoginError, type EamsProfile, type LoginStatus } from "./login.ts";
import type { TeacherProgress } from "./teachers.ts";

const output = process.stderr;
const colors = Boolean(output.isTTY && !process.env.NO_COLOR);
const paint = (code: number, value: string) => colors ? `\x1b[${code}m${value}\x1b[0m` : value;
const text: Record<LoginStatus, string> = {
  initializing: "正在打开 EAMS 和统一身份认证",
  restoring: "正在验证本地登录会话",
  "loading-qr": "正在加载微信二维码",
  waiting: "请用微信扫一扫",
  scanned: "已扫码 · 请在手机上确认",
  canceled: "已取消 · 可以重新扫码",
  returning: "微信已确认 · 正在返回 EAMS",
};
const spinner = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export class Terminal {
  private status = text.initializing;
  private qrLines = 0;
  private frame = 0;
  private timer?: NodeJS.Timeout;
  private teacherStage?: { done: number; total: number };

  constructor() {
    output.write(`\n  ${paint(36, "╭─────────────────╮")}\n`);
    output.write(`  ${paint(36, "│")}   ${paint(1, "UESTC EAMS")}    ${paint(36, "│")}\n`);
    output.write(`  ${paint(36, "╰─────────────────╯")}\n\n`);
  }

  update(status: LoginStatus): void {
    if (status === "returning") this.clearQr();
    this.progress(text[status]);
  }

  progress(message: string): void {
    this.status = message;
    if (output.isTTY) {
      if (!this.timer) {
        output.write("\x1b[?25l");
        this.timer = setInterval(() => this.drawStatus(), 90);
      }
      this.drawStatus();
    } else {
      output.write(`  · ${message}\n`);
    }
  }

  showQr(image: Buffer): void {
    let pixels: { data: Buffer; width: number; height: number };
    try {
      pixels = image[0] === 0xff && image[1] === 0xd8
        ? jpeg.decode(image, { maxResolutionInMP: 4, maxMemoryUsageInMB: 32 })
        : PNG.sync.read(image);
    } catch (error) {
      throw new LoginError("无法读取微信二维码图像，请重新运行。", { cause: error });
    }
    const decoded = jsQR.default(new Uint8ClampedArray(pixels.data), pixels.width, pixels.height);
    if (!decoded?.data) {
      throw new LoginError("无法识别微信二维码图像，请重新运行。");
    }
    const { modules } = QRCode.create(decoded.data, { errorCorrectionLevel: "M" });
    const width = modules.size + 8;
    const lines = [
      paint(36, `  ╭${"─".repeat(width)}╮`),
    ];
    const isDark = (row: number, col: number) =>
      row >= 0 && row < modules.size && col >= 0 && col < modules.size && modules.get(row, col) === 1;

    for (let row = -4; row < modules.size + 4; row += 2) {
      let line = "";
      let style = "";
      for (let col = -4; col < modules.size + 4; col++) {
        const top = isDark(row, col);
        const bottom = isDark(row + 1, col);
        const nextStyle = `${top ? 30 : 97};${bottom ? 40 : 107}`;
        if (nextStyle !== style) {
          line += `\x1b[${nextStyle}m`;
          style = nextStyle;
        }
        line += "▀";
      }
      lines.push(`  ${paint(36, "│")}${line}\x1b[0m${paint(36, "│")}`);
    }
    lines.push(paint(36, `  ╰${"─".repeat(width)}╯`), "");
    if ((output.columns ?? 0) < width + 5 || (output.rows ?? 0) < lines.length + 2) {
      throw new LoginError(`终端空间不足，请放大到至少 ${width + 5} 列、${lines.length + 2} 行后重试。`);
    }
    output.write(`\r\x1b[2K${lines.join("\n")}\n`);
    this.qrLines = lines.length;
  }

  finish(message: string, success: boolean, profile?: EamsProfile): void {
    this.stopProgress();
    output.write(`  ${paint(success ? 32 : 31, success ? "✓" : "×")} ${message}\n`);
    if (profile) {
      output.write(`  ${paint(36, "├─")} ${paint(90, "姓名")}  ${paint(1, profile.name)}\n`);
      output.write(`  ${paint(36, "╰─")} ${paint(90, "学号")}  ${profile.maskedStudentId}\n`);
    }
    output.write("\n");
  }

  showCourses(courses: Course[]): void {
    this.stopProgress();
    output.write(`  ${paint(1, "本学期评教课程")}  ${paint(90, `${courses.length} 条记录`)}\n`);
    if (!courses.length) {
      output.write("  暂无评教课程。\n\n");
      return;
    }

    const headings = ["课程序号", "课程名称", "开课院系", "任课教师"];
    const data = courses.map(({ code, name, department, teacher }) => [code, name, department || "—", teacher || "—"]);
    this.showTable(headings, data, [1, 2, 0, 3]);
  }

  showTextbooks(headings: string[], rows: string[][]): void {
    this.stopProgress();
    output.write(`  ${paint(1, "教材评价")}  ${paint(90, `${rows.length} 条记录`)}\n`);
    if (!rows.length) {
      output.write("  暂无教材评价。\n\n");
      return;
    }
    this.showTable(headings, rows, [0, 2, 1, 4, 3, 5]);
  }

  showTextbookAnswers(books: { title: string; answers: { question: string; option: string; score: number }[] }[]): void {
    this.stopProgress();
    output.write(`  ${paint(1, "教材问卷预览")}\n`);
    for (const { title, answers } of books) {
      output.write(`  ${paint(36, title)}\n`);
      for (const [index, { question, option, score }] of answers.entries()) {
        const visible = `${question} · ${option} · ${score} 分`.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ");
        output.write(`    ${index + 1}. ${visible}\n`);
      }
    }
    output.write("\n");
  }

  teacherProgress: TeacherProgress = (item, phase) => {
    if (phase === "checking") {
      this.stopProgress();
      if (item.index === 0) {
        const count = `${item.total} 份课程问卷`;
        const rule = "─".repeat(stringWidth(` 教师评教  ${count} `));
        output.write(`  ${paint(36, `╭${rule}╮`)}\n`);
        output.write(`  ${paint(36, "│")} ${paint(1, "教师评教")}  ${paint(90, count)} ${paint(36, "│")}\n`);
        output.write(`  ${paint(36, `╰${rule}╯`)}\n\n`);
      }
      const number = String(item.index + 1).padStart(String(item.total).length, "0");
      const stars = "★".repeat(Number(item.stars));
      const meta = item.prefilled ? "有预填" : "待填写";
      const heading = `${item.teacher} · ${item.course}`;
      const width = Math.max(8, (output.columns ?? 80) - 10);
      for (const line of wrapCell(heading, width)) {
        output.write(`  ${paint(36, "│")} ${paint(1, line)}\n`);
      }
      output.write(`  ${paint(36, "│")} ${paint(96, number)}  ${item.courseCode}  ${paint(33, stars)}  ${paint(90, meta)}\n`);
      this.teacherStage = { done: item.index, total: item.total };
    }
    if (phase === "done" || phase === "retained" || phase === "confirmed") {
      this.stopProgress();
      const done = item.index + 1;
      const result = phase === "confirmed" ? "已发送确认" : phase === "done" ? "已保存" : "已核对";
      output.write(`  ${paint(32, "╰─ ✓")} ${result}  ${this.teacherBar(done, item.total, this.teacherBarWidth())}\n\n`);
      return;
    }
    const labels = { checking: "检查评语", saving: "提交问卷", verifying: "核对结果" };
    this.progress(phase === "saving" && item.index + 1 === item.total ? "发送最终确认" : labels[phase]);
  };

  private teacherBar(done: number, total: number, cells: number): string {
    const filled = Math.floor(done * cells / total);
    return `${paint(32, "━".repeat(filled))}${paint(90, "─".repeat(cells - filled))}  ${done}/${total}`;
  }

  private teacherBarWidth(): number {
    return Math.max(4, Math.min(22, (output.columns ?? 80) - 28));
  }

  private showTable(headings: string[], data: string[][], columnPriority: number[]): void {
    const limits = headings.map((heading, col) => Math.max(stringWidth(heading), ...data.map(row => stringWidth(row[col]))));
    const borderWidth = headings.length * 3 + 4;
    const budget = Math.max(headings.length * 4, Math.min(104, output.columns ?? 80) - borderWidth);
    const widths = headings.map(heading => Math.min(stringWidth(heading), Math.floor(budget / headings.length)));
    let remaining = budget - widths.reduce((sum, width) => sum + width, 0);
    while (remaining > 0 && widths.some((width, col) => width < limits[col])) {
      for (const col of columnPriority) {
        if (remaining > 0 && widths[col] < limits[col]) {
          widths[col]++;
          remaining--;
        }
      }
    }

    const border = (left: string, middle: string, right: string) =>
      output.write(`  ${paint(36, left + widths.map(width => "─".repeat(width + 2)).join(middle) + right)}\n`);
    const rule = paint(36, "│");
    const renderRow = (row: string[], header = false) => {
      const cells = row.map((value, col) => wrapCell(value, widths[col]));
      const height = Math.max(...cells.map(lines => lines.length));
      for (let line = 0; line < height; line++) {
        const parts = cells.map((lines, col) => {
          const content = lines[line] ?? "";
          const visible = header ? paint(96, content) : col === 0 ? paint(36, content) : content;
          return ` ${visible}${" ".repeat(widths[col] - stringWidth(content))} `;
        });
        output.write(`  ${rule}${parts.join(rule)}${rule}\n`);
      }
    };

    border("╭", "┬", "╮");
    renderRow(headings, true);
    border("├", "┼", "┤");
    for (const row of data) renderRow(row);
    border("╰", "┴", "╯");
    output.write("\n");
  }

  private stopProgress(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.teacherStage = undefined;
    this.clearQr();
    if (output.isTTY) output.write("\r\x1b[2K\x1b[0m\x1b[?25h");
  }

  private clearQr(): void {
    if (!this.qrLines) return;
    output.write(`\x1b[${this.qrLines}A\r\x1b[J`);
    this.qrLines = 0;
  }

  private drawStatus(): void {
    const message = this.status;
    this.frame = (this.frame + 1) % spinner.length;
    if (this.teacherStage) {
      const { done, total } = this.teacherStage;
      output.write(`\r\x1b[2K  ${paint(36, "╰─")} ${paint(96, spinner[this.frame])} ${message}  ${this.teacherBar(done, total, this.teacherBarWidth())}`);
      return;
    }
    const available = Math.floor(((output.columns ?? 80) - 6) / 2);
    const visible = message.length <= available ? message : `${message.slice(0, Math.max(0, available - 1))}…`;
    output.write(`\r\x1b[2K  ${paint(36, spinner[this.frame])} ${visible}`);
  }
}

const graphemes = new Intl.Segmenter("zh", { granularity: "grapheme" });

function wrapCell(value: string, width: number): string[] {
  const lines = [];
  let line = "";
  let used = 0;
  for (const { segment } of graphemes.segment(value)) {
    const size = stringWidth(segment);
    if (used + size > width && line) {
      lines.push(line.trimEnd());
      line = "";
      used = 0;
    }
    if (!line && segment === " ") continue;
    line += segment;
    used += size;
  }
  lines.push(line.trimEnd());
  return lines;
}
