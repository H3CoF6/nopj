import jpeg from "jpeg-js";
import jsQR from "jsqr";
import { PNG } from "pngjs";
import QRCode from "qrcode";
import { LoginError, type EamsProfile, type LoginStatus } from "./login.ts";

const output = process.stderr;
const colors = Boolean(output.isTTY && !process.env.NO_COLOR);
const paint = (code: number, value: string) => colors ? `\x1b[${code}m${value}\x1b[0m` : value;
const text: Record<LoginStatus, string> = {
  initializing: "正在打开 EAMS 和统一身份认证",
  "loading-qr": "正在加载微信二维码",
  waiting: "请用微信扫一扫",
  scanned: "已扫码 · 请在手机上确认",
  canceled: "已取消 · 可以重新扫码",
  returning: "微信已确认 · 正在返回 EAMS",
};
const spinner = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export class Terminal {
  private status: LoginStatus = "initializing";
  private qrLines = 0;
  private frame = 0;
  private timer?: NodeJS.Timeout;

  constructor() {
    output.write(`\n  ${paint(36, "╭─────────────────╮")}\n`);
    output.write(`  ${paint(36, "│")}   ${paint(1, "UESTC EAMS")}    ${paint(36, "│")}\n`);
    output.write(`  ${paint(36, "│")}  微信扫码登录   ${paint(36, "│")}\n`);
    output.write(`  ${paint(36, "╰─────────────────╯")}\n\n`);
    if (output.isTTY) {
      output.write("\x1b[?25l");
      this.timer = setInterval(() => this.drawStatus(), 90);
    }
  }

  update(status: LoginStatus): void {
    this.status = status;
    if (status === "returning") this.clearQr();
    if (output.isTTY) {
      this.drawStatus();
    } else {
      output.write(`  · ${text[status]}\n`);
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
    clearInterval(this.timer);
    this.clearQr();
    if (output.isTTY) output.write("\r\x1b[2K\x1b[0m\x1b[?25h");
    output.write(`  ${paint(success ? 32 : 31, success ? "✓" : "×")} ${message}\n`);
    if (profile) {
      output.write(`  ${paint(36, "├─")} ${paint(90, "姓名")}  ${paint(1, profile.name)}\n`);
      output.write(`  ${paint(36, "╰─")} ${paint(90, "学号")}  ${profile.maskedStudentId}\n`);
    }
    output.write("\n");
  }

  private clearQr(): void {
    if (!this.qrLines) return;
    output.write(`\x1b[${this.qrLines}A\r\x1b[J`);
    this.qrLines = 0;
  }

  private drawStatus(): void {
    const message = text[this.status];
    this.frame = (this.frame + 1) % spinner.length;
    const available = Math.floor(((output.columns ?? 80) - 6) / 2);
    const visible = message.length <= available ? message : `${message.slice(0, Math.max(0, available - 1))}…`;
    output.write(`\r\x1b[2K  ${paint(36, spinner[this.frame])} ${visible}`);
  }
}
