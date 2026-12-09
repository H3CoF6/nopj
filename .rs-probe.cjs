const https = require('node:https');
const zlib = require('node:zlib');
const path = require('node:path');
const { createRequire } = require('node:module');
const { readFileSync } = require('node:fs');

const reference = 'C:/Users/h3cof/Desktop/dev/misc/rs-reverse';
const load = createRequire(path.join(reference, 'package.json'));
load('module-alias')(reference);
const logger = load('./utils/logger');
logger.level = 'off';
const gv = load('./src/handler/globalVarible');
const Coder = load('./src/handler/Coder');
const parser = load('./src/handler/parser');
const originalEncoder = parser.numarr2string;
function encodeBytes(bytes, alphabet = gv.basestr) {
  const standard = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  return Buffer.from(bytes).toString('base64').replace(/=+$/, '')
    .replace(/[A-Za-z0-9+/]/g, ch => alphabet[standard.indexOf(ch)]);
}
function decompress(bytes) {
  const nodes = Array.from({ length: 254 }, (_, i) => ({ total: 1, idx: i + 1 }));
  nodes.push({ total: 6, idx: 255 }, { total: 45, idx: 0 });
  while (nodes.length > 1) {
    const [first, second] = nodes.splice(0, 2);
    const node = { total: first.total + second.total, first, second };
    const index = nodes.findIndex(n => node.total <= n.total);
    nodes.splice(index < 0 ? nodes.length : index, 0, node);
  }
  const out = [];
  let node = nodes[0];
  for (const byte of bytes) for (let bit = 7; bit >= 0; bit--) {
    node = byte & (1 << bit) ? node.second : node.first;
    if (node.idx !== undefined) { out.push(node.idx); node = nodes[0]; }
  }
  return out;
}
if (!process.argv.includes('--legacy-encoding')) parser.numarr2string = encodeBytes;
const basearrPath = load.resolve('./src/handler/basearr');
const originalBasearr = load(basearrPath);
const referenceBasearr = load('./src/handler/basearr/len166');
if (process.argv.includes('--eams')) {
  load.cache[basearrPath].exports = config => {
    const base = referenceBasearr('', config);
    const blocks = [];
    for (let i = 0; i < base.length;) {
      const id = base[i++], length = base[i++];
      const data = base.slice(i, i += length);
      if (id === 3) data.fill(0, data.length - 24, data.length - 20);
      if (id === 7) { data[8] = 24; data[9] = 12; }
      blocks.push(id, data);
      if (id === 6) blocks.push(4, [0,0,0,0,0,0,0,0,0,0,0,192,255,255,3]);
    }
    return parser.numarrJoin(...blocks);
  };
  load.cache[basearrPath].exports.adapts = originalBasearr.adapts;
}
const Cookie = load('./src/handler/Cookie');
const cheerio = load('cheerio');
const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';

function request(url, cookie = '') {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': ua,
        'Accept-Encoding': 'gzip, deflate, br',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        ...(cookie ? { Cookie: cookie, Referer: 'https://eams.uestc.edu.cn/eams' } : {}),
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        try {
          let body = Buffer.concat(chunks);
          const encoding = res.headers['content-encoding'];
          if (encoding === 'gzip') body = zlib.gunzipSync(body);
          else if (encoding === 'deflate') body = zlib.inflateSync(body);
          else if (encoding === 'br') body = zlib.brotliDecompressSync(body);
          resolve({ status: res.statusCode, headers: res.headers, body: body.toString('utf8') });
        } catch (error) { reject(error); }
      });
    });
    req.setTimeout(15_000, () => req.destroy(new Error('HTTP timeout')));
    req.on('error', reject);
  });
}

async function main() {
  const url = 'https://eams.uestc.edu.cn/eams';
  let capturedCookie;
  let entry;
  if (process.argv.includes('--capture')) {
    const capture = cheerio.load(readFileSync('login_eams.txt', 'utf8'), { xmlMode: true });
    const items = capture('item').toArray().filter(e => capture(e).find('url').text() === url);
    const challenge = items.find(e => capture(e).find('status').text() === '202');
    const accepted = items.find(e => capture(e).find('status').text() === '302');
    const response = Buffer.from(capture(challenge).find('response').text(), 'base64').toString();
    const req = Buffer.from(capture(accepted).find('request').text(), 'base64').toString();
    capturedCookie = /Bk8UVSeWhgi3T=([^;\r\n]+)/.exec(req)?.[1];
    entry = { body: response.slice(response.indexOf('\r\n\r\n') + 4), headers: { 'set-cookie': [] } };
  } else entry = await request(url);
  const $ = cheerio.load(entry.body);
  const text = $('script').toArray().map(e => $(e).text())
    .find(s => s.includes('$_ts.nsd') && s.includes('$_ts.cd'));
  if (!text) throw new Error('Challenge parameters missing');
  const nsd = Number(/\$_ts\.nsd\s*=\s*(\d+)/.exec(text)?.[1]);
  const cd = JSON.parse(/\$_ts\.cd\s*=\s*("(?:\\.|[^"\\])*")/.exec(text)?.[1] ?? 'null');
  const src = $('script[src]').first().attr('src');
  if (!nsd || !cd || !src) throw new Error('Challenge inputs missing');
  const serverCookies = (entry.headers['set-cookie'] ?? []).map(c => c.split(';')[0]);
  const script = await request(new URL(src, url), serverCookies.join('; '));
  const metaContent = $('meta[r=m]').toArray().map(e => $(e).attr('content'));
  for (const hasDebug of [process.argv[2] !== 'false']) {
    let stage = 'config';
    try {
      gv.wrap()({ url: { url, jscode: { code: script.body }, metaContent } });
      if (process.argv.includes('--eams')) gv.config.adapt = { hasDebug: true };
      stage = 'vm';
      const coder = new Coder({ nsd, cd, hasDebug, hasCodemap: true }, gv.config.immucfg).run();
      gv.config.codemap = coder.codemap;
      console.log({ hasDebug, stage, codeLength: coder.code.length, functionCount: coder.functionsNameSort.length });
      stage = 'keys';
      gv._setAttr('makecookieRuntimeConfig', {
        'window.navigator.userAgent': ua,
        'window.navigator.platform': 'Win32',
        currentTime: Date.now(),
        runTime: Math.floor(Date.now() / 1000),
        startTime: Math.floor(Date.now() / 1000) - 1,
      });
      const generator = new Cookie(coder);
      console.log({ hasDebug, stage, keyCount: gv.keys.length, metaCount: gv.metaContent?.length });
      if (capturedCookie) {
        stage = 'capture-decode';
        const outer = parser.encryptMode2(parser.decrypt(capturedCookie.slice(1)), gv.keys[16]);
        const crcValid = parser.numToNumarr4(parser.uuid(outer.slice(4))).every((v, i) => v === outer[i]);
        console.log({ stage, crcValid, outerLength: outer.length, version: outer[4],
          timeLength: outer[5], keyLength: outer[14], lengthHeader: outer.slice(15 + outer[14], 17 + outer[14]),
          embeddedKeyMatches: outer.slice(15, 15 + outer[14]).every((v, i) => v === gv.keys[2][i]) });
        if (!crcValid) return;
        const lengthOffset = 15 + outer[14];
        const offset = lengthOffset + (outer[lengthOffset] & 128 ? 2 : 1);
        const inner = parser.xor(parser.encryptMode2(outer.slice(offset), gv.keys[17], 0), gv.keys[2], 16);
        const base = decompress(inner);
        const blocks = [];
        for (let i = 0; i + 1 < base.length;) {
          const id = base[i++];
          const length = base[i++];
          if (i + length > base.length) break;
          const data = base.slice(i, i += length);
          blocks.push({ id, length, ...([3, 4].includes(id) ? { data } : {}), ...(id === 7 ? { flag: data[8] * 256 + data[9], codeUid: data[10] * 256 + data[11], generatedCodeUid: generator.config.codeUid } : {}) });
        }
        console.log(JSON.stringify({ stage: 'capture-inner', compressedLength: inner.length, baseLength: base.length, blocks,
          metaShape: gv.metaContent.map(m => ({ type: typeof m.value, length: m.value?.length, value: m.value })),
          metaCode: gv.cp0.map((s,i)=>({s,i})).filter(x=>/meta|content|length/.test(x.s)).slice(0,25) }));
        return;
      }
      console.log({ stage: 'encoding', corrected: parser.numarr2string !== originalEncoder,
        mismatches: [1, 2, 3, 16, 32, 208].filter(n => {
          const bytes = Array.from({ length: n }, (_, i) => (i * 31 + 7) & 255);
          return originalEncoder(bytes) !== encodeBytes(bytes);
        }) });
      stage = 'cookie';
      const cookie = generator.run();
      const prefix = gv.utils.ascii2string(gv.keys[7]).split(';')[5];
      const response = await request(url, [...serverCookies, `${prefix}T=${cookie}`].join('; '));
      console.log({ hasDebug, stage, cookieLength: cookie.length, status: response.status, hasRedirect: !!response.headers.location });
    } catch (error) {
      console.log({ hasDebug, stage, error: error.name, message: error.message.slice(0, 150), stack: error.stack.split('\n').slice(1, 4).map(s => s.trim()) });
    }
  }
}
main().catch(error => { console.error(error.name, error.message); process.exitCode = 1; });
