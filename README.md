# PREDICT S1 空投领取进度（单网页）

一个 `index.html`，打开就能用：从 BSC 链上统计发放地址的 PREDICT 发放进度，列出所有领取地址，并按每一笔到账反查 S1 积分和账号。不需要安装；也可以部署到 Railway（或用 GitHub Actions + Pages），在后台定时查好，访客打开就能看（见「部署到 Railway」）。

## 怎么用

1. 下载 `index.html`，用浏览器直接打开（Chrome、Edge、Safari、Firefox 都行），或者部署后用网址访问。
2. 页面会自动完成：读取参考交易 → 识别代币合约 → 从起始时间开始扫描发放地址的 Transfer 事件 → 读取余额并对账。
3. 数据缓存在本机浏览器里，之后再打开只增量扫描新区块；默认每分钟自动刷新一次（页面切到后台时暂停，切回来补一次），不想自动刷新可以取消勾选。
4. 查自己的地址：在页面顶部「查地址是否已领取」里粘贴一个或多个地址（换行、逗号、空格分隔都行），结果直接显示在下面：已领取的给数量、笔数、最近一笔时间和每一笔到账，没领取的也会说明。载入积分名单后还能输入用户名查账号。也可以把地址写在网址后面直接打开，比如 `index.html#q=0xAAA…,0xBBB…`。

## 部署到 Railway

一个服务做两件事：提供网页，并且每隔 5 分钟在后台查一次链上数据，存成 `data.json`（有积分来源时还有 `points.json`）。访客打开网址直接看到结果，不用自己扫链，也不用填 API Key；访客的浏览器能连上 RPC 节点时，只补查后台数据之后的最新区块，连不上也能看到后台数据。

不需要配置文件：Railway 看到 `package.json` 就按 Node 项目构建，用 `npm start`（即 `node backend/server.mjs`）启动。服务不用装任何依赖。

部署步骤：

1. Railway 新建项目 → **Deploy from GitHub repo** → 选这个仓库。分支在服务的 **Settings → Source** 里看，要是部署代码的那个分支。
2. 给服务加一个 **Volume**，挂载路径填 `/data`。数据存在 Volume 里，重新部署后接着上次的数据更新；不加的话每次重新部署都要从头扫描。
3. （可选）服务的 **Variables** 里添加：
   - `BSC_RPC`：BSC 节点地址（要支持 `eth_getLogs`），多个用空格分隔，排在默认节点前面优先使用。不填也行，默认就用 PublicNode 等免费节点（见下面「免费 BSC 节点实测」）；想更稳可以再加一个自己注册的节点。
   - `PREDICT_API_KEY`：Predict API Key，用来定时拉积分榜（每 24 小时一次）。
   - `UPDATE_MINUTES`：多久更新一次，默认 5 分钟。
4. **Settings → Networking → Public Networking → Generate Domain**，生成一个 `*.up.railway.app` 网址，打开就能用。
5. （可选）**Settings → Deploy → Healthcheck Path** 填 `/healthz`。

部署后：

- **Deploy Logs** 里能看到每次更新的日志，开头带 `[server]` 的是服务自己的记录。第一次要从起始时间扫起，时间长一些；一次最多扫 5 分钟，没扫完的 5 秒后接着扫，扫的过程中就能看到已扫到的部分。
- 打开 `https://<你的网址>/healthz` 能看到更新情况：一共更新了几次（`runs`）、上次更新的时间和结果（`lastRun`）、下次什么时候更新（`nextRunAt`）。
- 某次链上查询失败时，继续提供上一次的数据，下次再试。
- 改了代码或 `points/` 里的名单文件，推送到部署的分支，Railway 会自动重新部署。
- 日志里出现 `EACCES`（没有权限写 Volume）时，在 Variables 里加 `RAILWAY_RUN_UID=0`。
- 网址谁都能打开，`data.json`、`points.json` 也能直接下载。积分名单放上去之前想清楚。
- 只用 Railway 的话，可以在 GitHub 仓库的 **Actions** 页面停用「更新空投数据」这个工作流。不停用也没关系：没开 GitHub Pages 时它只检查一下就结束。

本地运行：`npm start`，打开 `http://localhost:8080`，数据存在 `site/` 文件夹。其余环境变量（`DISTRIBUTOR`、`START_TIME`、`DEADLINE_MIN` 等）见 `backend/server.mjs` 和 `backend/update.mjs` 开头的说明。

## 另一种方式：GitHub Actions + Pages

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

- **发放进度**：发放地址已发出的百分比、已发放和剩余数量，以及占 S1 总额 7,000 万的比例；载入积分名单后再显示「名单里多少人已收到」。浏览器标签页标题也会显示百分比
- **查地址是否已领取**：页面顶部的查询框，一次可查多个地址，也能按用户名查账号
- **复制进度文字**：一键复制一段进度摘要（截至时间、区块、已发放、剩余、领取地址数等），方便发到群里
- **累计发放曲线**（北京时间）：按每一次发放画成阶梯线；鼠标悬停、手指划过或用方向键可以看任一时间点的累计发放、占比和那一批的数量
- **统计**：领取地址（去重）、批量发放交易数、代币转账笔数、最近一笔发放（附「多久之前」），以及近 10 分钟、近 1 小时（扫描范围够长时还有近 24 小时）的发放量和新增领取地址
- **每小时发放明细**：每个整点时段的发放量（带横条）、新增领取地址和累计发放，也是曲线的数据表
- **对账**：扫描范围内「转入 − 转出 = 余额」，不一致时说明可能的原因
- **收款最多的 10 个地址**：每个地址的累计到账，以及拆开后的每一笔：对上的账号，没有名单时给按「单笔到账 ÷ 系数」推算的 S1 积分（见下面「按单笔到账反查账号」）
- **领取地址表**：地址（可一键复制）、账号（一个地址收到几个账号的空投时都列出来）、S1 积分、排名、已领取数量、次数（可展开每一笔交易和它对应的账号）、最近领取时间、到账/积分；没载入积分名单时只显示地址、数量、次数和时间几列，宽屏上显示完整地址；支持筛选地址或用户名、批量查地址、点表头排序、分页、导出 CSV（按地址一行，或按每一笔到账一行）。手机上每个地址显示成一张两三行的小卡片
- **名单中未领取**：载入积分名单后，列出名单里没对上任何一笔到账的账号

## S1 积分和用户名从哪来

链上只有地址，积分和用户名要用下面两种方式之一载入：

1. **Predict 官方 API**：在「S1 积分与用户名」里填你的 API Key（predict.fun 开发者后台或官方 Discord 申请）。默认请求 `https://api.predict.fun/v1/leaderboard`（返回字段 `rank`、`totalPoints`、`name`、`address`），按 `cursor` 自动翻页，请求头 `x-api-key`。
   - 官方文档没写这个排行榜按赛季筛选的参数。如果它返回的是当前赛季（S2）的积分，可以在「附加查询参数」里试 `season=1`，或者改用文件导入。
   - 如果提示请求被浏览器拦截（跨域 CORS），部署一个自己的转发（示例见下），把地址填到「跨域代理」，比如 `https://你的-worker.workers.dev/?url={url}`。
   - 接口限流（HTTP 429）或临时出错（5xx）时会自动等待后重试，不用从头再拉。
2. **导入名单文件**：CSV / TSV / JSON。表头用 `address`/`地址`、`name`/`用户名`、`points`/`积分`、`rank`/`排名`；没有表头时按内容自动识别。

### 按单笔到账反查账号

收款地址可以和 Predict 账号地址不同，一个收款地址也可能收到好几个账号的空投。先按地址把金额加起来再反查，就会把几个号当成一个号。所以页面按这四步做：

1. **抓链上发放记录**：发放地址转出的每一条 Transfer 事件，保留收款地址、金额、交易哈希和 logIndex，用「交易哈希 + logIndex」去重（一笔批量交易里有几十条转账）。
2. **排收款地址榜**：按收款地址累加到账，「收款最多的 10 个地址」里列出每个地址的每一笔。
3. **逐笔反推 S1 积分**：单笔到账 ÷ 系数 ≈ 这个账号的 S1 积分（PP）。默认系数 `0.05243261882452425` 对应 35% 即时领取的到账，是用已知账号的链上实发金额和官方小数积分反推的；不要用锁仓全额的系数 `0.14980748` 算这批到账。
4. **拿 S1 积分名单交叉核对**：在名单里找积分相差在容差以内的账号。只有一个候选算对上；有多个候选、或同一个账号对上了好几笔，标「待确认」（候选里正好有一个账号地址就是收款地址时算它）；找不到标「未匹配」。

设置在「S1 积分与用户名 → 按单笔到账反查账号」里：

| 项目 | 默认值 | 说明 |
| --- | --- | --- |
| 系数 | `0.05243261882452425` | 每 1 PP 即时领取到账多少 PREDICT；留空则改回按地址精确匹配 |
| 容差 | 自动 | 用已知样本校准：收款地址只收到一笔、地址本身在名单里、金额也对得上的，取 95% 样本误差的 2 倍（至少 0.02 PP）；样本不到 10 个时用 0.5 PP |
| Predict 主页链接格式 | 空 | 例如 `https://…/{address}`，`{address}` 换成账号地址，`{name}` 换成用户名；填了以后账号名会链接到主页 |

名单里自己收到一笔到账的地址，如果多数按当前系数对不上，页面会提示「系数可能不对」，并给出这些地址「到账 ÷ 积分」的中位数，可一键改用。名单如果是 S2 等其他赛季的积分，基本都会对不上。

结果只说明这笔金额和哪个账号的积分吻合，不代表收款地址属于这个账号。导出：「导出 CSV」每个收款地址一行（列出对上的所有账号）；「导出逐笔 CSV」每一笔到账一行：收款地址 → 单笔到账 → 推算积分 → 状态 → 账号 → S1 积分 → 排名 → 主页。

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
| RPC 节点 | PublicNode、dRPC、BNB 官方节点 | 自动测速、失败切换；按节点报出的上限调整每次查询的区块跨度；查不了日志的节点只用来查区块和余额；增量同步会回看最近 200 个区块，补上落后节点可能漏掉的记录 |
| 排除地址 | 空 | 转给这些地址的不算发放 |
| S1 空投总额 | 70,000,000 | 用来算「占 S1 总额」的比例 |
| 后台数据地址 | `data.json` | 后台定时生成的数据文件，网页先读它再补查最新区块；留空则只用浏览器自己查。双击本地文件打开时不读 |

公共节点不稳定、被墙或裁剪了历史日志时，换成你自己的节点（NodeReal、Ankr、QuickNode 等，需要支持跨域、`eth_getLogs`，并保留历史数据）。同步日志里能看到每个节点的情况；节点出问题导致同步失败时，「设置」会自动展开。

### 免费 BSC 节点实测（2026-12-12）

在云服务器上测了 16 个免费、不用 Key 的 BSC 节点，只有 PublicNode 能完整扫描：

| 节点 | 结果 |
| --- | --- |
| `https://bsc-rpc.publicnode.com` | 能用：`eth_getLogs` 每次最多 10,000 块，能查到 12 月 11 日以来的历史，允许跨域，40 个连续请求没有被限流。后台从 12 月 11 日 0 点扫到最新（约 26 万块）用时 20 秒左右，网页约 30 秒，结果和对账都对 |
| `https://bsc.drpc.org` | 免费版每次最多查 100 块，时常超时或限流，只适合补查最新区块 |
| `https://bsc-dataseed.bnbchain.org` | 不能查日志（limit exceeded），只用来查区块和余额 |
| Alchemy、OnFinality、MeowRPC 的公共节点 | 查日志很快就被限流 |
| ZAN、BlockPI、Ankr | 查日志要注册拿 Key |
| BlockRazor、48 Club、1RPC | 分别是每次最多 25 块、只保留最近 250 块、每次最多 50 块（1RPC 还时常返回 502） |
| LlamaRPC、OmniaTech、SubQuery | 连不上或超时 |

免费公共节点没有服务保证，限流也按来源 IP 算。想更稳，就再注册一个有免费额度的服务商，把带 Key 的地址也填进 `BSC_RPC`（空格分隔）。

## 说明

- 非官方工具。网页的数据只缓存在本机浏览器（IndexedDB、localStorage），不会上传；部署到 Railway 或开启 GitHub Pages 后，后台生成的 `data.json`、`points.json` 随网站公开。
- 数字以链上数据为准。S1 还有币安 Alpha 入账和分期发放，单看一个发放地址不代表全站的领取率。
