#!/usr/bin/env node
// PREDICT S1 空投领取进度：常驻服务（Railway 这类平台用）
//
// 一个进程做两件事：
//   1. 提供网页：/ 是 index.html，/data.json 和 /points.json 是后台数据
//   2. 启动时和之后每隔几分钟运行一次 backend/update.mjs，接着上一次的数据增量更新
//
// 启动：npm start（即 node backend/server.mjs）。Node 18+，不需要安装依赖。
//
// 环境变量（都可以不填）：
//   PORT            监听端口，Railway 会自动设置；默认 8080
//   DATA_DIR        数据文件夹。默认用 Railway Volume 的挂载路径（RAILWAY_VOLUME_MOUNT_PATH），
//                   没挂 Volume 时用 site/，这时每次重新部署都要从头扫描
//   UPDATE_MINUTES  多久更新一次，默认 5 分钟
//   DEADLINE_MIN    一次最多扫描多少分钟，默认 5；没扫完的几秒后接着扫
//   HOLD_MINUTES    多久查一次领取地址的余额和链上价格（网页「链上速报」用），默认 10；填 0 不查
//   其余变量（BSC_RPC、PREDICT_API_KEY 等）原样交给 update.mjs，见它开头的说明
import http from 'node:http';
import {spawn} from 'node:child_process';
import {readFile, stat, mkdir} from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';

const gzip = promisify(zlib.gzip);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const E = process.env;
const PORT = Number(E.PORT) || 8080;
const DATA = path.resolve(ROOT, E.DATA_DIR || E.RAILWAY_VOLUME_MOUNT_PATH || 'site');
const EVERY = Number(E.UPDATE_MINUTES) >= 0.1 ? Number(E.UPDATE_MINUTES) : 5;
const DEADLINE = Number(E.DEADLINE_MIN) > 0 ? Number(E.DEADLINE_MIN) : 5;
const MORE = 75;   // update.mjs 到时间上限还没扫完时的退出码
const log = m => console.log(`[server] ${m}`);
const iso = t => (t ? new Date(t).toISOString() : null);

/* ---------- 网页和数据文件 ---------- */
const HTML = 'text/html; charset=utf-8', JSONT = 'application/json; charset=utf-8', TEXT = 'text/plain; charset=utf-8';
const ROUTES = new Map([
  ['/', [ROOT, 'index.html', HTML]],
  ['/index.html', [ROOT, 'index.html', HTML]],
  ['/data.json', [DATA, 'data.json', JSONT]],
  ['/points.json', [DATA, 'points.json', JSONT]]
]);
// 文件内容和压缩结果按「大小 + 修改时间」缓存；update.mjs 换了新文件就重新读
const cache = new Map();
async function load(file) {
  const s = await stat(file);
  const key = `${s.size}-${s.mtimeMs}`;
  const old = cache.get(file);
  if (old && old.key === key) return old;
  const body = await readFile(file);
  const c = {key, etag: `W/"${s.size.toString(36)}-${Math.round(s.mtimeMs).toString(36)}"`, mod: s.mtime.toUTCString(), body,
    gz: body.length > 1024 ? await gzip(body, {level: 6}) : null};
  cache.set(file, c);
  return c;
}
function send(res, code, body, headers = {}) {
  res.writeHead(code, {'x-content-type-options': 'nosniff', 'content-type': TEXT, 'content-length': Buffer.byteLength(body), ...headers});
  res.end(body);
}
async function handle(req, res) {
  let p = '';
  try { p = new URL(req.url, 'http://localhost').pathname; } catch {}
  if (p === '/healthz') return send(res, 200, JSON.stringify(info()), {'content-type': JSONT, 'cache-control': 'no-store'});
  const r = ROUTES.get(p);
  if (!r) return send(res, 404, 'Not Found');
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method Not Allowed', {allow: 'GET, HEAD'});
  let c;
  try { c = await load(path.join(r[0], r[1])); }
  catch (e) {
    if (e.code !== 'ENOENT') log(`读取 ${r[1]} 出错：${e.message}`);
    // 第一次更新完成之前还没有数据文件：网页会自己查链
    return send(res, 404, 'Not Found', {'cache-control': 'no-store'});
  }
  const h = {'x-content-type-options': 'nosniff', 'content-type': r[2], 'cache-control': 'no-cache', etag: c.etag, 'last-modified': c.mod, vary: 'Accept-Encoding'};
  const inm = req.headers['if-none-match'];
  if (inm && inm.split(',').some(t => t.trim() === c.etag || t.trim() === '*')) { res.writeHead(304, h); return res.end(); }
  const gz = c.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const body = gz ? c.gz : c.body;
  if (gz) h['content-encoding'] = 'gzip';
  h['content-length'] = body.length;
  res.writeHead(200, h);
  res.end(req.method === 'HEAD' ? undefined : body);
}
const server = http.createServer((req, res) => {
  handle(req, res).catch(e => { log('请求出错：' + e.message); if (!res.headersSent) send(res, 500, 'Internal Server Error'); else res.destroy(); });
});
// 比平台代理的空闲超时长，避免代理复用已被关闭的连接
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

/* ---------- 定时更新 ---------- */
const startedAt = Date.now();
let child = null, timer = null, watchdog = null, nextAt = 0, last = null, lastOk = 0, runs = 0, stopping = false;
function info() {
  return {ok: true, startedAt: iso(startedAt), everyMinutes: EVERY, running: !!child, runs, nextRunAt: iso(nextAt), lastSuccessAt: iso(lastOk),
    lastRun: last && {startedAt: iso(last.start), finishedAt: iso(last.end), seconds: Math.round((last.end - last.start) / 1000), exitCode: last.code, unfinished: last.code === MORE}};
}
function schedule(ms) {
  if (stopping) return;
  clearTimeout(timer);
  nextAt = Date.now() + ms;
  timer = setTimeout(run, ms);
}
function run() {
  clearTimeout(timer); timer = null; nextAt = 0;
  if (child || stopping) return;
  const start = Date.now(), n = ++runs;
  log(`第 ${n} 次更新开始`);
  let proc;
  try {
    proc = spawn(process.execPath, [path.join(ROOT, 'backend', 'update.mjs')], {
      cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'],
      env: {...E, OUT_DIR: DATA, PREV_BASE: DATA, UPDATE_MINUTES: String(EVERY), DEADLINE_MIN: String(DEADLINE), EXIT_CODE_MORE: String(MORE)}
    });
  } catch (e) { log('无法运行 update.mjs：' + e.message); last = {start, end: Date.now(), code: -1}; return schedule(EVERY * 60000); }
  child = proc;
  // update.mjs 自己有超时；万一卡住（超过扫描时间上限 30 分钟，拉大名单也够用），就结束它
  watchdog = setTimeout(() => { log('更新超时，结束这次更新'); proc.kill('SIGTERM'); setTimeout(() => proc.kill('SIGKILL'), 5000).unref(); }, (DEADLINE + 30) * 60000);
  let ended = false;
  const done = (code, sig) => {
    if (ended) return;
    ended = true; child = null; clearTimeout(watchdog);
    const end = Date.now(), sec = Math.round((end - start) / 1000);
    last = {start, end, code: code ?? (sig ? `signal ${sig}` : -1)};
    if (code === 0 || code === MORE) lastOk = end;
    if (stopping) return;
    if (code === MORE) { log(`第 ${n} 次更新用了 ${sec} 秒，还没扫完，5 秒后接着扫`); return schedule(5000); }
    log(`第 ${n} 次更新${code === 0 ? '完成' : `失败（${last.code}）`}，用了 ${sec} 秒；${EVERY} 分钟后再更新`);
    schedule(EVERY * 60000);
  };
  proc.on('exit', done);
  proc.on('error', e => { log('update.mjs 出错：' + e.message); done(-1); });
}

/* ---------- 启动和退出 ---------- */
function stop(sig) {
  if (stopping) return;
  stopping = true;
  log(`收到 ${sig}，正在退出`);
  clearTimeout(timer);
  server.close();
  const bye = () => process.exit(0);
  if (child) { child.once('exit', bye); child.kill('SIGTERM'); setTimeout(bye, 5000).unref(); }
  else setTimeout(bye, 200).unref();
}
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
process.on('unhandledRejection', e => log('未处理的错误：' + (e && e.message || e)));

server.on('error', e => { log(`网页服务启动失败：${e.message}`); process.exit(1); });
await mkdir(DATA, {recursive: true});
server.listen(PORT, () => {
  log(`网页：http://localhost:${PORT}  数据文件夹：${DATA}  每 ${EVERY} 分钟更新一次`);
  if (!E.DATA_DIR && !E.RAILWAY_VOLUME_MOUNT_PATH && (E.RAILWAY_PROJECT_ID || E.RAILWAY_ENVIRONMENT_NAME))
    log('提示：没有挂 Volume，数据存在容器里，每次重新部署都要从头扫描。建议给这个服务加一个 Volume（挂载路径如 /data）');
  run();
});
