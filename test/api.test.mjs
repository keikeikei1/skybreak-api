// 本地单元测试：mock D1，跑通旧接口兼容路径与通用多游戏接口。
// 运行：node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { handleRequest } from "../src/index.js";
import { GAMES } from "../src/games.js";

// 注册一个测试游戏（asc 榜：竞速计时越小越好）
GAMES.testgame = {
  id: "testgame",
  name: "测试游戏",
  origins: ["https://test.example.com"],
  guestNamePrefix: "Tester",
  mailFromName: "测试游戏",
  mailFromAddress: "noreply@126777.xyz",
  mailSubject: "测试游戏登录验证码",
  saveMaxBytes: 20000,
  boards: { time: { order: "asc" }, score: { order: "desc" } },
};

const sha256 = (s) => createHash("sha256").update(s).digest("hex");

// ---------- mock D1 ----------
function mockDB() {
  const t = {
    users: [],
    sessions: [],
    email_codes: new Map(),
    saves: new Map(),
    game_saves: new Map(),
    runs: [],
    scores: [],
    rate_limits: new Map(),
  };
  const dup = () => {
    throw new Error("UNIQUE constraint failed");
  };

  function exec(sql, a) {
    const s = sql.replace(/\s+/g, " ");
    // 鉴权
    if (s.includes("FROM sessions s JOIN users")) {
      const sess = t.sessions.find((x) => x.token_hash === a[0] && x.expires_at > a[1]);
      if (!sess) return { first: null };
      const u = t.users.find((x) => x.id === sess.user_id);
      return {
        first: {
          token_hash: sess.token_hash,
          user_id: u.id,
          email: u.email,
          display_name: u.display_name,
          guest_id: u.guest_id,
        },
      };
    }
    // 限流
    if (s.startsWith("INSERT INTO rate_limits")) {
      const k = a[0] + "|" + a[1];
      t.rate_limits.set(k, (t.rate_limits.get(k) || 0) + 1);
      return { run: { meta: { changes: 1 } } };
    }
    if (s.startsWith("DELETE FROM rate_limits")) {
      for (const k of [...t.rate_limits.keys()])
        if (Number(k.split("|")[1]) < a[0]) t.rate_limits.delete(k);
      return { run: { meta: { changes: 0 } } };
    }
    if (s.includes("FROM rate_limits")) {
      const c = t.rate_limits.get(a[0] + "|" + a[1]);
      return { first: c ? { count: c } : null };
    }
    // 验证码
    if (s.includes("FROM email_codes")) return { first: t.email_codes.get(a[0]) || null };
    if (s.startsWith("INSERT INTO email_codes")) {
      t.email_codes.set(a[0], {
        email: a[0], code_hash: a[1], attempts: 0,
        created_at: a[2], expires_at: a[3], sent_count_today: a[4],
      });
      return { run: { meta: { changes: 1 } } };
    }
    if (s.startsWith("DELETE FROM email_codes")) {
      t.email_codes.delete(a[0]);
      return { run: { meta: { changes: 1 } } };
    }
    if (s.startsWith("UPDATE email_codes")) {
      const r = t.email_codes.get(a[0]);
      if (r) r.attempts += 1;
      return { run: { meta: { changes: 1 } } };
    }
    // 用户
    if (s.includes("FROM users WHERE email=?")) {
      const u = t.users.find((x) => x.email === a[0]);
      return { first: u ? { id: u.id, display_name: u.display_name } : null };
    }
    if (s.startsWith("INSERT INTO users")) {
      if (t.users.some((x) => x.email === a[1])) dup();
      const hasGuest = s.includes("VALUES(?,?,?,?,?,?)");
      t.users.push({
        id: a[0], email: a[1],
        guest_id: hasGuest ? a[2] : null,
        display_name: hasGuest ? a[3] : a[2],
        created_at: hasGuest ? a[4] : a[3],
        last_seen_at: hasGuest ? a[5] : a[4],
      });
      return { run: { meta: { changes: 1 } } };
    }
    if (s.startsWith("UPDATE users SET email=?")) {
      const u = t.users.find((x) => x.id === a[3]);
      Object.assign(u, { email: a[0], guest_id: null, display_name: a[1], last_seen_at: a[2] });
      return { run: { meta: { changes: 1 } } };
    }
    if (s.startsWith("UPDATE users SET last_seen_at=?")) {
      const u = t.users.find((x) => x.id === a[1]);
      if (u) u.last_seen_at = a[0];
      return { run: { meta: { changes: 1 } } };
    }
    // 会话
    if (s.startsWith("INSERT INTO sessions")) {
      t.sessions.push({ token_hash: a[0], user_id: a[1], created_at: a[2], expires_at: a[3], last_used_at: a[4] });
      return { run: { meta: { changes: 1 } } };
    }
    if (s.startsWith("DELETE FROM sessions WHERE token_hash=?")) {
      t.sessions = t.sessions.filter((x) => x.token_hash !== a[0]);
      return { run: { meta: { changes: 1 } } };
    }
    if (s.startsWith("DELETE FROM sessions WHERE user_id=?")) {
      t.sessions = t.sessions.filter((x) => x.user_id !== a[0]);
      return { run: { meta: { changes: 1 } } };
    }
    // 旧存档 saves
    if (s.includes("FROM saves WHERE")) return { first: t.saves.get(a[0]) || null };
    if (s.startsWith("INSERT INTO saves")) {
      if (t.saves.has(a[0])) dup();
      t.saves.set(a[0], { save_json: a[1], rev: 1, updated_at: a[2], device_id: a[3] });
      return { run: { meta: { changes: 1 } } };
    }
    if (s.startsWith("UPDATE saves")) {
      const r = t.saves.get(a[3]);
      if (!r || r.rev !== a[4]) return { run: { meta: { changes: 0 } } };
      Object.assign(r, { save_json: a[0], rev: r.rev + 1, updated_at: a[1], device_id: a[2] });
      return { run: { meta: { changes: 1 } } };
    }
    // 通用存档 game_saves
    if (s.includes("FROM game_saves WHERE")) {
      return { first: t.game_saves.get(a[0] + "|" + a[1]) || null };
    }
    if (s.startsWith("INSERT INTO game_saves")) {
      const k = a[0] + "|" + a[1];
      if (t.game_saves.has(k)) dup();
      t.game_saves.set(k, { save_json: a[2], rev: 1, updated_at: a[3], device_id: a[4] });
      return { run: { meta: { changes: 1 } } };
    }
    if (s.startsWith("UPDATE game_saves")) {
      const r = t.game_saves.get(a[3] + "|" + a[4]);
      if (!r || r.rev !== a[5]) return { run: { meta: { changes: 0 } } };
      Object.assign(r, { save_json: a[0], rev: r.rev + 1, updated_at: a[1], device_id: a[2] });
      return { run: { meta: { changes: 1 } } };
    }
    // 旧成绩 runs
    if (s.startsWith("INSERT INTO runs")) {
      if (t.runs.some((x) => x.run_id === a[0])) dup();
      t.runs.push({
        run_id: a[0], user_id: a[1], kills: a[2], wave: a[3],
        survived_sec: a[4], boss_kills: a[5], scrap: a[6], week: a[7],
        created_at: a[8], death_wave: a[9], upgrades: a[10], revived: a[11],
      });
      return { run: { meta: { changes: 1 } } };
    }
    if (s.includes("FROM runs r JOIN")) {
      const col = s.includes("ORDER BY r2.survived_sec") ? "survived_sec" : "scrap";
      const best = new Map();
      for (const r of t.runs) {
        const cur = best.get(r.user_id);
        if (!cur || r[col] > cur[col] || (r[col] === cur[col] && r.created_at < cur.created_at))
          best.set(r.user_id, r);
      }
      const rows = [...best.values()]
        .sort((x, y) => y[col] - x[col] || x.created_at - y.created_at)
        .slice(0, a[0])
        .map((r) => ({
          user_id: r.user_id,
          display_name: t.users.find((u) => u.id === r.user_id)?.display_name,
          kills: r.kills, wave: r.wave, survivedSec: r.survived_sec,
          bossKills: r.boss_kills, score: r.scrap, createdAt: r.created_at,
        }));
      return { all: { results: rows } };
    }
    // 通用成绩 scores
    if (s.startsWith("INSERT INTO scores")) {
      if (t.scores.some((x) => x.id === a[0])) dup();
      t.scores.push({
        id: a[0], game_id: a[1], user_id: a[2], board: a[3],
        score: a[4], meta_json: a[5], week: a[6], created_at: a[7],
      });
      return { run: { meta: { changes: 1 } } };
    }
    if (s.includes("FROM scores s JOIN")) {
      const asc = s.includes("ORDER BY s.score ASC");
      const [gameId, board] = a;
      const week = a.length === 4 ? a[2] : null;
      const limit = a[a.length - 1];
      let pool = t.scores.filter(
        (x) => x.game_id === gameId && x.board === board && (!week || x.week === week),
      );
      const best = new Map();
      for (const r of pool) {
        const cur = best.get(r.user_id);
        const better = asc ? r.score < cur?.score : r.score > cur?.score;
        if (!cur || better || (r.score === cur.score && r.created_at < cur.created_at))
          best.set(r.user_id, r);
      }
      const rows = [...best.values()]
        .sort((x, y) => (asc ? x.score - y.score : y.score - x.score) || x.created_at - y.created_at)
        .slice(0, limit)
        .map((r) => ({
          userId: r.user_id,
          displayName: t.users.find((u) => u.id === r.user_id)?.display_name,
          score: r.score, metaJson: r.meta_json, createdAt: r.created_at,
        }));
      return { all: { results: rows } };
    }
    throw new Error("mock 未覆盖的 SQL: " + s);
  }

  return {
    tables: t,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            first: async () => exec(sql, args).first ?? null,
            all: async () => exec(sql, args).all,
            run: async () => exec(sql, args).run,
          };
        },
      };
    },
  };
}

function makeEnv() {
  return { DB: mockDB(), RESEND_API_KEY: "test-key" };
}

async function call(env, method, path, { body, token, origin } = {}) {
  const headers = { "CF-Connecting-IP": "1.2.3.4" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = "Bearer " + token;
  if (origin) headers.Origin = origin;
  const req = new Request("https://api.example.com" + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await handleRequest(req, env);
  const text = await res.text();
  return { status: res.status, headers: res.headers, data: text ? JSON.parse(text) : null };
}

async function guest(env, game) {
  const r = await call(env, "POST", "/v1/guest", { body: game ? { game } : {} });
  assert.equal(r.status, 201);
  return r.data;
}

// ---------- 测试 ----------

test("health 含 games 且旧字段不变", async () => {
  const env = makeEnv();
  const r = await call(env, "GET", "/health");
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.service, "skybreak-api");
  assert.equal(r.data.database, "connected");
  assert.ok(r.data.games.includes("skybreak"));
});

test("CORS 放行已注册 origin 与预览子域，拒绝陌生 origin", async () => {
  const env = makeEnv();
  let r = await call(env, "GET", "/health", { origin: "https://wmbxyt.cc.cd" });
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), "https://wmbxyt.cc.cd");
  r = await call(env, "GET", "/health", { origin: "https://abc123.wmbxyt-game.pages.dev" });
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), "https://abc123.wmbxyt-game.pages.dev");
  r = await call(env, "GET", "/health", { origin: "https://evil.example.com" });
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), null);
});

test("游客默认 Pilot 前缀，指定 game 用该游戏前缀，未知 game 404", async () => {
  const env = makeEnv();
  const g1 = await guest(env);
  assert.match(g1.user.displayName, /^Pilot-/);
  assert.equal(g1.user.isGuest, true);
  const g2 = await guest(env, "testgame");
  assert.match(g2.user.displayName, /^Tester-/);
  const r = await call(env, "POST", "/v1/guest", { body: { game: "nope" } });
  assert.equal(r.status, 404);
  assert.equal(r.data.error, "unknown_game");
});

test("邮箱验证码全流程（mock Resend），文案按游戏", async () => {
  const env = makeEnv();
  let sent = null;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    sent = JSON.parse(opts.body);
    return { ok: true, status: 200 };
  };
  try {
    let r = await call(env, "POST", "/v1/auth/email-code", {
      body: { email: "a@b.com", game: "testgame" },
    });
    assert.equal(r.status, 200);
    assert.equal(sent.subject, "测试游戏登录验证码");
    const code = sent.text.match(/\d{6}/)[0];
    r = await call(env, "POST", "/v1/auth/verify", {
      body: { email: "a@b.com", code: "000000" === code ? "111111" : "000000" },
    });
    assert.equal(r.data.error, "wrong_code");
    r = await call(env, "POST", "/v1/auth/verify", {
      body: { email: "a@b.com", code },
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.user.email, "a@b.com");
    assert.ok(r.data.token);
    const me = await call(env, "GET", "/v1/me", { token: r.data.token });
    assert.equal(me.data.user.displayName, "a");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("未授权访问受保护接口返回 401", async () => {
  const env = makeEnv();
  for (const [m, p] of [
    ["GET", "/v1/me"],
    ["GET", "/v1/save"],
    ["PUT", "/v1/save"],
    ["POST", "/v1/runs"],
    ["GET", "/v1/games/skybreak/save"],
    ["POST", "/v1/games/skybreak/scores"],
  ]) {
    const r = await call(env, m, p, { body: m === "GET" ? undefined : {} });
    assert.equal(r.status, 401, `${m} ${p}`);
    assert.equal(r.data.error, "unauthorized");
  }
});

test("旧存档 rev 乐观锁语义不变", async () => {
  const env = makeEnv();
  const { token } = await guest(env);
  let r = await call(env, "GET", "/v1/save", { token });
  assert.deepEqual(
    { save: r.data.save, rev: r.data.rev },
    { save: null, rev: 0 },
  );
  r = await call(env, "PUT", "/v1/save", {
    token, body: { save: { gold: 5 }, expectedRev: 0, deviceId: "d1" },
  });
  assert.equal(r.data.rev, 1);
  r = await call(env, "PUT", "/v1/save", {
    token, body: { save: { gold: 6 }, expectedRev: 0 },
  });
  assert.equal(r.status, 409);
  assert.equal(r.data.error, "revision_conflict");
  assert.equal(r.data.currentRev, 1);
  r = await call(env, "PUT", "/v1/save", {
    token, body: { save: { gold: 6 }, expectedRev: 1 },
  });
  assert.equal(r.data.rev, 2);
  r = await call(env, "GET", "/v1/save", { token });
  assert.equal(r.data.save.gold, 6);
});

test("旧 runs 提交 + 旧排行榜格式不变", async () => {
  const env = makeEnv();
  const { token } = await guest(env);
  const run = {
    runId: "run-0001-abcd", kills: 100, wave: 10,
    survivedSec: 300, bossKills: 2, scrap: 5000,
  };
  let r = await call(env, "POST", "/v1/runs", { token, body: run });
  assert.equal(r.status, 201);
  assert.equal(r.data.accepted, true);
  assert.equal(r.data.verification, "basic_sanity_checks_only");
  r = await call(env, "POST", "/v1/runs", { token, body: run });
  assert.equal(r.status, 409);
  r = await call(env, "POST", "/v1/runs", {
    token, body: { ...run, runId: "run-0002-abcd", kills: 999999 },
  });
  assert.equal(r.status, 422);
  r = await call(env, "GET", "/v1/leaderboard?type=score");
  assert.equal(r.status, 200);
  assert.equal(r.data.type, "score");
  assert.equal(r.data.entries.length, 1);
  assert.equal(r.data.entries[0].score, 5000);
  assert.equal(r.data.entries[0].survivedSec, 300);
  r = await call(env, "GET", "/v1/leaderboard?type=bad");
  assert.equal(r.status, 400);
});

test("通用存档按游戏隔离", async () => {
  const env = makeEnv();
  const { token } = await guest(env);
  let r = await call(env, "PUT", "/v1/games/testgame/save", {
    token, body: { save: { level: 3 }, expectedRev: 0 },
  });
  assert.equal(r.data.rev, 1);
  r = await call(env, "GET", "/v1/games/testgame/save", { token });
  assert.equal(r.data.save.level, 3);
  // 同账号 skybreak 通用存档与旧存档互不影响
  r = await call(env, "GET", "/v1/games/skybreak/save", { token });
  assert.equal(r.data.save, null);
  r = await call(env, "GET", "/v1/save", { token });
  assert.equal(r.data.save, null);
});

test("通用成绩提交与排行榜 desc/asc、每用户最佳、周榜", async () => {
  const env = makeEnv();
  const a = await guest(env);
  const b = await guest(env);
  // desc 榜
  await call(env, "POST", "/v1/games/testgame/scores", {
    token: a.token, body: { board: "score", score: 100, meta: { map: "x" } },
  });
  await call(env, "POST", "/v1/games/testgame/scores", {
    token: a.token, body: { board: "score", score: 80 },
  });
  await call(env, "POST", "/v1/games/testgame/scores", {
    token: b.token, body: { board: "score", score: 120 },
  });
  let r = await call(env, "GET", "/v1/games/testgame/leaderboard?board=score");
  assert.equal(r.data.entries.length, 2);
  assert.equal(r.data.entries[0].score, 120);
  assert.equal(r.data.entries[1].score, 100);
  assert.deepEqual(r.data.entries[1].meta, { map: "x" });
  // asc 榜（计时越小越好）
  await call(env, "POST", "/v1/games/testgame/scores", {
    token: a.token, body: { board: "time", score: 95.5 },
  });
  await call(env, "POST", "/v1/games/testgame/scores", {
    token: b.token, body: { board: "time", score: 88.2 },
  });
  r = await call(env, "GET", "/v1/games/testgame/leaderboard?board=time&period=week");
  assert.equal(r.data.period, "week");
  assert.ok(r.data.week);
  assert.equal(r.data.entries[0].score, 88.2);
  // 重复 scoreId 409
  const body = { board: "score", score: 1, scoreId: "fixed-id-1234" };
  r = await call(env, "POST", "/v1/games/testgame/scores", { token: a.token, body });
  assert.equal(r.status, 201);
  r = await call(env, "POST", "/v1/games/testgame/scores", { token: a.token, body });
  assert.equal(r.status, 409);
});

test("通用接口校验：未知游戏/榜单/分数/meta/校验函数", async () => {
  const env = makeEnv();
  const { token } = await guest(env);
  let r = await call(env, "GET", "/v1/games/nope/leaderboard");
  assert.equal(r.status, 404);
  assert.equal(r.data.error, "unknown_game");
  r = await call(env, "POST", "/v1/games/skybreak/scores", {
    token, body: { board: "nope", score: 1 },
  });
  assert.equal(r.data.error, "unknown_board");
  r = await call(env, "POST", "/v1/games/skybreak/scores", {
    token, body: { board: "score", score: "100" },
  });
  assert.equal(r.data.error, "invalid_score");
  r = await call(env, "POST", "/v1/games/skybreak/scores", {
    token, body: { board: "score", score: 99999999 },
  });
  assert.equal(r.status, 422); // skybreak validateScore 上限
  r = await call(env, "POST", "/v1/games/skybreak/scores", {
    token, body: { board: "score", score: 10, meta: { big: "x".repeat(5000) } },
  });
  assert.equal(r.status, 413);
  r = await call(env, "GET", "/v1/games/skybreak/leaderboard?period=year");
  assert.equal(r.status, 400);
});

test("登出后 token 失效", async () => {
  const env = makeEnv();
  const { token } = await guest(env);
  let r = await call(env, "GET", "/v1/me", { token });
  assert.equal(r.status, 200);
  await call(env, "POST", "/v1/logout", { token, body: {} });
  r = await call(env, "GET", "/v1/me", { token });
  assert.equal(r.status, 401);
});
