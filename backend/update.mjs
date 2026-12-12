#!/usr/bin/env node
// PREDICT S1 空投领取进度：后台更新脚本
//
// 扫描 BSC 链上发放地址的 Transfer 事件，生成 site/data.json；
// 配了 Predict API Key，或仓库 points/ 文件夹里有名单文件时，再生成 site/points.json。
// index.html 打开时先读这两个文件：访客不用自己扫链，也不用自己填 API Key。
//
// 由 .github/workflows/update-data.yml 定时运行，或由 backend/server.mjs（Railway 等常驻服务）每隔几分钟运行。
// 本地运行：node backend/update.mjs（Node 18+，不需要安装依赖）
//
// 环境变量（都可以不填）：
//   BSC_RPC               自己的 BSC 节点地址，多个用空格或逗号分隔，优先使用（要支持 eth_getLogs）
//   ONLY_MY_RPC=1         只用 BSC_RPC，不用公共节点
//   DISTRIBUTOR / REF_TX / TOKEN / START_TIME / START_BLOCK
//                         不填时用 index.html 里的默认设置（DEF），网页和后台只需改一处。
//                         访客没改过网页设置时，网页会跟随后台数据的这几项设置
//   PREV_BASE             上一次发布的数据在哪（网址或本地文件夹），用来增量更新
//   OUT_DIR               输出文件夹，默认 site
//   PREDICT_API_KEY       Predict API Key（x-api-key），用来拉积分榜
//   PREDICT_API_BASE / PREDICT_API_PATH / PREDICT_API_PARAMS（默认 season=1，即 S1；不带 season 是当前赛季）
//   POINTS_MAX_AGE_HOURS  积分榜多久重新拉一次，默认 24 小时
//   DEADLINE_MIN          一次最多扫描多少分钟，默认 15；没扫完的下次接着扫
//   UPDATE_MINUTES        多久运行一次（写进 data.json，网页提示「后台大约每 N 分钟更新」），默认 10
//   HOLD_MINUTES          多久查一次领取地址的余额和价格（网页「链上速报」里的领后动向、美元估值），默认 10；填 0 不查
//   EXIT_CODE_MORE        设了的话，到时间上限还没扫完时用这个退出码退出（server.mjs 据此马上接着扫）
import {mkdir, readFile, writeFile, copyFile, readdir, appendFile, rename, rm} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const E = process.env;
const PUBLIC_RPCS = ['https://bsc-rpc.publicnode.com', 'https://bsc.drpc.org', 'https://bsc-dataseed.bnbchain.org'];
const words = v => String(v || '').split(/[\s,]+/).filter(Boolean);
// 默认设置读自 index.html 的 DEF（读不到时用这里写的值）
const PAGE_DEF = ((await readFile(path.join(ROOT, 'index.html'), 'utf8').catch(() => '')).match(/const DEF = \{([\s\S]*?)\n\};/) || [])[1] || '';
const pdef = (k, d) => { const m = PAGE_DEF.match(new RegExp(`^\\s*${k}: '([^']*)'`, 'm')); return m ? m[1] : d; };
const pageRpcs = (PAGE_DEF.match(/^\s*rpcs: \[([^\]]*)\]/m) || [])[1];
const C = {
  distributor: (E.DISTRIBUTOR || pdef('distributor', '0xe663b1071841c6997b9A4Ecaeb6BF16df0a22E44')).trim(),
  refTx: (E.REF_TX || pdef('refTx', '0x00bc6f8b0f5ded1b9b859abbfe8feb717dc480462a5c5b3682f7ba7fc56b6c9b')).trim().toLowerCase(),
  token: (E.TOKEN || pdef('token', '')).trim().toLowerCase(),
  startTime: (E.START_TIME || pdef('startTime', '2026-12-11T00:00')).trim(),
  startBlock: (E.START_BLOCK || pdef('startBlock', '')).trim(),
  rpcs: [...new Set([...words(E.BSC_RPC), ...(E.ONLY_MY_RPC === '1' ? [] : pageRpcs ? pageRpcs.match(/https?:\/\/[^'"\s]+/g) || PUBLIC_RPCS : PUBLIC_RPCS)].filter(u => /^https?:\/\//i.test(u)))],
  prev: E.PREV_BASE || '',
  outDir: path.resolve(ROOT, E.OUT_DIR || 'site'),
  apiKey: E.PREDICT_API_KEY || '',
  apiBase: E.PREDICT_API_BASE || 'https://api.predict.fun',
  apiPath: E.PREDICT_API_PATH || '/v1/leaderboard',
  apiParams: E.PREDICT_API_PARAMS ?? 'season=1',
  pointsMaxAgeH: Number(E.POINTS_MAX_AGE_HOURS || 24)
};
const DEADLINE = Date.now() + Number(E.DEADLINE_MIN || 15) * 60000;
// 上一次的数据就在输出文件夹里（常驻服务用同一个文件夹）：没变的文件不重写，访客不用重复下载
const INPLACE = !!C.prev && !/^https?:\/\//i.test(C.prev) && path.resolve(C.prev) === C.outDir;
let more = false;   // 这次到时间上限还没扫完
const UA = 'predict-airdrop-tracker';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const SEL = {symbol: '0x95d89b41', name: '0x06fdde03', decimals: '0x313ce567', balanceOf: '0x70a08231'};
const CONF = 5, MINC = 20, MAXC = 50000, OVERLAP = 200;

/* ---------- 小工具 ---------- */
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hex = n => '0x' + Number(n).toString(16);
const big = h => { try { return h && h !== '0x' ? BigInt(h) : 0n; } catch { return 0n; } };
const isAddr = s => /^0x[0-9a-fA-F]{40}$/.test(s);
const topic = a => '0x' + a.slice(2).toLowerCase().padStart(64, '0');
const tAddr = t => '0x' + String(t).slice(-40).toLowerCase();
const host = u => { try { return new URL(u).host; } catch { return '?'; } };
const grp = s => s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const fmtInt = n => n == null || !Number.isFinite(+n) ? '—' : grp(String(Math.round(n)));
const num = v => { if (v == null || v === '') return null; const n = Number(String(v).replace(/[,\s_]/g, '')); return Number.isFinite(n) ? n : null; };
function units(v, dec, dp = 2) {
  const neg = v < 0n; if (neg) v = -v;
  const b = 10n ** BigInt(dec), sc = 10n ** BigInt(dp);
  let ip = v / b, f = ((v % b) * sc + b / 2n) / b;
  if (f >= sc) { ip += 1n; f -= sc; }
  return (neg ? '-' : '') + grp(ip.toString()) + (dp ? '.' + f.toString().padStart(dp, '0') : '');
}
const bjFull = sec => new Date((sec + 28800) * 1000).toISOString().slice(0, 19).replace('T', ' ');
const bjToSec = v => { const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(v || ''); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 8, +m[5]) / 1000 : null; };
// 节点地址和 Key 可能带密钥：日志里只留主机名
const scrub = s => { s = String(s); for (const u of C.rpcs) s = s.split(u).join(host(u)); return C.apiKey ? s.split(C.apiKey).join('***') : s; };
const log = m => console.log(`${new Date().toISOString().slice(11, 19)}  ${scrub(m)}`);
const warn = m => console.log(E.GITHUB_ACTIONS ? `::warning::${scrub(m)}` : `警告：${scrub(m)}`);

/* ---------- JSON-RPC：多节点轮换、失败切换 ---------- */
let EPS = [], rr = 0, rid = 1;
function setEps(urls) { EPS = urls.map(url => ({url, ok: true, logs: true, fails: 0, lat: 0, head: 0, chunk: 5000, bad: Infinity})); }
async function call(ep, method, params, timeout = 30000) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), timeout);
  try {
    let r;
    try { r = await fetch(ep.url, {method: 'POST', headers: {'content-type': 'application/json', 'user-agent': UA}, body: JSON.stringify({jsonrpc: '2.0', id: rid++, method, params}), signal: ac.signal}); }
    catch (e) { const x = new Error(e.name === 'AbortError' ? '请求超时' : '连不上（' + (e.cause?.code || e.message) + '）'); x.timeout = e.name === 'AbortError'; x.net = true; throw x; }
    const text = await r.text();
    if (!r.ok) { const x = new Error(`HTTP ${r.status} ${text.slice(0, 160)}`); x.status = r.status; throw x; }
    let j; try { j = JSON.parse(text); } catch { throw new Error('返回的不是 JSON：' + text.slice(0, 80)); }
    if (j.error) { const x = new Error(j.error.message || JSON.stringify(j.error)); x.code = j.error.code; throw x; }
    return j.result;
  } catch (e) { if (e.name === 'AbortError') { const x = new Error('请求超时'); x.timeout = true; throw x; } throw e; }
  finally { clearTimeout(t); }
}
const usable = logs => EPS.filter(e => e.ok && (!logs || e.logs));
function pick(logs) { const u = usable(logs); if (!u.length) throw new Error(logs ? '没有能查日志的 RPC 节点了' : '没有可用的 RPC 节点了'); return u[rr++ % u.length]; }
// 连续出错 5 次暂停这个节点；但最后一个能用的节点不暂停（比如唯一的节点偶尔限流），靠退避重试，连续失败太多次才放弃
function fail(ep, e) { ep.fails++; if (ep.fails >= 5 && ep.ok && usable(ep.logs).length > 1) { ep.ok = false; log(`暂停使用 ${host(ep.url)}（连续出错：${e.message}）`); } }
async function rpc(method, params, o = {}) {
  let last; const n = o.tries || Math.max(3, usable(o.logs).length + 1);
  for (let i = 0; i < n; i++) {
    // 单次请求先发给最快的节点（检测节点后 EPS 按延迟排好了），出错或没数据再换下一个
    const u = usable(o.logs); if (!u.length) pick(o.logs);
    const ep = u[i % u.length];
    try {
      const r = await call(ep, method, params, o.timeout);
      if (r == null && o.need) { last = new Error(`${host(ep.url)} 没有返回数据`); continue; }
      ep.fails = 0; return r;
    } catch (e) { last = e; fail(ep, e); await sleep(300 * (i + 1)); }
  }
  throw last;
}
const isRate = e => e.status === 429 || /rate.?limit|per second|too many requests|credits|quota|429/i.test(e.message);
// 「ranges over 100 blocks are not supported」是范围限制，不是不支持
const isNoLogs = e => e.code === -32601 || (/not (supported|available|allowed|whitelisted|enabled)|does not exist|method not found|unsupported method|disabled/i.test(e.message) && !/range|blocks/i.test(e.message));
const isRange = e => !!e.timeout || e.status === 413 || (/range|too (large|wide|big|many)|more than|exceed|limit|max(imum)? |result window|response size|too much|10000|timeout|timed out/i.test(e.message) && !isRate(e));
// 节点在报错里写了每次最多查多少块（「max block range 10000」「ranges over 100 blocks」「limited to 0 - 50 blocks range」）时直接用这个数
const rangeCap = (e, size) => { const m = String(e.message).match(/(?:range|blocks?)\D{0,24}?(\d[\d,]{1,8})|(\d[\d,]{1,8})\s*blocks?/i); const n = m ? parseInt((m[1] || m[2]).replace(/,/g, ''), 10) : 0; return n >= MINC && n < size ? n : 0; };

async function probe() {
  for (const ep of EPS) ep.probed = false;
  await Promise.all(EPS.map(async ep => {
    const wait = [800, 1500, 3000, 5000];
    for (let a = 0; ; a++) {
      const t0 = performance.now();
      try {
        const [id, bn] = await Promise.all([call(ep, 'eth_chainId', [], 12000), call(ep, 'eth_blockNumber', [], 12000)]);
        ep.lat = performance.now() - t0; ep.head = parseInt(bn, 16); ep.ok = true; ep.err = null; ep.probed = true;
        if (parseInt(id, 16) !== 56) { ep.ok = false; log(`${host(ep.url)}：chainId ${parseInt(id, 16)} 不是 BSC 主网，忽略`); }
        return;
      } catch (e) {
        // 限流、服务器临时出错（5xx、408）多试几次；连不上、超时不再等。已经有节点能用时最多再试一次
        ep.ok = false; ep.err = e;
        const again = !e.net && a < wait.length && (isRate(e) || e.status >= 500 || e.status === 408) && !(a >= 1 && EPS.some(x => x.probed && x.ok));
        if (!again) { log(`${host(ep.url)}：${e.message.slice(0, 160)}`); return; }
        await sleep(wait[a]);
      }
    }
  }));
  const ok = EPS.filter(e => e.ok);
  if (!ok.length) {
    const errs = EPS.map(e => e.err).filter(Boolean);
    throw new Error(!errs.length ? 'RPC 节点都不是 BSC 主网（chainId 56）'
      : errs.every(e => e.net) ? '所有 RPC 节点都连不上' : '没有能用的 RPC 节点：节点限流或返回出错');
  }
  const top = Math.max(...ok.map(e => e.head));
  for (const e of ok) if (top - e.head > 60) { e.logs = false; log(`${host(e.url)}：落后最新区块 ${top - e.head} 块，不用于扫描`); }
  ok.sort((a, b) => a.lat - b.lat);
  EPS = [...ok, ...EPS.filter(e => !e.ok)];
  log('可用节点：' + ok.map(e => `${host(e.url)}（${Math.round(e.lat)}ms）`).join('、'));
  return Math.min(...ok.filter(e => e.logs).map(e => e.head));
}

/* ---------- 区块时间 ---------- */
let ANCH = [], BT = 0.45;
function anchor(n, ts) {
  if (!ts) return;
  let lo = 0, hi = ANCH.length;
  while (lo < hi) { const m = (lo + hi) >> 1; ANCH[m][0] < n ? lo = m + 1 : hi = m; }
  if (ANCH[lo] && ANCH[lo][0] === n) return;
  ANCH.splice(lo, 0, [n, ts]);
}
function tsOf(n) {
  const A = ANCH, L = A.length;
  if (!L) return 0;
  if (L === 1) return Math.round(A[0][1] + (n - A[0][0]) * BT);
  let lo = 0, hi = L - 1;
  if (n <= A[0][0]) hi = 1;
  else if (n >= A[L - 1][0]) lo = L - 2;
  else while (hi - lo > 1) { const m = (lo + hi) >> 1; A[m][0] <= n ? lo = m : hi = m; }
  const [n0, t0] = A[lo], [n1, t1] = A[hi];
  return Math.round(t0 + (n - n0) * (t1 - t0) / ((n1 - n0) || 1));
}
async function getBlock(tag) {
  const b = await rpc('eth_getBlockByNumber', [typeof tag === 'number' ? hex(tag) : tag, false], {need: true});
  const r = {n: parseInt(b.number, 16), ts: parseInt(b.timestamp, 16)};
  anchor(r.n, r.ts); return r;
}
async function blockAtTime(sec, head) {
  if (sec >= head.ts) return head.n;
  try { const p = await getBlock(Math.max(1, head.n - 50000)); if (head.n > p.n && head.ts > p.ts) BT = (head.ts - p.ts) / (head.n - p.n); } catch {}
  const est = Math.max(1, head.n - Math.ceil((head.ts - sec) / BT));
  let hi = head, lo = await getBlock(Math.max(1, est - 2000)), step = 20000;
  while (lo.ts >= sec && lo.n > 1) { hi = lo; lo = await getBlock(Math.max(1, lo.n - step)); step *= 4; }
  for (let i = 0; i < 64 && hi.n - lo.n > 1; i++) {
    let m = i % 2 ? Math.floor((lo.n + hi.n) / 2) : Math.round(lo.n + (sec - lo.ts) / ((hi.ts - lo.ts) || 1) * (hi.n - lo.n));
    m = Math.min(hi.n - 1, Math.max(lo.n + 1, m));
    const b = await getBlock(m);
    if (b.ts >= sec) hi = b; else lo = b;
  }
  return hi.n;
}

/* ---------- 代币 ---------- */
function abiStr(h) {
  if (!h || h === '0x') return '';
  const s = h.slice(2), dec = x => new TextDecoder().decode(new Uint8Array((x.match(/../g) || []).map(b => parseInt(b, 16)))).replace(/\0/g, '');
  try {
    if (s.length >= 128) { const off = parseInt(s.slice(0, 64), 16) * 2, len = parseInt(s.slice(off, off + 64), 16); if (len < 200 && off + 64 + len * 2 <= s.length) return dec(s.slice(off + 64, off + 64 + len * 2)); }
    return dec(s.slice(0, 64));
  } catch { return ''; }
}
async function tokenMeta(t) {
  const c = d => rpc('eth_call', [{to: t, data: d}, 'latest']);
  const [s, nm, d] = await Promise.all([c(SEL.symbol).catch(() => ''), c(SEL.name).catch(() => ''), c(SEL.decimals)]);
  const decimals = parseInt(d, 16);
  if (!Number.isFinite(decimals) || decimals > 36) throw new Error('读取代币精度失败：该地址可能不是 BEP-20 代币');
  return {symbol: abiStr(s) || 'TOKEN', name: abiStr(nm), decimals};
}
async function detectToken(txh, D) {
  let rc;
  try { rc = await rpc('eth_getTransactionReceipt', [txh], {need: true}); }
  catch (e) { throw new Error(`读不到参考交易（${e.message}）：交易哈希不对，或节点裁剪了历史数据。可以设置 TOKEN 直接指定代币合约。`); }
  const Dt = new Set(D.map(topic));
  const hits = (rc.logs || []).filter(l => (l.topics || []).length === 3 && l.topics[0].toLowerCase() === TRANSFER && Dt.has(l.topics[1].toLowerCase()));
  if (!hits.length) throw new Error('参考交易里没有从发放地址转出的代币');
  const cnt = {};
  for (const l of hits) { const a = l.address.toLowerCase(); cnt[a] = (cnt[a] || 0) + 1; }
  const token = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0];
  const mine = hits.filter(l => l.address.toLowerCase() === token);
  return {tx: txh.toLowerCase(), token, block: parseInt(rc.blockNumber, 16), n: mine.length, to: new Set(mine.map(l => tAddr(l.topics[2]))).size, sum: mine.reduce((s, l) => s + big(l.data), 0n).toString()};
}
async function balanceOf(token, D, tag) {
  let sum = 0n;
  for (const a of D) sum += big(await rpc('eth_call', [{to: token, data: SEL.balanceOf + a.slice(2).padStart(64, '0')}, tag]));
  return sum;
}

/* ---------- 扫描（与网页同一套逻辑） ---------- */
let S = null, seenO = new Set(), seenI = new Set();
const before = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[2] < b[2]);
function put(arr, row) {
  const n = arr.length;
  if (!n || !before(row, arr[n - 1])) { arr.push(row); return; }
  let lo = 0, hi = n;
  while (lo < hi) { const m = (lo + hi) >> 1; before(arr[m], row) ? lo = m + 1 : hi = m; }
  arr.splice(lo, 0, row);
}
function ingest(o, i) {
  const D = new Set(S.dists);
  for (const l of o) {
    if (l.removed) continue;
    const to = tAddr(l.topics[2]), k = l.transactionHash.toLowerCase() + ':' + parseInt(l.logIndex, 16);
    if (D.has(to) || seenO.has(k)) continue;
    seenO.add(k);
    put(S.out, [parseInt(l.blockNumber, 16), l.transactionHash.toLowerCase(), parseInt(l.logIndex, 16), to, big(l.data).toString(), l.blockTimestamp ? parseInt(l.blockTimestamp, 16) : 0, tAddr(l.topics[1])]);
  }
  for (const l of i) {
    if (l.removed) continue;
    const fr = tAddr(l.topics[1]), k = l.transactionHash.toLowerCase() + ':' + parseInt(l.logIndex, 16);
    if (D.has(fr) || seenI.has(k)) continue;
    seenI.add(k);
    put(S.inn, [parseInt(l.blockNumber, 16), l.transactionHash.toLowerCase(), parseInt(l.logIndex, 16), fr, big(l.data).toString()]);
  }
}
// 扫描前先用一个区块试每个节点能不能查日志：从头扫时用参考交易所在区块（还要查得到这笔交易），
// 增量扫描时用这次最早的区块（有的节点只保留最近几百块、有的根本不让查日志）
async function probeLogs(from) {
  const r = S.ref, hist = !!r && from <= r.block, blk = hist ? r.block : from;
  const f = {address: S.token, fromBlock: hex(blk), toBlock: hex(blk), topics: [TRANSFER, S.dists.map(topic)]};
  await Promise.all(usable(true).map(async ep => {
    for (let a = 0; a < 2; a++) {
      try {
        const x = await call(ep, 'eth_getLogs', [f], 20000);
        if (!Array.isArray(x)) { ep.logs = false; log(`${host(ep.url)}：eth_getLogs 返回格式异常，不用于扫描`); }
        else if (hist && !x.some(l => String(l.transactionHash).toLowerCase() === r.tx)) { ep.logs = false; log(`${host(ep.url)}：查不到参考交易的日志（可能裁剪了历史数据），不用于扫描`); }
        return;
      } catch (e) {
        if (isNoLogs(e)) { ep.logs = false; log(`${host(ep.url)}：不支持 eth_getLogs`); return; }
        if (isRate(e)) { log(`${host(ep.url)}：日志探测被限流（${e.message.slice(0, 80)}），扫描时再看`); return; }
        // 连一个区块的日志都查不了（如「limit exceeded」、只保留最近几百块）：不用于扫描
        if (a) { ep.logs = false; log(`${host(ep.url)}：查不了${hist ? '参考交易所在区块' : `区块 ${fmtInt(blk)} `}的日志（${e.message.slice(0, 100)}），不用于扫描`); return; }
        await sleep(1000);
      }
    }
  }));
  if (!usable(true).length) throw new Error('没有能查到历史日志的 RPC 节点：请在 BSC_RPC 里配一个支持 eth_getLogs、保留历史数据的节点');
}
async function scan(from, to) {
  const Dt = S.dists.map(topic), stack = [], done = new Map(), total = to - from + 1;
  let next = from, committed = from - 1, fatal = null, streak = 0, shown = 0;
  const before = S.scannedTo ?? from - 1;
  const work = async () => {
    while (!fatal && Date.now() < DEADLINE) {
      let ep; try { ep = pick(true); } catch (e) { fatal = e; return; }
      let r = stack.pop();
      if (r && r[1] - r[0] + 1 > ep.chunk) { stack.push([r[0] + ep.chunk, r[1]]); r = [r[0], r[0] + ep.chunk - 1]; }
      if (!r) { if (next > to) return; r = [next, Math.min(to, next + ep.chunk - 1)]; next = r[1] + 1; }
      const size = r[1] - r[0] + 1, f = {address: S.token, fromBlock: hex(r[0]), toBlock: hex(r[1])};
      try {
        const [o, i] = await Promise.all([call(ep, 'eth_getLogs', [{...f, topics: [TRANSFER, Dt]}]), call(ep, 'eth_getLogs', [{...f, topics: [TRANSFER, null, Dt]}])]);
        if (!Array.isArray(o) || !Array.isArray(i)) throw new Error('eth_getLogs 返回格式异常');
        ep.fails = 0; streak = 0;
        if (size >= ep.chunk && o.length + i.length < 3000) ep.chunk = Math.max(MINC, Math.min(MAXC, ep.bad - 1, Math.ceil(ep.chunk * 1.5)));
        done.set(r[0], [r[1], o, i]);
        while (done.has(committed + 1)) { const [b, oo, ii] = done.get(committed + 1); done.delete(committed + 1); ingest(oo, ii); committed = b; }
        if (S.scannedTo == null || committed > S.scannedTo) S.scannedTo = committed;
        const p = Math.floor((committed - from + 1) / total * 10);
        if (p > shown) { shown = p; log(`扫描进度 ${p * 10}%（到区块 ${fmtInt(committed)}），已找到 ${fmtInt(S.out.length)} 笔发放`); }
      } catch (e) {
        stack.push(r);
        if (isNoLogs(e)) { ep.logs = false; log(`${host(ep.url)}：不支持 eth_getLogs（${e.message}）`); continue; }
        if (size > MINC && isRange(e)) {
          stack.pop();
          // 同一个节点上并发的请求晚回来的失败不能把块数调大
          const cap = rangeCap(e, size), was = ep.chunk;
          ep.bad = Math.min(ep.bad, cap ? cap + 1 : size); ep.chunk = Math.max(MINC, Math.min(ep.chunk, cap || Math.floor(size / 2)));
          const m = r[0] + Math.floor(size / 2); stack.push([m, r[1]], [r[0], m - 1]);
          if (ep.chunk < was) log(`${host(ep.url)}：一次查 ${fmtInt(size)} 块被拒（${e.message.slice(0, 60)}），改为每次 ${fmtInt(ep.chunk)} 块`);
          continue;
        }
        streak++; fail(ep, e);
        log(`${host(ep.url)}：查询区块 ${r[0]}-${r[1]} 失败（${e.message.slice(0, 100)}），稍后重试`);
        if (streak > 30) { fatal = e; return; }
        await sleep(Math.min(15000, 500 * 2 ** Math.min(streak, 5)));
      }
    }
  };
  const W = Math.max(2, Math.min(6, usable(true).length * 2));
  await Promise.all(Array.from({length: W}, work));
  if (fatal) throw fatal;
  // 这次有进展才让常驻服务马上接着扫，避免时间上限太短时空转
  if (S.scannedTo < to) { more = S.scannedTo > before; warn(`到时间上限，这次扫到区块 ${fmtInt(S.scannedTo)}，下次接着扫`); }
}

/* ---------- 领后动向和价格（网页「链上速报」用）：Multicall3 一次查几百个余额，找和稳定币配对的池子 ---------- */
const MC3 = '0xca11bde05977b3631167028862be2a173976ca11';
const h64 = n => n.toString(16).padStart(64, '0'), a64 = a => a.slice(2).toLowerCase().padStart(64, '0');
// aggregate3((address target, bool allowFailure, bytes callData)[])
function mcEnc(calls) {
  const heads = [], tails = []; let off = calls.length * 32;
  for (const [to, data] of calls) {
    const d = data.slice(2), n = d.length / 2, e = a64(to) + h64(1) + h64(96) + h64(n) + d.padEnd(Math.ceil(n / 32) * 64, '0');
    heads.push(h64(off)); tails.push(e); off += e.length / 2;
  }
  return '0x82ad56cb' + h64(32) + h64(calls.length) + heads.join('') + tails.join('');
}
// 返回 (bool success, bytes returnData)[]：失败的一项是 null
function mcDec(hx) {
  const h = String(hx || '').slice(2), at = p => parseInt(h.slice(p * 2, p * 2 + 64), 16);
  const a = at(0), n = at(a), base = a + 32, out = [];
  for (let k = 0; k < n; k++) { const e = base + at(base + 32 * k), b = e + at(e + 32), len = at(b); out.push(at(e) === 1 ? '0x' + h.slice((b + 32) * 2, (b + 32 + len) * 2) : null); }
  return out;
}
async function multi(calls, size = 400, par = 3) {
  const parts = []; for (let i = 0; i < calls.length; i += size) parts.push(calls.slice(i, i + size));
  const out = []; let next = 0;
  await Promise.all(Array.from({length: Math.min(par, parts.length)}, async () => {
    while (next < parts.length) {
      const k = next++, d = mcDec(await rpc('eth_call', [{to: MC3, data: mcEnc(parts[k])}, 'latest'], {need: true}));
      if (d.length !== parts[k].length) throw new Error('Multicall 返回的条数不对');
      out[k] = d;
    }
  }));
  return out.flat();
}
const w256 = (x, i = 0) => x && x.length >= 66 + 64 * i ? BigInt('0x' + x.slice(2 + 64 * i, 66 + 64 * i)) : null;
const tokAmt = (v, dec) => dec > 6 ? Number(v / 10n ** BigInt(dec - 6)) / 1e6 : Number(v) / 10 ** dec;
// 领取地址现在还剩多少：余额封顶到领到的数量（后来又买进的不算）；剩不到领到的 1% 算基本转空
// bp：没转空的地址还剩领到的万分之几（10000 = 没动），网页按它给每个地址标「领后动向」；不在里面的算基本转空。upTo：查的是扫到哪个区块为止的领取
async function checkHold() {
  const token = S.token, at = Math.floor(Date.now() / 1000), upTo = S.scannedTo, agg = new Map();
  for (const t of S.out) agg.set(t[3], (agg.get(t[3]) || 0n) + big(t[4]));
  const rows = [...agg].map(([addr, total]) => ({addr, total}));
  const block = parseInt(await rpc('eth_blockNumber', []), 16);
  const res = await multi(rows.map(r => [token, SEL.balanceOf + a64(r.addr)]));
  let recv = 0n, held = 0n, keep = 0, part = 0, gone = 0;
  const bal = new Map(), bp = {};
  rows.forEach((r, i) => {
    const b = w256(res[i]); if (b == null) return;
    bal.set(r.addr, b); recv += r.total; held += b < r.total ? b : r.total;
    if (b >= r.total) keep++; else if (b * 100n <= r.total) gone++; else part++;
    if (b * 100n > r.total) bp[r.addr] = b >= r.total ? 10000 : Number(b * 10000n / r.total);
  });
  if (!bal.size) throw new Error('一个余额也没查到');
  const top = rows.filter(r => bal.has(r.addr)).sort((x, y) => (y.total > x.total) - (y.total < x.total)).slice(0, 50).map(r => [r.addr, bal.get(r.addr).toString(), r.total.toString()]);
  return {token, at, block, upTo, n: bal.size, recv: recv.toString(), held: held.toString(), keep, part, gone, top, bp};
}
// 价格：PancakeSwap V3 / Uniswap V3（各档手续费）和 PancakeSwap V2 上和稳定币配对的池子，取稳定币最多的那个
const STABLES = [['USDT', '0x55d398326f99059ff775485246999027b3197955'], ['USDC', '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d'], ['USD1', '0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d'], ['FDUSD', '0xc5f0f7b66764f6ec8c8dff7ba683102295e16409']];
const V3F = [['PancakeSwap V3', '0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865', [100, 500, 2500, 10000]], ['Uniswap V3', '0xdb1d10011ad0ff90774d0c6bb92e5c5c8b4461f7', [100, 500, 3000, 10000]]];
const V2F = [['PancakeSwap V2', '0xca143ce32fe78f1f7019d7d551a6402fc5350c73']];
async function dexPrice() {
  const token = S.token, dec = S.meta.decimals, q = [];
  for (const [sym, s] of STABLES) {
    for (const [dex, f, fees] of V3F) for (const fee of fees) q.push({dex, sym, s, fee, c: [f, '0x1698ee82' + a64(token) + a64(s) + h64(fee)]});
    for (const [dex, f] of V2F) q.push({dex, sym, s, fee: 2500, v2: true, c: [f, '0xe6a43905' + a64(token) + a64(s)]});
  }
  const r = await multi(q.map(x => x.c));
  const P = q.map((x, i) => ({...x, pool: r[i] && r[i].length >= 66 ? '0x' + r[i].slice(-40) : ''})).filter(x => x.pool && !/^0x0{40}$/.test(x.pool));
  if (!P.length) return null;
  const r2 = await multi(P.flatMap(x => [[x.s, SEL.balanceOf + a64(x.pool)], [x.s, SEL.decimals], [x.pool, x.v2 ? '0x0902f1ac' : '0x3850c7bd'], [x.pool, '0x0dfe1681']]));
  let best = null;
  P.forEach((x, i) => {
    const sb = w256(r2[4 * i]), sd = w256(r2[4 * i + 1]), s0 = r2[4 * i + 2], t0 = r2[4 * i + 3];
    if (sb == null || sd == null || !s0 || !t0 || t0.length < 66) return;
    const sdec = Number(sd), liq = tokAmt(sb, sdec), mine0 = '0x' + t0.slice(-40) === token;
    let usd;
    if (x.v2) { const a = w256(s0, 0), b = w256(s0, 1); if (!a || !b) return; const [rt, rs] = mine0 ? [a, b] : [b, a]; usd = tokAmt(rs, sdec) / tokAmt(rt, dec); }
    else { const sp = w256(s0, 0); if (!sp) return; const ratio = Number(sp) ** 2 / 2 ** 192; usd = (mine0 ? ratio : 1 / ratio) * 10 ** (dec - sdec); }
    if (!(usd > 0) || !Number.isFinite(usd)) return;
    if (!best || liq > best.liq) best = {dex: x.dex, pair: `${S.meta.symbol}/${x.sym}`, quote: x.sym, fee: x.fee, pool: x.pool, liq, usd};
  });
  return best && best.liq >= 100 ? {token, at: Math.floor(Date.now() / 1000), ...best} : null;
}
// 每 HOLD_MINUTES 分钟（默认 10）查一次；没到时间、这次查失败都沿用上一次的结果。还在补扫历史区块时先不查
async function updateHold(prev) {
  const mins = Number(E.HOLD_MINUTES ?? 10), now = Date.now() / 1000;
  const ph = prev && prev.hold && prev.hold.token === S.token ? prev.hold : null;
  const pp = prev && prev.price && prev.price.token === S.token ? prev.price : null;
  S.hold = ph; S.price = pp;
  if (!(mins > 0) || !S.out.length || more || Date.now() > DEADLINE) return;
  if (ph && now - ph.at < mins * 60 - 30) return;
  const [a, b] = await Promise.allSettled([checkHold(), dexPrice()]);
  if (a.status === 'fulfilled') { S.hold = a.value; const h = a.value, r = BigInt(h.recv); log(`领取地址余额：查了 ${fmtInt(h.n)} 个地址，领到的还在原地址 ${r > 0n ? (Number(BigInt(h.held) * 10000n / r) / 100).toFixed(2) : '—'}%（没动 ${fmtInt(h.keep)}，转出一部分 ${fmtInt(h.part)}，基本转空 ${fmtInt(h.gone)}）`); }
  else warn('查领取地址余额失败，沿用上一次的结果：' + (a.reason && a.reason.message));
  if (b.status === 'fulfilled') { S.price = b.value; log(b.value ? `价格：${b.value.usd.toPrecision(4)} ${b.value.quote}（${b.value.dex} ${b.value.pair}，池里约 ${fmtInt(b.value.liq)} ${b.value.quote}）` : '没找到有足够流动性的稳定币池子，不提供价格'); }
  else warn('查价格失败，沿用上一次的结果：' + (b.reason && b.reason.message));
}

/* ---------- 快照：网页直接读取的数据文件 ---------- */
// out 行：[区块, 交易序号(指向 txs), logIndex, 收款地址, 数量(最小单位), 时间戳(0=按区块估算), 发放地址序号]
function pack(s) {
  const txi = new Map(), txs = [];
  const out = s.out.map(t => { let i = txi.get(t[1]); if (i == null) { txi.set(t[1], i = txs.length); txs.push(t[1]); } return [t[0], i, t[2], t[3], big(t[4]).toString(), t[5] || 0, Math.max(0, s.dists.indexOf(t[6]))]; });
  return {kind: 'predict-airdrop-snapshot', v: 1, generatedAt: Math.floor(Date.now() / 1000), chainId: 56, every: Number(E.UPDATE_MINUTES) || 10,
    cfg: {distributor: C.distributor, refTx: C.refTx, token: C.token, startTime: C.startTime, startBlock: C.startBlock},
    dists: s.dists, refTx: C.refTx, token: s.token, spec: s.spec, ref: s.ref, meta: s.meta, start: s.start, scannedTo: s.scannedTo,
    balance: s.balance, balBlock: s.balBlock, anchors: ANCH, txs, out, inn: s.inn.map(t => [t[0], t[1], t[2], t[3], big(t[4]).toString()]),
    hold: s.hold || null, price: s.price || null, wm: String(E.SHARE_WATERMARK || '').trim().slice(0, 40)};
}
function unpack(j) {
  ANCH = j.anchors || [];
  const s = {token: j.token, dists: j.dists, spec: j.spec, ref: j.ref, meta: j.meta, start: j.start, scannedTo: j.scannedTo, balance: j.balance, balBlock: j.balBlock,
    out: j.out.map(r => [r[0], j.txs[r[1]], r[2], r[3], r[4], r[5], j.dists[r[6]] || j.dists[0]]), inn: j.inn.map(r => r.slice(0, 5))};
  seenO = new Set(s.out.map(t => t[1] + ':' + t[2])); seenI = new Set(s.inn.map(t => t[1] + ':' + t[2]));
  return s;
}
async function loadPrev(name) {
  if (!C.prev) return null;
  try {
    if (/^https?:\/\//i.test(C.prev)) {
      const u = new URL(name, C.prev.replace(/\/?$/, '/'));
      u.searchParams.set('t', String(Date.now()));
      const r = await fetch(u, {headers: {'user-agent': UA}});
      if (!r.ok) { log(`没有上一次的 ${name}（HTTP ${r.status}），从头开始`); return null; }
      return await r.json();
    }
    return JSON.parse(await readFile(path.resolve(C.prev, name), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') { if (name === 'data.json') log('还没有上一次的数据，从头开始'); return null; }   // 第一次运行，或还没有积分名单
    log(`没有读到上一次的 ${name}（${e.message}），从头开始`); return null;
  }
}
// 先写临时文件再改名：常驻服务读到的总是完整的文件
async function writeJSON(name, obj) {
  const f = path.join(C.outDir, name), tmp = `${f}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(obj)); await rename(tmp, f);
}

async function updateChain(prev) {
  const D = [...new Set((C.distributor.match(/0x[0-9a-fA-F]{40}/g) || []).map(a => a.toLowerCase()))].sort();
  const spec = C.startBlock || C.startTime;
  if (!D.length) throw new Error('DISTRIBUTOR 里没有有效地址');
  if (!C.rpcs.length) throw new Error('没有 RPC 节点');
  setEps(C.rpcs);
  const safeHead = await probe();
  if (!Number.isFinite(safeHead)) throw new Error('没有同步到最新区块、能查日志的 RPC 节点');
  const same = prev && prev.kind === 'predict-airdrop-snapshot' && prev.v === 1 && Array.isArray(prev.out) &&
    prev.dists.join(',') === D.join(',') && prev.spec === spec && (C.token ? prev.token === C.token : prev.refTx === C.refTx);
  if (same) { S = unpack(prev); log(`接着上一次的数据：已扫到区块 ${fmtInt(S.scannedTo)}，${fmtInt(S.out.length)} 笔发放`); }
  else {
    if (prev) log('上一次的数据和当前设置不同，从头扫描');
    ANCH = []; seenO = new Set(); seenI = new Set();
    let ref = null;
    if (/^0x[0-9a-f]{64}$/.test(C.refTx)) {
      try { ref = await detectToken(C.refTx, D); log(`参考交易：代币 ${ref.token}，${ref.n} 笔转出，${ref.to} 个收款地址`); }
      catch (e) { if (!C.token) throw e; log('参考交易读取失败：' + e.message); }
    }
    if (!C.token && !ref) throw new Error('需要设置 REF_TX（参考交易）或 TOKEN（代币合约）');
    const token = C.token || ref.token;
    S = {token, dists: D, spec, ref: ref && ref.token === token ? ref : null, meta: await tokenMeta(token), start: null, scannedTo: null, balance: null, balBlock: null, out: [], inn: []};
    log(`代币：${S.meta.symbol}（${S.meta.name || '无名称'}），精度 ${S.meta.decimals}`);
  }
  const target = safeHead - CONF, tb = await getBlock(target);
  if (S.start == null) {
    if (C.startBlock) { S.start = parseInt(C.startBlock, 10); if (!(S.start > 0)) throw new Error('START_BLOCK 格式不对'); }
    else { const sec = bjToSec(C.startTime); if (!sec) throw new Error('START_TIME 格式不对'); S.start = await blockAtTime(sec, tb); }
    log(`扫描起点：区块 ${fmtInt(S.start)}（北京时间约 ${bjFull(tsOf(S.start))}）`);
  }
  const from = S.scannedTo == null ? S.start : Math.max(S.start, S.scannedTo + 1 - OVERLAP);
  if (from <= target) {
    await probeLogs(from);
    log(`扫描区块 ${fmtInt(from)} → ${fmtInt(target)}（${fmtInt(target - from + 1)} 块）`);
    await scan(from, target);
  }
  // 补几个时间锚点，让没有 blockTimestamp 的记录也能换算出准确时间
  for (let n = S.start; n < S.scannedTo; n += 20000) if (!ANCH.some(a => Math.abs(a[0] - n) < 10000)) { try { await getBlock(n); } catch {} }
  try { await getBlock(S.scannedTo); } catch {}
  try { S.balance = (await balanceOf(S.token, D, hex(S.scannedTo))).toString(); S.balBlock = S.scannedTo; }
  catch (e) { S.balance = (await balanceOf(S.token, D, 'latest')).toString(); S.balBlock = null; log('按区块读余额失败，改用最新余额：' + e.message); }
  await updateHold(prev);
  await writeJSON('data.json', pack(S));
  return summarize();
}
function summarize() {
  const dec = S.meta.decimals, sym = S.meta.symbol;
  let dist = 0n, tin = 0n; const to = new Set(), txs = new Set();
  for (const t of S.out) { dist += big(t[4]); to.add(t[3]); txs.add(t[1]); }
  for (const t of S.inn) tin += big(t[4]);
  const bal = BigInt(S.balance), funded = dist + bal, pct = funded > 0n ? Number(dist * 1000000n / funded) / 10000 : 0;
  const recon = S.balBlock === S.scannedTo ? (bal === tin - dist ? '对账一致' : `对账差 ${units(bal - (tin - dist), dec)}`) : '余额按最新区块读取，未对账';
  const lines = [
    `${sym} 发放进度（截至北京时间 ${bjFull(tsOf(S.scannedTo))}，区块 ${fmtInt(S.scannedTo)}）`,
    `已发放 ${units(dist, dec)}，占地址总额 ${units(funded, dec)} 的 ${pct.toFixed(2)}%；地址剩余 ${units(bal, dec)}`,
    `领取地址 ${fmtInt(to.size)} 个，批量发放交易 ${fmtInt(txs.size)} 笔，代币转账 ${fmtInt(S.out.length)} 笔；${recon}`
  ];
  for (const l of lines) log(l);
  return lines;
}

/* ---------- 积分名单 ---------- */
const strAddr = v => typeof v === 'string' ? v : v && typeof v === 'object' ? v.address || '' : '';
function norm(e) {
  if (!e || typeof e !== 'object') return null;
  const acc = e.account && typeof e.account === 'object' ? e.account : e.user && typeof e.user === 'object' ? e.user : {};
  const addr = String(e.address || e.walletAddress || e.addr || strAddr(e.wallet) || strAddr(e.account) || acc.address || '').trim().toLowerCase();
  if (!isAddr(addr)) return null;
  let p = e.totalPoints ?? e.total_points ?? e.points ?? e.point ?? e.score ?? e.pp ?? e.total ?? null;
  if (p && typeof p === 'object') p = p.total ?? p.totalPoints ?? p.points ?? null;
  const name = e.name ?? e.username ?? e.userName ?? e.displayName ?? e.display_name ?? e.nickname ?? acc.name ?? acc.username ?? '';
  return {addr, name: typeof name === 'string' || typeof name === 'number' ? String(name).trim().slice(0, 80) : '', points: num(p), rank: num(e.rank ?? e.position ?? e.ranking)};
}
function pageOf(j) {
  const d = j && typeof j === 'object' && 'data' in j ? j.data : j;
  let list = Array.isArray(d) ? d : d && typeof d === 'object' ? (d.items || d.entries || d.leaderboard || d.results || d.list || d.rows || d.edges || d.data) : null;
  if (!Array.isArray(list)) list = [];
  list = list.map(x => x && x.node ? x.node : x);
  let next = j?.cursor ?? j?.nextCursor ?? d?.cursor ?? d?.nextCursor ?? j?.pageInfo?.endCursor ?? d?.pageInfo?.endCursor ?? null;
  if ((j?.pageInfo?.hasNextPage ?? d?.pageInfo?.hasNextPage) === false) next = null;
  return {list, next: next == null || next === '' ? null : String(next)};
}
function parseCSV(text) {
  const first = text.split(/\r?\n/, 1)[0], cnt = ch => first.split(ch).length;
  const d = cnt('\t') > cnt(',') && cnt('\t') >= cnt(';') ? '\t' : cnt(';') > cnt(',') ? ';' : ',';
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += ch; }
    else if (ch === '"') q = true;
    else if (ch === d) { row.push(f); f = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(f); rows.push(row); row = []; f = ''; }
    else f += ch;
  }
  if (f !== '' || row.length) { row.push(f); rows.push(row); }
  return rows.filter(r => r.some(x => x.trim() !== ''));
}
function parseText(text) {
  text = text.replace(/^﻿/, '').trim();
  if (!text) return [];
  if (/^[\[{]/.test(text)) {
    const j = JSON.parse(text);
    let arr = Array.isArray(j) ? j : pageOf(j).list;
    if (!arr.length && j && typeof j === 'object' && !Array.isArray(j)) {
      const o = j.data && typeof j.data === 'object' && !Array.isArray(j.data) ? j.data : j;
      arr = Object.entries(o).map(([k, v]) => v && typeof v === 'object' ? {address: k, ...v} : {address: k, points: v});
    }
    return arr;
  }
  const rows = parseCSV(text);
  if (!rows.length) return [];
  const hasHead = !rows[0].some(c => isAddr(c.trim()));
  const H = hasHead ? rows[0].map(h => h.trim().toLowerCase()) : [];
  const find = (re, not = []) => H.findIndex((h, i) => !not.includes(i) && re.test(h));
  let ia = find(/address|wallet|addr|account|地址|钱包/);
  const body = hasHead ? rows.slice(1) : rows;
  if (ia < 0) ia = (body[0] || []).findIndex(c => isAddr(c.trim()));
  if (ia < 0) return [];
  let irank = find(/rank|排名|名次/, [ia]), ipts = find(/point|pts|^pp$|score|积分/, [ia, irank]), iname = find(/name|user|nick|display|handle|昵称|用户|名称/, [ia, irank, ipts]);
  if (!hasHead) {
    const s = body[0];
    ipts = s.findIndex((c, i) => i !== ia && num(c) != null);
    iname = s.findIndex((c, i) => i !== ia && i !== ipts && c.trim() && num(c) == null);
  }
  return body.map(r => ({address: (r[ia] || '').trim(), name: iname >= 0 ? (r[iname] || '').trim().replace(/^'(?=[=+\-@\t\r])/, '') : '', points: ipts >= 0 ? r[ipts] : null, rank: irank >= 0 ? r[irank] : null}));
}
async function fetchApiAll() {
  const all = [], seen = new Set();
  let cursor = null, page = 0, first = '100', retry = 0;
  while (page < 5000) {
    const u = new URL(C.apiBase.replace(/\/+$/, '') + '/' + C.apiPath.replace(/^\/+/, ''));
    if (first) u.searchParams.set('first', first);
    for (const [k, v] of new URLSearchParams(C.apiParams)) u.searchParams.set(k, v);
    if (cursor) u.searchParams.set('after', cursor);
    let r;
    try { r = await fetch(u, {headers: {'x-api-key': C.apiKey, 'user-agent': UA}}); }
    catch (e) { if (++retry <= 5) { await sleep(2000 * retry); continue; } throw new Error('连不上积分接口（' + (e.cause?.code || e.message) + '）'); }
    if (r.status === 429 || r.status >= 500) {
      if (++retry > 8) throw new Error(`HTTP ${r.status}，多次重试仍失败`);
      const ra = parseFloat(r.headers.get('retry-after'));
      await sleep(ra > 0 ? Math.min(60, ra) * 1000 : Math.min(30000, 1000 * 2 ** retry));
      continue;
    }
    const text = await r.text();
    if ((r.status === 400 || r.status === 422) && first && !page) { first = ''; continue; }
    if (!r.ok) throw new Error(`HTTP ${r.status}：${text.slice(0, 160)}`);
    retry = 0;
    const j = JSON.parse(text);
    if (j && j.success === false) throw new Error(j.message || '接口返回 success=false');
    const {list, next} = pageOf(j);
    all.push(...list); page++;
    if (page % 20 === 0) log(`积分榜：已拉取 ${page} 页，${fmtInt(all.length)} 条`);
    if (!next || !list.length || seen.has(next)) break;
    seen.add(next); cursor = next;
    await sleep(300);   // 官方限流每分钟 240 次
  }
  return all;
}
async function updatePoints() {
  const prev = await loadPrev('points.json');
  const prevOk = prev && prev.kind === 'predict-airdrop-points' && prev.v === 1 && Array.isArray(prev.rows);
  const PTS = new Map(), sources = [];
  const add = list => {
    let n = 0;
    for (const e of list) {
      const x = norm(e); if (!x) continue;
      const o = PTS.get(x.addr) || {addr: x.addr, name: '', points: null, rank: null};
      if (x.name) o.name = x.name; if (x.points != null) o.points = x.points; if (x.rank != null) o.rank = x.rank;
      PTS.set(x.addr, o); n++;
    }
    return n;
  };
  const fromRows = rows => rows.map(r => ({address: r[0], name: r[1], points: r[2], rank: r[3]}));
  let apiAt = prevOk ? prev.apiAt || 0 : 0;
  const due = !apiAt || (Date.now() / 1000 - apiAt) / 3600 >= C.pointsMaxAgeH;
  if (C.apiKey && due) {
    try {
      const n = add(await fetchApiAll());
      apiAt = Math.floor(Date.now() / 1000);
      sources.push({label: `API ${C.apiPath}`, n, at: apiAt});
      log(`积分榜：拉取 ${fmtInt(n)} 条`);
    } catch (e) {
      warn('积分榜拉取失败，沿用上一次的名单：' + e.message);
      if (prevOk) { add(fromRows(prev.rows)); sources.push(...(prev.sources || []).filter(s => /^API/.test(s.label))); }
    }
  } else if (prevOk && apiAt) {
    add(fromRows(prev.rows)); sources.push(...(prev.sources || []).filter(s => /^API/.test(s.label)));
  }
  // 仓库 points/ 文件夹里的名单文件（CSV / TSV / JSON），每次都重新读取
  let names = [];
  try { names = (await readdir(path.join(ROOT, 'points'))).filter(n => /\.(csv|tsv|txt|json)$/i.test(n)).sort(); } catch {}
  for (const n of names) {
    try { const k = add(parseText(await readFile(path.join(ROOT, 'points', n), 'utf8'))); sources.push({label: `文件 ${n}`, n: k, at: Math.floor(Date.now() / 1000)}); log(`名单文件 ${n}：${fmtInt(k)} 条`); }
    catch (e) { warn(`名单文件 ${n} 读取失败：${e.message}`); }
  }
  if (!PTS.size) {
    if (INPLACE) await rm(path.join(C.outDir, 'points.json'), {force: true});   // 名单来源都去掉了：不再提供旧名单
    log(C.apiKey ? '没有拿到积分名单' : '没有配置 PREDICT_API_KEY，也没有 points/ 名单文件，跳过积分名单'); return null;
  }
  const rows = [...PTS.values()].map(p => [p.addr, p.name, p.points, p.rank]);
  // 名单没变时沿用上次的生成时间，网页据此判断要不要重新载入
  const same = prevOk && prev.generatedAt && JSON.stringify(prev.rows) === JSON.stringify(rows);
  const srcKey = l => JSON.stringify((l || []).map(x => [x.label, x.n]));
  if (same && INPLACE && prev.apiAt === apiAt && srcKey(prev.sources) === srcKey(sources)) return PTS.size;
  await writeJSON('points.json', {kind: 'predict-airdrop-points', v: 1, generatedAt: same ? prev.generatedAt : Math.floor(Date.now() / 1000), apiAt, sources, rows});
  return PTS.size;
}

/* ---------- 主流程 ---------- */
await mkdir(C.outDir, {recursive: true});
if (!INPLACE) await copyFile(path.join(ROOT, 'index.html'), path.join(C.outDir, 'index.html'));
const prev = await loadPrev('data.json');
let lines = null;
try { lines = await updateChain(prev); }
catch (e) {
  warn('链上数据更新失败：' + e.message);
  if (prev) { if (!INPLACE) await writeJSON('data.json', prev); log('继续发布上一次的数据'); } else process.exitCode = 1;
}
let npts = null;
try { npts = await updatePoints(); } catch (e) { warn('积分名单更新失败：' + e.message); }
if (E.GITHUB_STEP_SUMMARY && lines) await appendFile(E.GITHUB_STEP_SUMMARY, lines.map(l => `- ${l}`).join('\n') + (npts ? `\n- 积分名单 ${fmtInt(npts)} 人` : '') + '\n');
if (more && E.EXIT_CODE_MORE && !process.exitCode) process.exitCode = Number(E.EXIT_CODE_MORE) || 0;
