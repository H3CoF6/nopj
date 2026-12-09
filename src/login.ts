import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { load } from "cheerio";
import { HttpsSession, type HttpsResponse } from "./https-session.ts";

const eams = new URL("https://eams.uestc.edu.cn/eams/");
const sso = "https://idas.uestc.edu.cn";
const qrOrigin = "https://open.weixin.qq.com";
const pollOrigin = "https://lp.open.weixin.qq.com";
const origins = new Set([eams.origin, sso, qrOrigin, pollOrigin]);
const home = new URL("home.action", eams);
const navigationTimeout = 40_000;
const confirmationTimeout = 5 * 60_000;
const userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36";
const solveChallenge = createRequire(import.meta.url)("./vendor/rs-core.cjs") as (input: {
  url: string;
  code: string;
  nsd: number;
  cd: string;
  metaContent: string[];
  fingerprint: Record<string, string>;
}) => { name: string; value: string };

const networkSteps = new Map([
  [eams.origin + "/eams", "eams.entry"],
  [eams.href, "eams.entry"],
  [home.href, "eams.home"],
  [sso + "/authserver/login", "sso.login"],
  [sso + "/authserver/combinedLogin.do", "sso.wechat"],
  [sso + "/authserver/callback", "sso.callback"],
  [qrOrigin + "/connect/qrconnect", "wechat.page"],
  [pollOrigin + "/connect/l/qrconnect", "wechat.poll"],
]);

export type LoginStatus = "initializing" | "loading-qr" | "waiting" | "scanned" | "canceled" | "returning";

export interface EamsProfile {
  name: string;
  maskedStudentId: string;
}

export class LoginError extends Error {}

export async function loginWithWeChat(
  signal: AbortSignal,
  report: (status: LoginStatus) => void,
  showQr: (image: Buffer) => void,
  log: (message: string) => void = () => {},
): Promise<{ cookieHeader: string; profile?: EamsProfile }> {
  let status: LoginStatus | undefined;
  const session = new HttpsSession(origins, userAgent, ({ url, status: httpStatus }, redirect) => {
    const step = networkStep(url);
    if (!step && status !== "returning") return;
    const target = redirect ? ` -> ${networkStep(redirect) ?? otherRoute(redirect)}` : "";
    const ticket = redirect?.origin === eams.origin && redirect.searchParams.has("ticket") ? " ticket=present" : "";
    log(`http ${step ?? otherRoute(url)} ${httpStatus}${target}${ticket}`);
  });
  const update = (next: LoginStatus) => {
    if (status === next) return;
    status = next;
    log(`state ${next}`);
    report(next);
  };
  const deadline = (ms: number) => AbortSignal.any([signal, AbortSignal.timeout(ms)]);

  update("initializing");
  const entry = await runStep("open-entry", "无法从 EAMS 打开统一身份认证，请检查网络和学校站点。", log, async () => {
    const entrySignal = deadline(navigationTimeout);
    const page = await session.read(new URL("/eams", eams), entrySignal);
    if (page.status !== 202) return page;
    await setChallengeCookie(session, page, entrySignal);
    return session.read(page.url, entrySignal, page.url);
  });

  update("loading-qr");
  const { qr, image, uuid, callback } = await runStep("read-qr", "微信二维码加载失败，请检查微信登录页面是否可访问。", log, async () => {
    const qrSignal = deadline(navigationTimeout);
    expectSuccess(entry, "EAMS 登录入口");
    let qr = entry;
    if (entry.url.origin === sso && entry.url.pathname === "/authserver/login") {
      const $ = load(entry.body.toString("utf8"));
      const href = $("iframe#iframe").attr("src") ?? $("#combinedLogin_a_weiXin").attr("href");
      if (!href) throw new LoginError("统一身份认证页面没有微信登录入口。");
      const wechat = new URL(href, entry.url);
      if (wechat.origin !== sso || wechat.pathname !== "/authserver/combinedLogin.do") {
        throw new LoginError("统一身份认证返回了无效的微信登录入口。");
      }
      const service = entry.url.searchParams.get("service");
      if (service !== eams.href && service !== home.href) {
        throw new LoginError("统一身份认证页面缺少有效的 EAMS 回跳地址。");
      }
      wechat.searchParams.set("success", service);
      qr = await session.read(wechat, qrSignal, entry.url);
    }
    expectSuccess(qr, "微信登录页面");
    if (qr.url.origin !== qrOrigin || qr.url.pathname !== "/connect/qrconnect") {
      throw new LoginError("未进入微信扫码登录页面。");
    }

    const $ = load(qr.body.toString("utf8"));
    const src = $('img.js_qrcode_img[src^="/connect/qrcode/"]').first().attr("src");
    const uuid = src && /^\/connect\/qrcode\/([\w-]+)$/.exec(new URL(src, qr.url).pathname)?.[1];
    const redirect = qr.url.searchParams.get("redirect_uri");
    const state = qr.url.searchParams.get("state");
    if (!src || !uuid || !redirect || !state) throw new LoginError("微信登录页面缺少二维码或回跳参数。");

    const callback = new URL(redirect);
    if (callback.origin !== sso || callback.pathname !== "/authserver/callback" || callback.username || callback.password) {
      throw new LoginError("微信登录页面返回了无效的认证回跳地址。");
    }
    callback.searchParams.set("state", state);

    const image = await session.read(new URL(src, qr.url), qrSignal, qr.url);
    expectSuccess(image, "微信二维码图片");
    return { qr, image, uuid, callback };
  });
  showQr(image.body);
  update("waiting");

  const code = await runStep("wait-for-confirmation", "等待微信扫码确认失败或超时，请重新运行。", log, async () => {
    const pollSignal = deadline(confirmationTimeout);
    const poll = new URL("/connect/l/qrconnect", pollOrigin);
    poll.searchParams.set("uuid", uuid);
    while (true) {
      const response = await session.read(poll, pollSignal, qr.url);
      expectSuccess(response, "微信扫码状态查询");
      const text = response.body.toString("utf8");
      const status = /\bwx_errcode\s*=\s*(\d+)\b/.exec(text)?.[1];
      if (status) log(`wechat.status ${status}`);
      switch (status) {
        case "405": {
          const code = /\bwx_code\s*=\s*['"]([\w-]+)['"]/.exec(text)?.[1];
          if (!code) throw new LoginError("微信确认扫码后没有返回授权码。");
          return code;
        }
        case "404":
          update("scanned");
          poll.searchParams.set("last", status);
          break;
        case "403":
          update("canceled");
          poll.searchParams.set("last", status);
          break;
        case "408":
          poll.searchParams.delete("last");
          break;
        case "402":
          throw new LoginError("微信二维码已过期，请重新运行获取新二维码。");
        default:
          throw new LoginError("微信返回了无法识别的扫码状态。");
      }
      await delay(status === "404" ? 100 : 2_000, undefined, { signal: pollSignal });
    }
  });

  update("returning");
  callback.searchParams.set("code", code);
  return runStep("verify-home", "微信已确认，但 SSO 未能返回 EAMS 首页。", log, async () => {
    const returnSignal = deadline(navigationTimeout);
    const landing = await session.read(callback, returnSignal, qr.url);
    if (landing.url.origin === sso) {
      const $ = load(landing.body.toString("utf8"));
      $("script, style, template, noscript, [hidden]").remove();
      const pageText = $("body").text().replace(/\s+/gu, "");
      if (/(?:微信(?:账号|帐号|用户)?(?:尚未|还未|未|没有)绑定|(?:尚未|还未|未|没有)绑定(?:任何)?(?:学校(?:账号|帐号)|统一身份认证(?:账号|帐号)|微信(?:账号|帐号)?))/.test(pageText)) {
        log("failure verify-home wechat-not-bound");
        throw new LoginError("该微信未绑定学校账号。请先在统一身份认证中绑定，或使用已绑定的微信扫码。");
      }
      log("failure verify-home sso-rejected");
      expectSuccess(landing, "学校统一身份认证");
      throw new LoginError("学校统一身份认证未完成登录。若该微信尚未绑定学校账号，请先绑定后重试。");
    }
    expectSuccess(landing, "认证回跳");
    if (landing.url.origin !== eams.origin || ![eams.pathname, home.pathname].includes(landing.url.pathname)) {
      throw new LoginError("微信已确认，但 SSO 未能返回 EAMS 首页。");
    }

    let page = landing.url.pathname === home.pathname ? landing : await session.read(home, returnSignal, landing.url);
    let $ = readLoggedInHome(page);
    if (!$ && page.url.origin === eams.origin && page.body.includes("$_ts.nsd")) {
      await setChallengeCookie(session, page, returnSignal);
      page = await session.read(home, returnSignal, page.url);
      $ = readLoggedInHome(page);
    }
    if (!$) throw new LoginError("已返回 EAMS，但未找到已登录首页。");

    const cookies = session.cookies.getCookiesSync(home.href);
    if (!cookies.some(cookie => cookie.key === "JSESSIONID" && cookie.value)) {
      throw new LoginError("EAMS 没有返回会话 Cookie。");
    }
    const account = $('a[href="/eams/security/my.action"]').first().text().trim();
    const match = /^([\p{L}\p{M} .·・'’\-]+?)\s*[(（]\s*(\d+)\s*[)）]$/u.exec(account);
    const profile = match && {
      name: match[1],
      maskedStudentId: match[2].length > 4 ? `${match[2].slice(0, 2)}***${match[2].slice(-2)}` : "***",
    };
    return { cookieHeader: cookies.map(cookie => cookie.cookieString()).join("; "), profile: profile ?? undefined };
  });
}

function readLoggedInHome(response: HttpsResponse) {
  if (response.url.origin !== eams.origin || response.url.pathname !== home.pathname || response.status !== 200) return;
  const $ = load(response.body.toString("utf8"));
  if ($('a[href^="/eams/logout.action"]').length) return $;
}

function networkStep(url: URL): string | undefined {
  return url.origin === qrOrigin && url.pathname.startsWith("/connect/qrcode/")
    ? "wechat.image"
    : networkSteps.get(url.origin + url.pathname);
}

function otherRoute(url: URL): string {
  if (url.origin === sso) return "sso.other";
  if (url.origin === eams.origin) return "eams.other";
  if (url.origin === qrOrigin || url.origin === pollOrigin) return "wechat.other";
  return "external";
}

async function setChallengeCookie(session: HttpsSession, page: HttpsResponse, signal: AbortSignal): Promise<void> {
  const $ = load(page.body.toString("utf8"));
  const params = $("script:not([src])").toArray().map(element => $(element).text()).join("\n");
  const nsd = Number(/\$_ts\.nsd\s*=\s*(\d+)/.exec(params)?.[1]);
  const encodedCd = /\$_ts\.cd\s*=\s*("(?:\\.|[^"\\])*")/.exec(params)?.[1];
  const src = $("script[src][r=m]").first().attr("src") ?? $("script[src]").first().attr("src");
  if (!nsd || !encodedCd || !src) throw new LoginError("EAMS 返回的验证页面缺少参数。");
  const scriptUrl = new URL(src, page.url);
  if (scriptUrl.origin !== eams.origin) throw new LoginError("EAMS 返回了无效的验证脚本地址。");
  const script = await session.read(scriptUrl, signal);
  expectSuccess(script, "EAMS 验证脚本");
  if (script.url.origin !== eams.origin) throw new LoginError("EAMS 返回了无效的验证脚本地址。");
  const { name, value } = solveChallenge({
    url: page.url.href,
    code: script.body.toString("utf8"),
    nsd,
    cd: JSON.parse(encodedCd),
    metaContent: $("meta[r=m]").toArray().map(element => $(element).attr("content") ?? ""),
    fingerprint: { "window.navigator.userAgent": userAgent, "window.navigator.platform": "Win32" },
  });
  session.cookies.setCookieSync(`${name}=${value}; Path=/; Secure`, page.url.href);
}

function expectSuccess(response: HttpsResponse, service: string): void {
  if (response.status < 200 || response.status >= 300) {
    throw new LoginError(`${service}返回 HTTP ${response.status}。`);
  }
}

async function runStep<T>(
  step: string,
  message: string,
  log: (message: string) => void,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof LoginError) throw error;
    const name = error instanceof Error ? error.name : "Error";
    log(`failure ${step} ${name}`);
    throw new LoginError(message, { cause: error });
  }
}
