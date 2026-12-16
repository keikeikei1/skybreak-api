# skybreak-api（单后端多游戏）

一个 Cloudflare Worker + 一个 D1 数据库，服务所有小游戏：
账号全游戏共用（邮箱验证码 / 游客登录），云存档与排行榜按游戏隔离。
免费额度内运行。线上地址：https://skybreak-api.wmbxyt.workers.dev

SKYBREAK（星际突围）是第一个接入的游戏，它的旧接口保持完全兼容；
新游戏用通用接口，接入只需在 `src/games.js` 加一项配置。

## 架构

```
src/games.js    游戏注册表（域名、文案、榜单、校验）—— 新增游戏只改这里
src/index.js    Worker 主逻辑（账号、存档、成绩、排行榜、限流、CORS）
schema.sql      D1 全部表结构（与线上同步）
migrations/     增量迁移 SQL（只做加法）
test/           本地单元测试（mock D1）
```

数据表：`users` / `sessions` / `email_codes` / `rate_limits`（账号共用）、
`saves` / `runs`（SKYBREAK 旧表）、`game_saves` / `scores`（通用表）。

## 接口

### 账号（全游戏共用）

| 接口 | 说明 |
|---|---|
| `POST /v1/guest` | 游客账号，返回 token。body 可带 `{game}` 决定昵称前缀 |
| `POST /v1/auth/email-code` | 发邮箱验证码。body `{email, game?}`，game 决定邮件文案 |
| `POST /v1/auth/verify` | 验证码登录（带游客 token 调用 = 游客绑邮箱）。body `{email, code, game?}` |
| `GET /v1/me` | 当前用户 |
| `POST /v1/logout` / `POST /v1/logout-all` | 登出本会话 / 全部会话 |

不传 `game` 默认 `skybreak`；传未注册的 game 返回 `404 {error:"unknown_game"}`。
登录后请求带 `Authorization: Bearer <token>`，token 有效期 30 天。

### 通用接口（新游戏用这个）

| 接口 | 说明 |
|---|---|
| `GET /v1/games/:gameId/save` | 读云存档，返回 `{save, rev, updatedAt, deviceId}` |
| `PUT /v1/games/:gameId/save` | 写云存档，body `{save, expectedRev, deviceId}`，rev 乐观锁，冲突 409 |
| `POST /v1/games/:gameId/scores` | 提交成绩，body `{board, score, meta?, scoreId?}` |
| `GET /v1/games/:gameId/leaderboard?board=&period=all\|week&limit=` | 排行榜，每用户取最佳一条 |
| `GET /health` | 健康检查，含已注册 `games` 列表 |

- `board` 必须在该游戏配置里声明；`order:"desc"` 分高者胜，`"asc"` 分低者胜（竞速）。
- `score` 为有限数字；`meta` 为可选 JSON 对象（≤4KB），原样存、排行榜原样返回。
- `scoreId` 可选，客户端生成可防重复提交（重复返回 409）。
- 存档大小上限由游戏配置 `saveMaxBytes` 决定（默认 20KB）。

### SKYBREAK 旧接口（兼容保留，勿改）

`GET/PUT /v1/save`、`POST /v1/runs`、`GET /v1/leaderboard?type=score|survival`
走旧表 `saves`/`runs`，格式与通用化之前一致。

## 新增一个游戏

1. 在 `src/games.js` 的 `GAMES` 里加一项（文件里有注释示例）：
   id、name、origins（正式域名）、previewOriginPattern、昵称前缀、
   邮件发件名/主题、boards 榜单定义、可选 validateScore 校验。
2. 重新部署 Worker（见下）。CORS 会自动放行新游戏域名。
3. 前端调用示例：

```js
const API = "https://skybreak-api.wmbxyt.workers.dev";
const GAME = "mygame";

// 游客登录（或邮箱验证码登录，账号与其它游戏互通）
const { token } = await (await fetch(API + "/v1/guest", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ game: GAME }),
})).json();
const auth = { Authorization: "Bearer " + token, "Content-Type": "application/json" };

// 云存档
const cur = await (await fetch(`${API}/v1/games/${GAME}/save`, { headers: auth })).json();
await fetch(`${API}/v1/games/${GAME}/save`, {
  method: "PUT", headers: auth,
  body: JSON.stringify({ save: { level: 3 }, expectedRev: cur.rev, deviceId: "web" }),
});

// 提交成绩 + 看榜
await fetch(`${API}/v1/games/${GAME}/scores`, {
  method: "POST", headers: auth,
  body: JSON.stringify({ board: "score", score: 12345, meta: { map: "forest" } }),
});
const board = await (await fetch(
  `${API}/v1/games/${GAME}/leaderboard?board=score&period=week`,
)).json();
```

## 测试

```bash
node --check src/index.js && node --check src/games.js
node --test "test/*.test.mjs"
```

## 部署与迁移

前置：D1 数据库 `skybreak` 已建，绑定名 `DB`（见 `wrangler.toml`）；
Worker secret `RESEND_API_KEY` 已设置（验证码邮件用，代码里没有密钥）。

```bash
# 增量迁移（加表，只做加法，可重复执行）
wrangler d1 execute skybreak --remote --file=migrations/0001_multi_game.sql

# 发布 Worker（wrangler 会保留已有 secret）
wrangler deploy
```

没有 wrangler 时可用 Cloudflare API 直接上传：`PUT
/accounts/<account_id>/workers/scripts/skybreak-api`，multipart 含
`metadata`（main_module、compatibility_date、d1 绑定、
`keep_bindings:["secret_text"]` 保留 secret）+ `index.js` / `games.js`
两个模块。部署后验证 `/health`、旧排行榜、通用接口未知游戏 404。

## 安全与限流

- token、验证码只存 SHA-256 哈希；验证码 10 分钟有效、错 5 次作废、
  每邮箱每天最多发 5 封、60 秒内不重发。
- 限流：游客 8/小时/IP、发码 10/小时/IP、验码 30/小时/IP、
  成绩 30/小时/用户、排行榜 60/分钟/IP。
- 成绩只做合理性校验（各游戏 `validateScore`），不是防作弊系统；
  客户端上报的分数可被伪造，排行榜定位是休闲用途。
