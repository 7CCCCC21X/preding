// Predict 积分榜：在浏览器控制台批量拉取前 N 名（默认 2 万），导出 CSV
// 导出的 CSV 可以在空投进度页「S1 积分与用户名」里导入，也可以放进仓库的 points/ 文件夹
//
// 用法：
//   1. 新开一个标签页，地址栏输入 https://api.predict.fun/v1/leaderboard 回车（显示 401 之类的报错也没关系）。
//      注意不是 predict.fun 主站：主站的安全策略不允许连接 api.predict.fun，会报
//      “violates the following Content Security Policy directive”
//   2. 在这个页面按 F12 打开控制台（Console），粘贴整段代码，回车，按提示输入你的 Predict API Key。
//      主网每个请求都要带 Key（官方文档写明，不带返回 401），Key 在 Predict 开发者后台 developers.predict.fun 申请
//   3. 跑完自动下载 CSV；控制台会列出前 10 名、积分合计，并用已知账号核对是不是 S1 积分
//   中途想停：在控制台输入 S1.stop = true，已经拉到的照样导出
(async () => {
  const N = 20000;                         // 拉前多少名
  const BASE = 'https://api.predict.fun';
  const PATH = '/v1/leaderboard';
  const EXTRA = {season: 1};               // season=1 是 S1；不带 season 返回的是当前赛季
  const CHECK = {yeon: 10024028, jjjugo: 1877660, gsadd12: 1068657};   // 已知的 S1 积分，用来核对
  if (location.origin !== new URL(BASE).origin) {
    console.error(`这段代码要在 ${BASE} 的页面里运行，你现在在 ${location.origin}。这个网站的安全策略不允许连接 ${BASE}，所以会报 “violates the following Content Security Policy”。\n请新开一个标签页，地址栏输入 ${BASE}${PATH} 回车（页面显示报错也没关系），在那个页面按 F12，再粘贴运行这段代码。`);
    return;
  }
  const input = prompt('Predict API Key（只用于这次请求，不会保存）');
  if (input === null) { console.log('已取消'); return; }
  const KEY = input.trim();
  if (!KEY && !/testnet/.test(BASE)) { console.error('没填 API Key：主网接口每个请求都要带 Key，不带会被拒（HTTP 401）。Key 在 Predict 开发者后台 https://developers.predict.fun 申请，填上再运行一次。'); return; }
  const S1 = window.S1 = {stop: false, rows: []};
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const num = v => { if (v == null || v === '') return null; const n = Number(String(v).replace(/[,\s_]/g, '')); return Number.isFinite(n) ? n : null; };
  // 返回格式不确定：data 数组、data.items、edges[].node 都认；翻页游标认 cursor / nextCursor / pageInfo.endCursor
  const pageOf = j => {
    const d = j && typeof j === 'object' && 'data' in j ? j.data : j;
    let list = Array.isArray(d) ? d : d && typeof d === 'object' ? (d.items || d.entries || d.leaderboard || d.results || d.list || d.rows || d.edges || d.data) : null;
    list = (Array.isArray(list) ? list : []).map(x => x && x.node ? x.node : x);
    let next = j?.cursor ?? j?.nextCursor ?? d?.cursor ?? d?.nextCursor ?? j?.pageInfo?.endCursor ?? d?.pageInfo?.endCursor ?? null;
    if ((j?.pageInfo?.hasNextPage ?? d?.pageInfo?.hasNextPage) === false) next = null;
    return {list, next: next == null || next === '' ? null : String(next)};
  };
  const norm = e => {
    if (!e || typeof e !== 'object') return null;
    const acc = e.account && typeof e.account === 'object' ? e.account : e.user && typeof e.user === 'object' ? e.user : {};
    const address = String(e.address || e.walletAddress || e.addr || acc.address || '').trim().toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(address)) return null;
    let p = e.totalPoints ?? e.total_points ?? e.points ?? e.point ?? e.score ?? e.pp ?? e.total ?? null;
    if (p && typeof p === 'object') p = p.total ?? p.totalPoints ?? p.points ?? null;
    const name = e.name ?? e.username ?? e.userName ?? e.displayName ?? e.display_name ?? e.nickname ?? acc.name ?? acc.username ?? '';
    return {rank: num(e.rank ?? e.position ?? e.ranking), name: String(name ?? '').trim(), address, points: num(p)};
  };

  const byAddr = new Map(), seen = new Set(), t0 = Date.now();
  let cursor = null, page = 0, first = '100', retry = 0;
  while (!S1.stop && byAddr.size < N) {
    const u = new URL(PATH, BASE);
    if (first) u.searchParams.set('first', first);
    for (const [k, v] of Object.entries(EXTRA)) u.searchParams.set(k, v);
    if (cursor) u.searchParams.set('after', cursor);
    let r;
    try { r = await fetch(u, {headers: KEY ? {'x-api-key': KEY} : {}}); }
    catch (e) {
      if (page && ++retry <= 4) { console.warn(`网络出错，${2 ** retry} 秒后重试`); await sleep(1000 * 2 ** retry); continue; }
      console.error(`请求失败（${e.message}）。请在 ${BASE} 的页面里运行这段代码，同一个网站不受跨域限制。`); break;
    }
    if (r.status === 429 || r.status >= 500) {
      if (++retry > 8) { console.error(`HTTP ${r.status}，重试 8 次仍失败，先导出已拉到的`); break; }
      const ra = parseFloat(r.headers.get('retry-after')), ms = ra > 0 ? Math.min(60, ra) * 1000 : Math.min(30000, 1000 * 2 ** retry);
      console.warn(`${r.status === 429 ? '被限流' : '接口出错'}（HTTP ${r.status}），${Math.round(ms / 1000)} 秒后重试`);
      await sleep(ms); continue;
    }
    retry = 0;
    const text = await r.text();
    if ((r.status === 400 || r.status === 422) && first && !page) { first = ''; console.warn('接口不接受 first=100，改用默认每页条数'); continue; }
    if (r.status === 401 || r.status === 403) { console.error(`HTTP ${r.status}：${KEY ? 'API Key 不对或没有权限' : '这个接口不填 API Key 不让查，需要填 Key 再运行一次'}。${text.slice(0, 160)}`); break; }
    if (!r.ok) { console.error(`HTTP ${r.status}：${text.slice(0, 200)}`); break; }
    let j; try { j = JSON.parse(text); } catch { console.error('返回的不是 JSON：' + text.slice(0, 200)); break; }
    if (j && j.success === false) { console.error('接口返回失败：' + (j.message || j.error || text.slice(0, 200))); break; }
    const {list, next} = pageOf(j);
    for (const e of list) { const x = norm(e); if (x && !byAddr.has(x.address)) byAddr.set(x.address, x); }
    page++;
    if (page % 10 === 0 || !next) console.log(`已拉取 ${page} 页，${byAddr.size.toLocaleString()} 条，用时 ${Math.round((Date.now() - t0) / 1000)} 秒`);
    if (!next || !list.length || seen.has(next)) break;
    seen.add(next); cursor = next;
    await sleep(300);
  }

  const rows = S1.rows = [...byAddr.values()].sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || (b.points ?? 0) - (a.points ?? 0)).slice(0, N);
  if (!rows.length) { console.error('没有拿到任何记录'); return; }
  const sum = rows.reduce((s, x) => s + (x.points || 0), 0), f = (x, d = 2) => x.toLocaleString('en-US', {maximumFractionDigits: d});
  console.table(rows.slice(0, 10));
  console.log(`共 ${f(rows.length)} 条（排名 ${rows[0].rank ?? '?'} – ${rows[rows.length - 1].rank ?? '?'}），积分合计 ${f(sum)} PP；按锁仓全额系数 × 0.14980748 ≈ ${f(sum * 0.14980748, 0)} 枚（S1 总额 7,000 万）`);
  // 核对：已知账号的积分对得上，拉到的就是 S1 积分
  const ck = Object.entries(CHECK).map(([name, want]) => {
    const x = rows.find(r => r.name.toLowerCase() === name.toLowerCase());
    return {用户名: name, S1积分: want, 拉到的积分: x ? x.points : '不在结果里', 对上: x && Math.abs(x.points - want) <= 1 ? '✓' : '✗'};
  });
  console.table(ck);
  if (ck.some(c => c.对上 !== '✓')) console.warn('已知账号的积分对不上：拉到的可能不是 S1 积分。确认上面 EXTRA 是 {season: 1}（不带 season 返回的是当前赛季）。');
  else console.log('已知账号的积分都对上了：是 S1 积分 ✓');
  // 导出 CSV：表头 rank,name,address,points；以 = + - @ 开头的用户名前面加 '，防止 Excel 当成公式
  const cell = v => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const save = (text, name, type) => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], {type})); a.download = name; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 3000); };
  save('﻿' + ['rank,name,address,points', ...rows.map(x => [x.rank ?? '', cell(x.name), x.address, x.points ?? ''].join(','))].join('\r\n'), `predict-s1-top${rows.length}.csv`, 'text/csv;charset=utf-8');
  S1.saveJSON = () => save(JSON.stringify(rows), `predict-s1-top${rows.length}.json`, 'application/json');
  console.log(`已下载 predict-s1-top${rows.length}.csv。要 JSON：输入 S1.saveJSON()；数据也在 S1.rows 里。`);
})();
