# skybreak-api

星际突围（SKYBREAK）云端后端：登录、云存档、成绩提交、排行榜。
跑在 Cloudflare Workers + D1 上，免费额度内运行。

## 阶段 1（当前）

- D1 数据库 `skybreak`：6 张表（`schema.sql`）
- Worker `skybreak-api`：只有 `/health` + CORS，`src/index.js`

## 部署

```bash
# 第一次：建库（返回 database_id，填进 wrangler.toml）
wrangler d1 create skybreak

# 建表
wrangler d1 execute skybreak --file=schema.sql

# 发布
wrangler deploy
```

## 接口

- `GET /health` —— 健康检查，返回 `{ ok: true }`
- 以后加：`POST /auth/send-code`、`POST /auth/verify`、`POST /auth/logout`、
  `GET /auth/me`、`GET /save`、`POST /save`、`POST /runs`、
  `GET /leaderboard?board=`

方案全文见游戏仓库目录下的 `CLOUD-PLAN.md`。
