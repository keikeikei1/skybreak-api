// 游戏注册表 —— 单后端多游戏的唯一配置入口。
//
// 新增一个游戏 = 在这里加一项配置，前端调用通用接口
// （/v1/games/:gameId/save、/scores、/leaderboard），后端不用改代码。
// 域名、文案等都放配置里，不硬编码进逻辑代码。
//
// 每项字段：
//   id                  游戏 ID，URL 里用，小写字母/数字/连字符
//   name                游戏名（邮件文案等）
//   origins             允许跨域的正式域名（完整 Origin，含协议）
//   previewOriginPattern 预览部署子域的正则（可选）
//   guestNamePrefix     游客昵称前缀，如 "Pilot" → "Pilot-a1b2c3"
//   mailFromName        验证码邮件发件名
//   mailFromAddress     验证码邮件发件地址（需在 Resend 验证过的域名）
//   mailSubject         验证码邮件主题
//   saveMaxBytes        云存档大小上限（字节，默认 20000）
//   boards              排行榜定义：{ 榜单名: { order: "desc" | "asc" } }
//                       desc = 分高者胜，asc = 分低者胜（如竞速计时）
//   validateScore       可选校验函数 (board, score, meta) => true 通过；
//                       返回 false 或 { error: "..." } 拒绝（422）

export const DEFAULT_GAME_ID = "skybreak";

export const GAMES = {
  skybreak: {
    id: "skybreak",
    name: "星际突围",
    origins: ["https://wmbxyt.cc.cd", "https://wmbxyt-game.pages.dev"],
    previewOriginPattern: /^https:\/\/[a-z0-9-]+\.wmbxyt-game\.pages\.dev$/,
    guestNamePrefix: "Pilot",
    mailFromName: "星际突围",
    mailFromAddress: "noreply@126777.xyz",
    mailSubject: "星际突围登录验证码",
    saveMaxBytes: 20000,
    boards: {
      score: { order: "desc" },
      survival: { order: "desc" },
    },
    // 通用成绩接口的合理性上限（旧 /v1/runs 接口有自己的校验，不受影响）
    validateScore(board, score) {
      if (board === "score") return score >= 0 && score <= 10000000;
      if (board === "survival") return score >= 0 && score <= 14400;
      return true;
    },
  },

  // 新游戏示例（去掉注释、改成自己的值即可）：
  // mygame: {
  //   id: "mygame",
  //   name: "我的游戏",
  //   origins: ["https://mygame.example.com"],
  //   previewOriginPattern: /^https:\/\/[a-z0-9-]+\.mygame\.pages\.dev$/,
  //   guestNamePrefix: "Player",
  //   mailFromName: "我的游戏",
  //   mailFromAddress: "noreply@126777.xyz",
  //   mailSubject: "我的游戏登录验证码",
  //   saveMaxBytes: 20000,
  //   boards: { score: { order: "desc" }, time: { order: "asc" } },
  // },
};

export function getGame(gameId) {
  if (typeof gameId !== "string") return null;
  return Object.prototype.hasOwnProperty.call(GAMES, gameId)
    ? GAMES[gameId]
    : null;
}
