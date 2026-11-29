// skybreak-api —— 星际突围云端后端（阶段 1：空壳，只做健康检查 + CORS）
// 以后在这里加：/auth/*、/save、/runs、/leaderboard

const ALLOWED_ORIGINS = ["https://wmbxyt.cc.cd", "https://wmbxyt-game.pages.dev"];
const PREVIEW_SUFFIX = ".wmbxyt-game.pages.dev";

function corsHeaders(origin) {
  const ok =
    origin &&
    (ALLOWED_ORIGINS.includes(origin) || origin.endsWith(PREVIEW_SUFFIX));
  return {
    "Access-Control-Allow-Origin": ok ? origin : "https://wmbxyt.cc.cd",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const headers = corsHeaders(request.headers.get("Origin"));

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }

    if (url.pathname === "/health") {
      return Response.json(
        { ok: true, service: "skybreak-api", time: new Date().toISOString() },
        { headers },
      );
    }

    return Response.json({ error: "not_found" }, { status: 404, headers });
  },
};
