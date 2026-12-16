// game-api —— 单后端多游戏后端（Cloudflare Workers + D1）
//
// 账号体系全游戏共用（邮箱验证码 / 游客），存档与排行榜按游戏隔离。
// 游戏注册表在 src/games.js，新增游戏只加配置。
//
// 兼容承诺：SKYBREAK 旧接口（/v1/save、/v1/runs、/v1/leaderboard?type=、
// auth 全套）请求/响应格式与通用化之前完全一致，不要改。
// 新游戏用通用接口：/v1/games/:gameId/save|scores|leaderboard。

import { GAMES, DEFAULT_GAME_ID, getGame } from "./games.js";

const SESSION_TTL_SEC = 2592000; // 30 天
const CODE_TTL_SEC = 600; // 验证码 10 分钟
const META_MAX_BYTES = 4096; // 通用成绩 meta 上限

// ---------- 基础工具 ----------

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

const uuid = () => crypto.randomUUID();

function hex(buf) {
  return [...new Uint8Array(buf)]
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");
}

async function sha(text) {
  return hex(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
}

function newToken() {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

// ISO 周键，如 "2026-W51"，周榜用。
function weekKey(d = new Date()) {
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = (x.getUTCDay() + 6) % 7;
  x.setUTCDate(x.getUTCDate() - day + 3);
  const y = x.getUTCFullYear();
  const f = new Date(Date.UTC(y, 0, 4));
  const n =
    1 + Math.round(((x - f) / 86400000 - 3 + ((f.getUTCDay() + 6) % 7)) / 7);
  return y + "-W" + String(n).padStart(2, "0");
}

const nowSec = () => Math.floor(Date.now() / 1000);

async function readBody(req) {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

// ---------- CORS：所有已注册游戏 origins 的并集 + 各自预览子域 + localhost ----------

const ALL_ORIGINS = new Set(
  Object.values(GAMES).flatMap((g) => g.origins || []),
);
const PREVIEW_PATTERNS = Object.values(GAMES)
  .map((g) => g.previewOriginPattern)
  .filter(Boolean);
const LOCALHOST_PATTERN = /^http:\/\/localhost(:\d+)?$/;

function corsHeaders(req) {
  const origin = req.headers.get("Origin");
  const headers = {
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET,POST,PUT,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization",
    "Access-Control-Max-Age": "86400",
  };
  if (
    origin &&
    (ALL_ORIGINS.has(origin) ||
      PREVIEW_PATTERNS.some((re) => re.test(origin)) ||
      LOCALHOST_PATTERN.test(origin))
  ) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

// ---------- 鉴权与限流 ----------

async function auth(req, env) {
  const h = req.headers.get("Authorization") || "";
  if (!h.startsWith("Bearer ")) return null;
  const hash = await sha(h.slice(7));
  const row = await env.DB.prepare(
    "SELECT s.token_hash,s.user_id,u.email,u.display_name,u.guest_id " +
      "FROM sessions s JOIN users u ON u.id=s.user_id " +
      "WHERE s.token_hash=? AND s.expires_at>?",
  )
    .bind(hash, nowSec())
    .first();
  return row || null;
}

// 固定窗口限流（按 scope + IP），窗口过期行顺手清掉。
async function limited(req, env, scope, max = 20, secs = 60) {
  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  const now = nowSec();
  const start = Math.floor(now / secs) * secs;
  const key = scope + ":" + ip;
  await env.DB.prepare(
    "INSERT INTO rate_limits(key,window_start,count) VALUES(?,?,1) " +
      "ON CONFLICT(key,window_start) DO UPDATE SET count=count+1",
  )
    .bind(key, start)
    .run();
  await env.DB.prepare("DELETE FROM rate_limits WHERE window_start<?")
    .bind(start)
    .run();
  const r = await env.DB.prepare(
    "SELECT count FROM rate_limits WHERE key=? AND window_start=?",
  )
    .bind(key, start)
    .first();
  return (r?.count || 0) <= max;
}

// ---------- 邮件 ----------

async function sendCodeMail(env, game, to, code) {
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + env.RESEND_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: `${game.mailFromName} <${game.mailFromAddress}>`,
        to: [to],
        subject: game.mailSubject,
        text:
          `你的${game.name}登录验证码是 ${code}，10 分钟内有效。` +
          "不是本人操作请忽略。",
      }),
    });
    if (!r.ok) console.error("[email] resend failed status=" + r.status + " to=" + to);
    return r.ok;
  } catch (e) {
    console.error(
      "[email] resend exception to=" + to + " err=" + (e?.message || String(e)),
    );
    return false;
  }
}

// auth 类接口的游戏上下文：body.game 或 ?game=，不传默认 skybreak（旧行为）。
// 传了未注册的 game 返回 null，调用方回 404 unknown_game。
function resolveGame(body, url) {
  const id = body?.game ?? url.searchParams.get("game") ?? DEFAULT_GAME_ID;
  return getGame(id);
}

// ---------- 云存档（旧表 saves 与通用表 game_saves 共用逻辑） ----------

async function getSaveRow(env, table, gameId, userId, full) {
  const cols = full ? "save_json,rev,updated_at,device_id" : "rev";
  const sql =
    table === "saves"
      ? `SELECT ${cols} FROM saves WHERE user_id=?`
      : `SELECT ${cols} FROM game_saves WHERE game_id=? AND user_id=?`;
  const stmt = env.DB.prepare(sql);
  return table === "saves"
    ? stmt.bind(userId).first()
    : stmt.bind(gameId, userId).first();
}

async function getSave(env, table, gameId, userId) {
  const r = await getSaveRow(env, table, gameId, userId, true);
  return {
    ok: true,
    save: r ? JSON.parse(r.save_json) : null,
    rev: r?.rev || 0,
    updatedAt: r?.updated_at || null,
    deviceId: r?.device_id || null,
  };
}

async function putSave(env, table, gameId, userId, body, maxBytes) {
  if (!body || typeof body.save !== "object" || body.save === null || Array.isArray(body.save)) {
    return { status: 400, data: { error: "invalid_save" } };
  }
  const encoded = JSON.stringify(body.save);
  if (encoded.length > maxBytes) {
    return { status: 413, data: { error: "save_too_large", maxBytes } };
  }
  const expected =
    Number.isInteger(body.expectedRev) && body.expectedRev >= 0
      ? body.expectedRev
      : 0;
  const device =
    typeof body.deviceId === "string" ? body.deviceId.slice(0, 80) : "unknown";
  const now = nowSec();
  const old = await getSaveRow(env, table, gameId, userId, false);

  if (!old) {
    if (expected !== 0) {
      return { status: 409, data: { error: "revision_conflict", currentRev: 0 } };
    }
    try {
      if (table === "saves") {
        await env.DB.prepare(
          "INSERT INTO saves(user_id,save_json,rev,updated_at,device_id) VALUES(?,?,1,?,?)",
        )
          .bind(userId, encoded, now, device)
          .run();
      } else {
        await env.DB.prepare(
          "INSERT INTO game_saves(game_id,user_id,save_json,rev,updated_at,device_id) VALUES(?,?,?,1,?,?)",
        )
          .bind(gameId, userId, encoded, now, device)
          .run();
      }
    } catch {
      return { status: 409, data: { error: "revision_conflict", currentRev: 1 } };
    }
    return { status: 200, data: { ok: true, rev: 1, updatedAt: now } };
  }

  if (old.rev !== expected) {
    return {
      status: 409,
      data: { error: "revision_conflict", currentRev: old.rev },
    };
  }
  const sql =
    table === "saves"
      ? "UPDATE saves SET save_json=?,rev=rev+1,updated_at=?,device_id=? WHERE user_id=? AND rev=?"
      : "UPDATE game_saves SET save_json=?,rev=rev+1,updated_at=?,device_id=? WHERE game_id=? AND user_id=? AND rev=?";
  const stmt = env.DB.prepare(sql);
  const r =
    table === "saves"
      ? await stmt.bind(encoded, now, device, userId, expected).run()
      : await stmt.bind(encoded, now, device, gameId, userId, expected).run();
  if (!r.meta?.changes) {
    return {
      status: 409,
      data: { error: "revision_conflict", currentRev: old.rev },
    };
  }
  return { status: 200, data: { ok: true, rev: expected + 1, updatedAt: now } };
}

// ---------- 主处理 ----------

export async function handleRequest(req, env) {
  const ch = corsHeaders(req);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: ch });
  const url = new URL(req.url);
  const p = url.pathname;

  try {
    // 健康检查（games 为新增字段，旧字段不变）
    if (p === "/health" && req.method === "GET") {
      return json(
        {
          ok: true,
          service: "skybreak-api",
          database: "connected",
          games: Object.keys(GAMES),
          time: new Date().toISOString(),
        },
        200,
        ch,
      );
    }

    // ----- 账号：邮箱验证码 -----
    if (p === "/v1/auth/email-code" && req.method === "POST") {
      if (!env.RESEND_API_KEY) {
        return json(
          {
            ok: false,
            error: "email_auth_not_configured",
            message: "Email delivery provider is not configured; no email was sent.",
          },
          501,
          ch,
        );
      }
      const b = await readBody(req);
      const game = resolveGame(b, url);
      if (!game) return json({ error: "unknown_game" }, 404, ch);
      const email = typeof b?.email === "string" ? b.email.trim().toLowerCase() : "";
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 120) {
        return json({ error: "invalid_email" }, 400, ch);
      }
      if (!(await limited(req, env, "email-code", 10, 3600))) {
        return json({ error: "rate_limited" }, 429, ch);
      }
      const now = nowSec();
      const old = await env.DB.prepare(
        "SELECT created_at,sent_count_today FROM email_codes WHERE email=?",
      )
        .bind(email)
        .first();
      if (old && now - old.created_at < 60) {
        return json(
          { error: "rate_limited", retryAfter: 60 - (now - old.created_at) },
          429,
          ch,
        );
      }
      const dayStart = Math.floor(now / 86400) * 86400;
      const sentToday = old && old.created_at >= dayStart ? old.sent_count_today : 0;
      if (sentToday >= 5) return json({ error: "daily_limit" }, 429, ch);
      const cbuf = new Uint32Array(1);
      crypto.getRandomValues(cbuf);
      const code = String(100000 + (cbuf[0] % 900000));
      if (!(await sendCodeMail(env, game, email, code))) {
        console.error("[email] send_failed to=" + email);
        return json({ error: "email_send_failed" }, 502, ch);
      }
      await env.DB.prepare(
        "INSERT INTO email_codes(email,code_hash,attempts,created_at,expires_at,sent_count_today) " +
          "VALUES(?,?,0,?,?,?) ON CONFLICT(email) DO UPDATE SET " +
          "code_hash=excluded.code_hash,attempts=0,created_at=excluded.created_at," +
          "expires_at=excluded.expires_at,sent_count_today=excluded.sent_count_today",
      )
        .bind(email, await sha(code), now, now + CODE_TTL_SEC, sentToday + 1)
        .run();
      return json({ ok: true, expiresIn: CODE_TTL_SEC }, 200, ch);
    }

    // ----- 账号：验证码登录（游客账号绑定邮箱也在此完成） -----
    if (p === "/v1/auth/verify" && req.method === "POST") {
      if (!(await limited(req, env, "verify", 30, 3600))) {
        return json({ error: "rate_limited" }, 429, ch);
      }
      const b = await readBody(req);
      const game = resolveGame(b, url);
      if (!game) return json({ error: "unknown_game" }, 404, ch);
      const email = typeof b?.email === "string" ? b.email.trim().toLowerCase() : "";
      const code = typeof b?.code === "string" ? b.code.trim() : "";
      if (!email || !/^\d{6}$/.test(code)) {
        return json({ error: "invalid_code" }, 400, ch);
      }
      const now = nowSec();
      const row = await env.DB.prepare(
        "SELECT code_hash,attempts,expires_at FROM email_codes WHERE email=?",
      )
        .bind(email)
        .first();
      if (!row) return json({ error: "code_not_found" }, 400, ch);
      if (now > row.expires_at) {
        await env.DB.prepare("DELETE FROM email_codes WHERE email=?").bind(email).run();
        return json({ error: "code_expired" }, 400, ch);
      }
      if (row.attempts >= 5) {
        await env.DB.prepare("DELETE FROM email_codes WHERE email=?").bind(email).run();
        return json({ error: "too_many_attempts" }, 400, ch);
      }
      if ((await sha(code)) !== row.code_hash) {
        await env.DB.prepare("UPDATE email_codes SET attempts=attempts+1 WHERE email=?")
          .bind(email)
          .run();
        return json(
          { error: "wrong_code", attemptsLeft: Math.max(0, 4 - row.attempts) },
          400,
          ch,
        );
      }
      await env.DB.prepare("DELETE FROM email_codes WHERE email=?").bind(email).run();

      const me = await auth(req, env);
      let userId, displayName;
      if (me) {
        const owner = await env.DB.prepare(
          "SELECT id,display_name FROM users WHERE email=?",
        )
          .bind(email)
          .first();
        if (owner && owner.id !== me.user_id) {
          if (me.guest_id) {
            // 游客登录已有邮箱账号：切到该账号（游客数据不合并，与旧行为一致）
            userId = owner.id;
            displayName = owner.display_name;
            await env.DB.prepare("UPDATE users SET last_seen_at=? WHERE id=?")
              .bind(now, userId)
              .run();
          } else {
            return json({ error: "email_taken" }, 409, ch);
          }
        } else {
          const prefix = email.split("@")[0].slice(0, 20) || game.guestNamePrefix;
          await env.DB.prepare(
            "UPDATE users SET email=?,guest_id=NULL,display_name=?,last_seen_at=? WHERE id=?",
          )
            .bind(email, prefix, now, me.user_id)
            .run();
          userId = me.user_id;
          displayName = prefix;
        }
      } else {
        const ex = await env.DB.prepare(
          "SELECT id,display_name FROM users WHERE email=?",
        )
          .bind(email)
          .first();
        if (ex) {
          userId = ex.id;
          displayName = ex.display_name;
          await env.DB.prepare("UPDATE users SET last_seen_at=? WHERE id=?")
            .bind(now, userId)
            .run();
        } else {
          userId = uuid();
          displayName = email.split("@")[0].slice(0, 20) || game.guestNamePrefix;
          await env.DB.prepare(
            "INSERT INTO users(id,email,guest_id,display_name,created_at,last_seen_at) VALUES(?,?,NULL,?,?,?)",
          )
            .bind(userId, email, displayName, now, now)
            .run();
        }
      }
      const raw = newToken();
      await env.DB.prepare(
        "INSERT INTO sessions(token_hash,user_id,created_at,expires_at,last_used_at) VALUES(?,?,?,?,?)",
      )
        .bind(await sha(raw), userId, now, now + SESSION_TTL_SEC, now)
        .run();
      return json(
        {
          ok: true,
          user: { id: userId, email, displayName, isGuest: false },
          token: raw,
          expiresAt: now + SESSION_TTL_SEC,
        },
        200,
        ch,
      );
    }

    // ----- 账号：游客 -----
    if (p === "/v1/guest" && req.method === "POST") {
      const b = await readBody(req);
      const game = resolveGame(b, url);
      if (!game) return json({ error: "unknown_game" }, 404, ch);
      if (!(await limited(req, env, "guest", 8, 3600))) {
        return json({ error: "rate_limited" }, 429, ch);
      }
      const now = nowSec();
      const id = uuid();
      const guest = uuid();
      const raw = newToken();
      const name = game.guestNamePrefix + "-" + guest.slice(0, 6);
      await env.DB.prepare(
        "INSERT INTO users(id,email,guest_id,display_name,created_at,last_seen_at) VALUES(?,?,?,?,?,?)",
      )
        .bind(id, "guest-" + guest, guest, name, now, now)
        .run();
      await env.DB.prepare(
        "INSERT INTO sessions(token_hash,user_id,created_at,expires_at,last_used_at) VALUES(?,?,?,?,?)",
      )
        .bind(await sha(raw), id, now, now + SESSION_TTL_SEC, now)
        .run();
      return json(
        {
          ok: true,
          user: { id, guestId: guest, displayName: name, isGuest: true },
          token: raw,
          expiresAt: now + SESSION_TTL_SEC,
        },
        201,
        ch,
      );
    }

    if (p === "/v1/me" && req.method === "GET") {
      const u = await auth(req, env);
      return u
        ? json(
            {
              ok: true,
              user: {
                id: u.user_id,
                email: u.guest_id ? null : u.email,
                displayName: u.display_name,
                isGuest: !!u.guest_id,
              },
            },
            200,
            ch,
          )
        : json({ error: "unauthorized" }, 401, ch);
    }

    if (p === "/v1/logout" && req.method === "POST") {
      const h = req.headers.get("Authorization") || "";
      if (!h.startsWith("Bearer ")) return json({ ok: true }, 200, ch);
      await env.DB.prepare("DELETE FROM sessions WHERE token_hash=?")
        .bind(await sha(h.slice(7)))
        .run();
      return json({ ok: true }, 200, ch);
    }

    if (p === "/v1/logout-all" && req.method === "POST") {
      const u = await auth(req, env);
      if (!u) return json({ error: "unauthorized" }, 401, ch);
      await env.DB.prepare("DELETE FROM sessions WHERE user_id=?")
        .bind(u.user_id)
        .run();
      return json({ ok: true }, 200, ch);
    }

    // ----- SKYBREAK 旧接口（兼容保留，勿改格式） -----
    if (p === "/v1/save" && req.method === "GET") {
      const u = await auth(req, env);
      if (!u) return json({ error: "unauthorized" }, 401, ch);
      return json(await getSave(env, "saves", null, u.user_id), 200, ch);
    }

    if (p === "/v1/save" && req.method === "PUT") {
      const u = await auth(req, env);
      if (!u) return json({ error: "unauthorized" }, 401, ch);
      const r = await putSave(
        env,
        "saves",
        null,
        u.user_id,
        await readBody(req),
        GAMES[DEFAULT_GAME_ID].saveMaxBytes ?? 20000,
      );
      return json(r.data, r.status, ch);
    }

    if (p === "/v1/runs" && req.method === "POST") {
      const u = await auth(req, env);
      if (!u) return json({ error: "unauthorized" }, 401, ch);
      if (!(await limited(req, env, "run:" + u.user_id, 30, 3600))) {
        return json({ error: "rate_limited" }, 429, ch);
      }
      const b = await readBody(req);
      if (!b || typeof b !== "object") return json({ error: "invalid_run" }, 400, ch);
      const keys = ["kills", "wave", "survivedSec", "bossKills", "scrap"];
      // 可选埋点字段，老客户端不发也能用
      const dw = b.deathWave === undefined ? b.wave : b.deathWave;
      const ups = Array.isArray(b.upgrades)
        ? b.upgrades
            .filter((x) => typeof x === "string" && x.length > 0 && x.length <= 40)
            .slice(0, 30)
        : null;
      const rv = b.revived === undefined ? 0 : b.revived;
      if (
        typeof b.runId !== "string" ||
        b.runId.length < 8 ||
        b.runId.length > 80 ||
        keys.some((k) => !Number.isSafeInteger(b[k]) || b[k] < 0) ||
        !Number.isSafeInteger(dw) ||
        dw < 0 ||
        dw > 500 ||
        dw > b.wave ||
        (rv !== 0 && rv !== 1)
      ) {
        return json({ error: "invalid_run" }, 400, ch);
      }
      if (
        b.kills > 50000 ||
        b.wave > 500 ||
        b.survivedSec > 14400 ||
        b.bossKills > 100 ||
        b.scrap > 10000000 ||
        b.kills > b.survivedSec * 8 + 100 ||
        b.bossKills > b.wave + 1 ||
        b.scrap > b.survivedSec * 500 + 10000
      ) {
        return json({ error: "implausible_run" }, 422, ch);
      }
      const now = nowSec();
      const week = weekKey();
      // verified 固定写 0 = 未验证（仅做合理性检查）
      try {
        await env.DB.prepare(
          "INSERT INTO runs(run_id,user_id,kills,wave,survived_sec,boss_kills,scrap,week,verified,created_at,death_wave,upgrades,revived) " +
            "VALUES(?,?,?,?,?,?,?,?,0,?,?,?,?)",
        )
          .bind(
            b.runId,
            u.user_id,
            b.kills,
            b.wave,
            b.survivedSec,
            b.bossKills,
            b.scrap,
            week,
            now,
            dw,
            ups ? JSON.stringify(ups) : null,
            rv,
          )
          .run();
      } catch {
        return json({ error: "duplicate_run_or_insert_failed" }, 409, ch);
      }
      return json(
        {
          ok: true,
          runId: b.runId,
          week,
          accepted: true,
          verification: "basic_sanity_checks_only",
        },
        201,
        ch,
      );
    }

    if (p === "/v1/leaderboard" && req.method === "GET") {
      if (!(await limited(req, env, "leaderboard", 60, 60))) {
        return json({ error: "rate_limited" }, 429, ch);
      }
      const type = url.searchParams.get("type") || "score";
      const limit = Math.min(
        50,
        Math.max(1, Number(url.searchParams.get("limit") || 20)),
      );
      const cols = { score: "scrap", survival: "survived_sec" };
      if (!cols[type]) return json({ error: "invalid_query" }, 400, ch);
      const col = cols[type];
      const sql =
        "SELECT r.user_id,u.display_name,r.kills,r.wave," +
        "r.survived_sec AS survivedSec,r.boss_kills AS bossKills," +
        "r.scrap AS score,r.created_at AS createdAt " +
        "FROM runs r JOIN users u ON u.id=r.user_id " +
        "WHERE r.run_id=(SELECT run_id FROM runs r2 WHERE r2.user_id=r.user_id " +
        "ORDER BY r2." + col + " DESC,r2.created_at ASC LIMIT 1) " +
        "ORDER BY r." + col + " DESC,r.created_at ASC LIMIT ?";
      const rows = await env.DB.prepare(sql).bind(limit).all();
      return json(
        { ok: true, type, period: "all", week: null, entries: rows.results || [] },
        200,
        { ...ch, "Cache-Control": "public, max-age=30" },
      );
    }

    // ----- 通用多游戏接口 -----
    const m = p.match(/^\/v1\/games\/([^/]+)\/(save|scores|leaderboard)$/);
    if (m) {
      const game = getGame(decodeURIComponent(m[1]));
      if (!game) return json({ error: "unknown_game" }, 404, ch);
      const kind = m[2];

      if (kind === "save" && req.method === "GET") {
        const u = await auth(req, env);
        if (!u) return json({ error: "unauthorized" }, 401, ch);
        return json(await getSave(env, "game_saves", game.id, u.user_id), 200, ch);
      }

      if (kind === "save" && req.method === "PUT") {
        const u = await auth(req, env);
        if (!u) return json({ error: "unauthorized" }, 401, ch);
        const r = await putSave(
          env,
          "game_saves",
          game.id,
          u.user_id,
          await readBody(req),
          game.saveMaxBytes ?? 20000,
        );
        return json(r.data, r.status, ch);
      }

      if (kind === "scores" && req.method === "POST") {
        const u = await auth(req, env);
        if (!u) return json({ error: "unauthorized" }, 401, ch);
        if (!(await limited(req, env, "score:" + u.user_id, 30, 3600))) {
          return json({ error: "rate_limited" }, 429, ch);
        }
        const b = await readBody(req);
        if (!b || typeof b !== "object" || Array.isArray(b)) {
          return json({ error: "invalid_score" }, 400, ch);
        }
        const board = typeof b.board === "string" ? b.board : "";
        if (!Object.prototype.hasOwnProperty.call(game.boards || {}, board)) {
          return json({ error: "unknown_board" }, 400, ch);
        }
        if (typeof b.score !== "number" || !Number.isFinite(b.score)) {
          return json({ error: "invalid_score" }, 400, ch);
        }
        let metaJson = null;
        if (b.meta !== undefined && b.meta !== null) {
          if (typeof b.meta !== "object" || Array.isArray(b.meta)) {
            return json({ error: "invalid_meta" }, 400, ch);
          }
          metaJson = JSON.stringify(b.meta);
          if (metaJson.length > META_MAX_BYTES) {
            return json(
              { error: "meta_too_large", maxBytes: META_MAX_BYTES },
              413,
              ch,
            );
          }
        }
        let scoreId = uuid();
        if (b.scoreId !== undefined) {
          if (
            typeof b.scoreId !== "string" ||
            b.scoreId.length < 8 ||
            b.scoreId.length > 80
          ) {
            return json({ error: "invalid_score" }, 400, ch);
          }
          scoreId = b.scoreId;
        }
        if (typeof game.validateScore === "function") {
          const verdict = game.validateScore(board, b.score, b.meta ?? null);
          if (verdict !== true) {
            const error =
              verdict && typeof verdict === "object" && verdict.error
                ? verdict.error
                : "implausible_score";
            return json({ error }, 422, ch);
          }
        }
        const now = nowSec();
        const week = weekKey();
        try {
          await env.DB.prepare(
            "INSERT INTO scores(id,game_id,user_id,board,score,meta_json,week,created_at) VALUES(?,?,?,?,?,?,?,?)",
          )
            .bind(scoreId, game.id, u.user_id, board, b.score, metaJson, week, now)
            .run();
        } catch {
          return json({ error: "duplicate_score_or_insert_failed" }, 409, ch);
        }
        return json(
          {
            ok: true,
            scoreId,
            game: game.id,
            board,
            score: b.score,
            week,
            accepted: true,
          },
          201,
          ch,
        );
      }

      if (kind === "leaderboard" && req.method === "GET") {
        if (!(await limited(req, env, "leaderboard:" + game.id, 60, 60))) {
          return json({ error: "rate_limited" }, 429, ch);
        }
        const boardNames = Object.keys(game.boards || {});
        const board = url.searchParams.get("board") || boardNames[0] || "";
        if (!Object.prototype.hasOwnProperty.call(game.boards || {}, board)) {
          return json({ error: "unknown_board" }, 400, ch);
        }
        const period = url.searchParams.get("period") || "all";
        if (period !== "all" && period !== "week") {
          return json({ error: "invalid_query" }, 400, ch);
        }
        const limit = Math.min(
          50,
          Math.max(1, Number(url.searchParams.get("limit") || 20)),
        );
        const dir = game.boards[board].order === "asc" ? "ASC" : "DESC";
        const week = period === "week" ? weekKey() : null;
        // 每用户取最佳一条（并列取最早），再整体排序
        const sql =
          "SELECT s.user_id AS userId,u.display_name AS displayName," +
          "s.score,s.meta_json AS metaJson,s.created_at AS createdAt " +
          "FROM scores s JOIN users u ON u.id=s.user_id " +
          "WHERE s.game_id=? AND s.board=? " +
          (week ? "AND s.week=? " : "") +
          "AND s.id=(SELECT id FROM scores s2 WHERE s2.game_id=s.game_id " +
          "AND s2.board=s.board AND s2.user_id=s.user_id " +
          (week ? "AND s2.week=s.week " : "") +
          "ORDER BY s2.score " + dir + ",s2.created_at ASC LIMIT 1) " +
          "ORDER BY s.score " + dir + ",s.created_at ASC LIMIT ?";
        const stmt = env.DB.prepare(sql);
        const rows = week
          ? await stmt.bind(game.id, board, week, limit).all()
          : await stmt.bind(game.id, board, limit).all();
        const entries = (rows.results || []).map((r) => ({
          userId: r.userId,
          displayName: r.displayName,
          score: r.score,
          meta: r.metaJson ? JSON.parse(r.metaJson) : null,
          createdAt: r.createdAt,
        }));
        return json(
          { ok: true, game: game.id, board, period, week, entries },
          200,
          { ...ch, "Cache-Control": "public, max-age=30" },
        );
      }

      return json({ error: "not_found" }, 404, ch);
    }

    return json({ error: "not_found" }, 404, ch);
  } catch (e) {
    return json(
      { error: "internal_error", message: "Request could not be completed." },
      500,
      ch,
    );
  }
}

export default { fetch: handleRequest };
