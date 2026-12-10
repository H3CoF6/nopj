import { eams, reachSso } from "../src/login.ts";
import { HttpsSession } from "../src/https-session.ts";

// 与 src/login.ts 保持一致的浏览器指纹，确保求解结果与真实登录路径完全相同。
const userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36";
const origins = new Set([eams.origin, "https://idas.uestc.edu.cn"]);
const ssoLogin = new URL("https://idas.uestc.edu.cn/authserver/login");

const session = new HttpsSession(origins, userAgent);
const page = await reachSso(session, AbortSignal.timeout(45_000));

if (page.status < 200 || page.status >= 300) {
  throw new Error(`EAMS 入口返回 HTTP ${page.status}。`);
}
if (page.url.origin !== ssoLogin.origin || page.url.pathname !== ssoLogin.pathname) {
  throw new Error(`未进入统一身份认证登录页：${page.url.origin}${page.url.pathname}`);
}
console.log("EAMS 已通过瑞数验证并进入 UESTC SSO 登录页。");
