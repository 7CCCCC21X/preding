# PREDICT S1 空投领取进度（单网页）

一个 `index.html`，打开就能用：从 BSC 链上统计发放地址的 PREDICT 发放进度，列出所有领取地址，并按地址匹配 S1 积分和用户名。不需要安装；也可以让 GitHub 在后台定时查好，访客打开就能看（见「后台自动更新」）。

## 怎么用

1. 下载 `index.html`，用浏览器直接打开（Chrome、Edge、Safari、Firefox 都行），或者开启 GitHub Pages 后用网址访问。
2. 页面会自动完成：读取参考交易 → 识别代币合约 → 从起始时间开始扫描发放地址的 Transfer 事件 → 读取余额并对账。
3. 数据缓存在本机浏览器里，之后再打开只增量扫描新区块；勾选「每分钟自动刷新」可以一直盯着进度（页面切到后台时暂停，切回来补一次）。
4. 查自己的地址：在领取地址表的搜索框里粘贴一个或多个地址（换行、逗号、空格分隔都行），没领取的也会列出来。也可以把地址写在网址后面直接打开，比如 `index.html#q=0xAAA…,0xBBB…`。

## 后台自动更新（GitHub Actions + Pages）

让 GitHub 大约每 10 分钟自动查一次链上数据，存成 `data.json`（有积分来源时还有 `points.json`），和网页一起发布到 GitHub Pages。访客打开页面直接看到结果，不用自己扫链，也不用填 API Key；访客的浏览器能连上 RPC 节点时，只补查后台数据之后的最新区块，连不上也能看到后台数据。

开启步骤：

1. 仓库 **Settings → Pages → Build and deployment → Source** 选 **GitHub Actions**。
2. （可选）**Settings → Secrets and variables → Actions → New repository secret**：
   - `BSC_RPC`：自己的 BSC 节点地址（要支持 `eth_getLogs`），多个用空格分隔。公共节点可能限流 GitHub 的服务器，自己的节点更稳。
   - `PREDICT_API_KEY`：Predict API Key，用来定时拉积分榜（每 24 小时一次）。
3. **Actions → 更新空投数据 → Run workflow** 手动跑第一次。第一次要从起始时间扫起，时间长一些；一次最多扫 15 分钟，没扫完下次接着扫。之后按计划自动运行。
4. 访问 `https://<用户名>.github.io/<仓库名>/`。

积分名单也可以用文件：把 CSV / JSON 放进仓库的 `points/` 文件夹，推送后自动发布（见 `points/README.md`）。

说明：

- 每次运行的统计摘要和日志在 Actions 页面里看。某次链上查询失败时，继续发布上一次的数据。
- 后台用的发放地址、参考交易、起始时间取自 `index.html` 里的默认设置，改网页一处就行。访客没在「设置」里改过这几项时，网页自动跟随后台数据。
- `data.json`、`points.json` 任何人都能下载。积分名单放上去之前想清楚。
- GitHub 的定时任务会推迟，繁忙时可能隔 20～30 分钟才跑一次。公开仓库 60 天没有提交时，GitHub 会自动停用定时任务，到 Actions 页面重新启用即可。公开仓库用 Actions 不收费。
- 本地也能运行：`node backend/update.mjs`（Node 18+，不用装依赖），结果在 `site/` 文件夹。

## 页面上有什么

- **发放进度**：已发放 / 地址总额（已发放 + 剩余），以及占 S1 总额 7,000 万的比例；载入积分名单后再显示「名单里多少人已收到」。浏览器标签页标题也会显示百分比
- **复制进度文字**：一键复制一段进度摘要（截至时间、区块、已发放、剩余、领取地址数等），方便发到群里
- **累计发放曲线**（北京时间）：鼠标悬停、手指划过或用方向键可以看任一时间点的累计发放、占比和那一批的数量
- **统计**：累计发放、地址剩余、领取地址（去重）、批量发放交易数、代币转账笔数、最近一笔发放（附「多久之前」）
- **近期动态**：近 10 分钟、近 1 小时（扫描范围够长时还有近 24 小时）的发放量和新增领取地址
- **每小时发放明细**：每个整点时段的发放量、新增领取地址和累计发放，也是曲线的数据表
- **对账**：扫描范围内「转入 − 转出 = 余额」，不一致时说明可能的原因
- **领取地址表**：地址（可一键复制）、用户名、S1 积分、排名、已领取数量、次数（可展开每一笔交易）、最近领取时间、到账/积分；支持搜索、批量查地址、点表头排序、分页、导出 CSV
- **名单中未领取**：载入积分名单后，列出名单里还没收到发放的地址

## S1 积分和用户名从哪来

链上只有地址，积分和用户名要用下面两种方式之一载入：

1. **Predict 官方 API**：在「S1 积分与用户名」里填你的 API Key（predict.fun 开发者后台或官方 Discord 申请）。默认请求 `https://api.predict.fun/v1/leaderboard`（返回字段 `rank`、`totalPoints`、`name`、`address`），按 `cursor` 自动翻页，请求头 `x-api-key`。
   - 官方文档没写这个排行榜按赛季筛选的参数。如果它返回的是当前赛季（S2）的积分，可以在「附加查询参数」里试 `season=1`，或者改用文件导入。
   - 如果提示请求被浏览器拦截（跨域 CORS），部署一个自己的转发（示例见下），把地址填到「跨域代理」，比如 `https://你的-worker.workers.dev/?url={url}`。
   - 接口限流（HTTP 429）或临时出错（5xx）时会自动等待后重试，不用从头再拉。
2. **导入名单文件**：CSV / TSV / JSON。表头用 `address`/`地址`、`name`/`用户名`、`points`/`积分`、`rank`/`排名`；没有表头时按内容自动识别。

匹配规则：按地址精确匹配（不区分大小写）。如果领取空投的地址和 Predict 账户地址不是同一个，就匹配不上。

### 跨域转发示例（Cloudflare Worker，只转发到 api.predict.fun）

```js
export default {
  async fetch(req) {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'x-api-key',
      'Access-Control-Allow-Methods': 'GET, OPTIONS'
    };
    if (req.method === 'OPTIONS') return new Response(null, {headers: cors});
    const target = new URL(req.url).searchParams.get('url') || '';
    if (!target.startsWith('https://api.predict.fun/')) return new Response('forbidden', {status: 403, headers: cors});
    const r = await fetch(target, {headers: {'x-api-key': req.headers.get('x-api-key') || ''}});
    return new Response(r.body, {status: r.status, headers: {...cors, 'content-type': r.headers.get('content-type') || 'application/json'}});
  }
};
```

API Key 会经过这个转发，所以只用你自己部署的。

## 设置（页面底部）

| 项目 | 默认值 | 说明 |
| --- | --- | --- |
| 发放地址 | `0xe663b1071841c6997b9A4Ecaeb6BF16df0a22E44` | 可以填多个，逗号或换行分隔 |
| 参考交易 | `0x00bc6f8b…6c9b` | 用来自动识别代币合约，也可以直接填代币合约 |
| 扫描起始时间 | 2026-12-11 00:00（北京时间） | 早于 TGE；也可以直接填起始区块 |
| RPC 节点 | 几个公共 BSC 节点 | 自动测速、失败切换、自动调整每次查询的区块跨度；增量同步会回看最近 200 个区块，补上落后节点可能漏掉的记录 |
| 排除地址 | 空 | 转给这些地址的不算发放 |
| S1 空投总额 | 70,000,000 | 用来算「占 S1 总额」的比例 |
| 后台数据地址 | `data.json` | 后台定时生成的数据文件，网页先读它再补查最新区块；留空则只用浏览器自己查。双击本地文件打开时不读 |

公共节点不稳定、被墙或裁剪了历史日志时，换成你自己的节点（NodeReal、Ankr、QuickNode 等，需要支持跨域、`eth_getLogs`，并保留历史数据）。同步日志里能看到每个节点的情况；节点出问题导致同步失败时，「设置」会自动展开。

## 说明

- 非官方工具。网页的数据只缓存在本机浏览器（IndexedDB、localStorage），不会上传；开启后台更新后，后台生成的 `data.json`、`points.json` 随网站公开。
- 数字以链上数据为准。S1 还有币安 Alpha 入账和分期发放，单看一个发放地址不代表全站的领取率。
