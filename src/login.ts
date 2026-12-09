import { randomInt } from "node:crypto";
import { chromium, type Browser, type Frame, type Page, type Request, type Response } from "playwright";

const eams = new URL("https://eams.uestc.edu.cn/eams/");
const sso = "https://idas.uestc.edu.cn";
const qrPage = "https://open.weixin.qq.com";
const pollOrigin = "https://lp.open.weixin.qq.com";
const networkSteps = new Map([
  [eams.origin + "/eams", "eams.entry"],
  [eams.href, "eams.entry"],
  [new URL("home.action", eams).href, "eams.home"],
  [sso + "/authserver/login", "sso.login"],
  [sso + "/authserver/combinedLogin.do", "sso.wechat"],
  [sso + "/authserver/callback", "sso.callback"],
  [qrPage + "/connect/qrconnect", "wechat.page"],
  [pollOrigin + "/connect/l/qrconnect", "wechat.poll"],
]);

const viewportOptions = [
  { width: 1366, height: 768 },
  { width: 1440, height: 900 },
  { width: 1536, height: 864 },
  { width: 1600, height: 900 },
] as const;

export type LoginStatus = "initializing" | "loading-qr" | "waiting" | "scanned" | "canceled" | "returning";

export class LoginError extends Error {}

export async function launchBrowser(): Promise<Browser> {
  const options = {
    timeout: 20_000,
    args: ["--disable-blink-features=AutomationControlled"],
  };
  try {
    return await chromium.launch(options);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("Executable doesn't exist")) {
      throw new LoginError("无法启动 Chromium，请检查浏览器安装。");
    }
  }

  for (const channel of ["msedge", "chrome"]) {
    try {
      return await chromium.launch({ ...options, channel });
    } catch {
      // Try the next installed Chromium channel.
    }
  }
  throw new LoginError("找不到可用的浏览器。请运行 npx playwright install chromium。");
}

export async function createLoginPage(browser: Browser): Promise<Page> {
  // Keep the installed browser's platform and version in the UA. The EAMS
  // entry challenge rejects the headless/automation browser markers.
  const probe = await browser.newPage();
  let userAgent: string;
  try {
    userAgent = (await probe.evaluate(() => navigator.userAgent)).replace("HeadlessChrome/", "Chrome/");
  } finally {
    await probe.context().close();
  }
  const viewport = viewportOptions[randomInt(viewportOptions.length)];
  const context = await browser.newContext({
    userAgent,
    viewport,
    screen: viewport,
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
    colorScheme: randomInt(2) === 0 ? "light" : "dark",
    deviceScaleFactor: 1,
  });
  return context.newPage();
}

export async function loginWithWeChat(
  page: Page,
  report: (status: LoginStatus) => void,
  showQr: (image: Buffer) => void,
  log: (message: string) => void = () => {},
): Promise<{ cookieHeader: string }> {
  const navigationTimeout = 40_000;
  const confirmationTimeout = 5 * 60_000;
  const entryFailure = Promise.withResolvers<never>();
  const flowFailure = Promise.withResolvers<never>();
  // A poll response may arrive while the QR image is still being rendered.
  void flowFailure.promise.catch(() => {});
  let returnTimer: NodeJS.Timeout | undefined;
  let qrFrame: Frame | null = null;
  const state: { status: LoginStatus } = { status: "initializing" };
  const update = (next: LoginStatus) => {
    if (state.status !== next) {
      state.status = next;
      if (next === "returning") {
        returnTimer = setTimeout(() => {
          flowFailure.reject(new LoginError("微信已确认，但 SSO 未能返回 EAMS 首页。"));
        }, navigationTimeout);
      }
      log(`state ${next}`);
      report(next);
    }
  };

  const watchPoll = async (response: Response) => {
    const url = new URL(response.url());
    const step = networkStep(url);
    if (step) log(`http ${step} ${response.status()}`);
    if (
      state.status === "initializing" && step === "eams.entry" &&
      response.request().isNavigationRequest() && response.status() >= 400
    ) {
      entryFailure.reject(new LoginError(`EAMS 登录入口返回 HTTP ${response.status()}，未能进入统一身份认证。`));
    }
    if (
      url.origin !== pollOrigin || url.pathname !== "/connect/l/qrconnect" ||
      !response.ok() || response.frame() !== qrFrame
    ) {
      return;
    }
    let body: string;
    try {
      body = await response.text();
    } catch {
      return;
    }
    if (state.status === "returning") return;
    const code = /\bwx_errcode\s*=\s*(40[2-8])\b/.exec(body)?.[1];
    if (code) log(`wechat.status ${code}`);
    switch (code) {
      case "404":
        update("scanned");
        break;
      case "403":
        update("canceled");
        break;
      case "402":
        flowFailure.reject(new LoginError("微信二维码已过期，请重新运行获取新二维码。"));
        break;
      case "405":
        update("returning");
        break;
    }
  };

  const watchCallback = (request: Request) => {
    const url = new URL(request.url());
    if (url.origin === sso && url.pathname === "/authserver/callback" && url.searchParams.has("code")) {
      update("returning");
    }
  };

  const watchFailure = (request: Request) => {
    const step = networkStep(new URL(request.url()));
    if (step) {
      const reason = /\b(?:ERR_[A-Z0-9_]+|NS_ERROR_[A-Z0-9_]+)\b/.exec(request.failure()?.errorText ?? "")?.[0];
      log(`network-error ${step} ${reason ?? "unknown"}`);
    }
  };

  log(`state ${state.status}`);
  report(state.status);
  page.on("response", watchPoll);
  page.on("request", watchCallback);
  page.on("requestfailed", watchFailure);
  try {
    try {
      const openEntry = async () => {
        await page.goto(eams.origin + "/eams", { waitUntil: "commit", timeout: navigationTimeout });
        await page.waitForURL(
          url => (url.origin === sso && url.pathname === "/authserver/login") || isWeChatQrPage(url),
          { waitUntil: "commit", timeout: navigationTimeout },
        );
      };
      await Promise.race([openEntry(), entryFailure.promise]);
    } catch (error) {
      if (error instanceof LoginError) throw error;
      logBrowserError("open-entry", error, log);
      throw new LoginError("无法从 EAMS 打开统一身份认证，请检查网络和学校站点。");
    }

    update("loading-qr");
    let image: Buffer;
    try {
      const selector = 'img.js_qrcode_img:visible[src^="/connect/qrcode/"]';
      const qr = isWeChatQrPage(new URL(page.url()))
        ? page.locator(selector).first()
        : page.frameLocator("iframe#iframe:visible").first().locator(selector).first();
      await qr.waitFor({ state: "visible", timeout: navigationTimeout });
      qrFrame = await (await qr.elementHandle())!.ownerFrame();
      const base64 = await qr.evaluate(async element => {
        const img = element as HTMLImageElement;
        let timer = 0;
        try {
          const timeout = new Promise<never>((_, reject) => {
            timer = window.setTimeout(() => reject(new Error("QR image timed out")), 15_000);
          });
          await Promise.race([img.decode(), timeout]);
          // Use the full image even if the iframe clips its rendered bounds.
          const canvas = document.createElement("canvas");
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          const context = canvas.getContext("2d");
          if (!context) throw new Error("Canvas is unavailable");
          context.drawImage(img, 0, 0);
          return canvas.toDataURL("image/png").split(",", 2)[1];
        } finally {
          window.clearTimeout(timer);
        }
      }, undefined, { timeout: navigationTimeout });
      image = Buffer.from(base64, "base64");
    } catch (error) {
      logBrowserError("read-qr", error, log);
      throw new LoginError("微信二维码加载失败，请检查微信登录页面是否可访问。");
    }
    showQr(image);
    if (state.status === "loading-qr") update("waiting");

    try {
      await Promise.race([
        flowFailure.promise,
        page.waitForURL(
          url => url.origin === eams.origin && url.pathname === "/eams/home.action",
          { waitUntil: "commit", timeout: confirmationTimeout },
        ),
      ]);
    } catch (error) {
      if (error instanceof LoginError) throw error;
      logBrowserError("wait-for-confirmation", error, log);
      throw new LoginError(state.status === "returning"
        ? "微信已确认，但 SSO 未能返回 EAMS 首页。"
        : "等待微信扫码确认超时，请重新运行。");
    }

    update("returning");
    clearTimeout(returnTimer);
    try {
      // The unauthenticated/challenge pages can also return HTTP 200.
      await page.locator('a[href^="/eams/logout.action"]').first().waitFor({
        state: "attached",
        timeout: navigationTimeout,
      });
    } catch (error) {
      logBrowserError("verify-home", error, log);
      throw new LoginError("已返回 EAMS，但未找到已登录首页。");
    }

    const cookies = await page.context().cookies(new URL("home.action", eams).href);
    if (!cookies.some(cookie => cookie.name === "JSESSIONID" && cookie.value)) {
      throw new LoginError("EAMS 没有返回会话 Cookie。");
    }
    return { cookieHeader: cookies.map(({ name, value }) => `${name}=${value}`).join("; ") };
  } finally {
    clearTimeout(returnTimer);
    page.off("request", watchCallback);
    page.off("response", watchPoll);
    page.off("requestfailed", watchFailure);
  }
}

function isWeChatQrPage(url: URL): boolean {
  return url.origin === qrPage && url.pathname === "/connect/qrconnect";
}

function networkStep(url: URL): string | undefined {
  if (url.origin === qrPage && url.pathname.startsWith("/connect/qrcode/")) {
    return "wechat.image";
  }
  return networkSteps.get(url.origin + url.pathname);
}

function logBrowserError(step: string, error: unknown, log: (message: string) => void): void {
  const reason = error instanceof Error
    ? /\bERR_[A-Z0-9_]+\b/.exec(error.message)?.[0] ?? (error.name === "TimeoutError" ? "timeout" : "unknown")
    : "unknown";
  log(`failure ${step} ${reason}`);
}
