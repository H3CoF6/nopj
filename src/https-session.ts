import type { IncomingHttpHeaders } from "node:http";
import { get } from "node:https";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { CookieJar } from "tough-cookie";

export interface HttpsResponse {
  url: URL;
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

const maxBodySize = 8 * 1024 * 1024;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

export class HttpsSession {
  readonly cookies = new CookieJar();

  constructor(
    private readonly origins: ReadonlySet<string>,
    private readonly userAgent: string,
    private readonly log: (response: HttpsResponse, redirect?: URL) => void,
  ) {}

  async read(url: URL, signal: AbortSignal, referer?: URL): Promise<HttpsResponse> {
    for (let redirects = 0; redirects <= 10; redirects++) {
      if (!this.origins.has(url.origin) || url.username || url.password) {
        throw new Error("Unexpected HTTPS redirect target");
      }
      const response = await this.request(url, signal, referer);
      const { status, headers } = response;
      for (const cookie of headers["set-cookie"] ?? []) {
        this.cookies.setCookieSync(cookie, url.href, { ignoreError: true });
      }
      const redirect = redirectStatuses.has(status) && headers.location ? new URL(headers.location, url) : undefined;
      this.log(response, redirect);
      if (!redirect) return response;
      referer ??= url;
      url = redirect;
    }
    throw new Error("Too many HTTPS redirects");
  }

  private request(url: URL, signal: AbortSignal, referer?: URL): Promise<HttpsResponse> {
    const cookie = this.cookies.getCookieStringSync(url.href);
    const headers: Record<string, string> = {
      "User-Agent": this.userAgent,
      "Accept-Encoding": "gzip, deflate, br",
      "Accept-Language": "zh-CN,zh;q=0.9",
    };
    if (cookie) headers.Cookie = cookie;
    if (referer) headers.Referer = referer.origin === url.origin ? referer.href : `${referer.origin}/`;

    return new Promise((resolve, reject) => {
      const request = get(url, { headers, signal }, async response => {
        try {
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of response) {
            size += chunk.length;
            if (size > maxBodySize) throw new Error("HTTPS response is too large");
            chunks.push(chunk);
          }
          resolve({
            url,
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: decompress(Buffer.concat(chunks), response.headers["content-encoding"]),
          });
        } catch (error) {
          reject(error);
        }
      });
      request.on("error", reject);
    });
  }
}

function decompress(body: Buffer, encoding?: string): Buffer {
  const options = { maxOutputLength: maxBodySize };
  switch (encoding) {
    case "gzip": return gunzipSync(body, options);
    case "deflate": return inflateSync(body, options);
    case "br": return brotliDecompressSync(body, options);
    default: return body;
  }
}
