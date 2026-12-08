
const express = require('express'); // 引入 express 模組，用來建立 HTTP 伺服器與提供靜態網頁
const http = require('http'); // 引入 Node.js 內建 http 模組，供 Socket.IO 掛載
const { Server } = require('socket.io'); // 引入 socket.io 的 Server 類別，處理即時雙向連線
const path = require('path'); // 引入 path 模組，用來安全處理資料夾路徑

const app = express(); // 建立 Express 應用程式實例
const server = http.createServer(app); // 用 Express 建立 HTTP 伺服器實例

const PORT = Number(process.env.PORT) || 3000; // 讀取環境變數 PORT，若未設定則預設使用 3000
const TEACHER_KEY = process.env.TEACHER_KEY || '1234'; // 讀取老師重設密碼環境變數 TEACHER_KEY（預設為 '1234' 方便本機測試）
const ALLOW_ORIGIN = process.env.ALLOW_ORIGIN || '*'; // 讀取允許跨網域來源環境變數 ALLOW_ORIGIN，預設允許所有來源

// 設定允許跨網域來源清單（支援以逗號分隔多個網址，例如 GitHub Pages）
const allowedOrigins = ALLOW_ORIGIN === '*' // 判斷環境變數是否為萬用字元 '*'
  ? '*' // 若是 '*' 則允許所有來源
  : ALLOW_ORIGIN.split(',').map((origin) => origin.trim()).filter(Boolean); // 否則切割字串並去除前後空白與空字串

const io = new Server(server, { // 初始化 Socket.IO 伺服器並設定 CORS 跨網域政策
  cors: { // 跨網域設定物件
    origin: allowedOrigins, // 指定允許連線的前端來源（例如 https://username.github.io）
    methods: ['GET', 'POST'], // 允許的 HTTP 請求方法
  },
});

app.use((req, res, next) => { // 加入自訂中介軟體，為 Express 靜態/API 回應加上 CORS 標頭
  const requestOrigin = req.headers.origin; // 取得請求標頭中的 Origin 來源網址
  if (ALLOW_ORIGIN === '*') { // 若設定為允許所有來源
    res.setHeader('Access-Control-Allow-Origin', '*'); // 設定允許任何來源存取
  } else if (requestOrigin && allowedOrigins.includes(requestOrigin)) { // 若來源在允許清單內
    res.setHeader('Access-Control-Allow-Origin', requestOrigin); // 動態回應允許該特定來源
    res.setHeader('Vary', 'Origin'); // 告知快取依據 Origin 標頭區分回應
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS'); // 設定允許的請求方法
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type'); // 設定允許的請求標頭
  if (req.method === 'OPTIONS') { // 若為瀏覽器預檢請求（Preflight）
    return res.sendStatus(204); // 直接回傳 204 No Content 結束預檢
  }
  return next(); // 放行至下一個中介軟體或路由
});

const publicDir = path.join(__dirname, 'public'); // 組合出專案根目錄下 public 資料夾的完整路徑
app.use(express.static(publicDir)); // 設定 Express 提供 public 資料夾內的靜態網頁與資源檔

const TOTAL_QUESTIONS = 6; // 定義關卡總題數為 6 題
const players = new Map(); // 用記憶體 Map 儲存線上玩家資料（key 為 socket.id）
let leaderboard = []; // 用記憶體陣列儲存排行榜資料，伺服器重啟會清空

function isFiniteNumber(val) { // 輔助函式：檢查值是否為有限數值（排除 NaN、Infinity、字串等）
  return typeof val === 'number' && Number.isFinite(val); // 回傳布林值
}

function clamp(val, min, max) { // 輔助函式：將數值限制在 [min, max] 範圍內
  return Math.min(max, Math.max(min, val)); // 回傳夾在上下限之間的數值
}

function sanitizeNickname(rawName) { // 輔助函式：清理並限制暱稱長度（最多 12 個字）
  if (typeof rawName !== 'string') return '玩家'; // 若非字串則給予預設暱稱
  const trimmed = rawName.trim(); // 去除前後多餘空白
  if (!trimmed) return '玩家'; // 若去除空白後為空字串則給予預設暱稱
  return Array.from(trimmed).slice(0, 12).join(''); // 依字元（含中文字與 Emoji）計算，最多取前 12 個字
}

function sanitizeCharacterId(rawId) { // 輔助函式：檢查並規範角色編號範圍（0 ~ 99 的整數）
  const num = Number(rawId); // 嘗試轉為數值
  if (!Number.isInteger(num)) return 0; // 若不是整數則預設為 0
  return clamp(num, 0, 99); // 限制角色編號在 0 到 99 之間
}

function sanitizeMoveData(data) { // 輔助函式：檢查並限制移動資料（x、z、面向）的合法範圍
  if (!data || typeof data !== 'object') return null; // 若資料格式不正確則回傳 null
  if (!isFiniteNumber(data.x) || !isFiniteNumber(data.z)) return null; // 檢查 x 與 z 是否為有限數字
  const facingRaw = isFiniteNumber(data.facing) // 取得面向角度（相容 facing 或 rotationY 欄位名稱）
    ? data.facing
    : (isFiniteNumber(data.rotationY) ? data.rotationY : 0); // 若皆無有效數值則預設為 0
  return { // 回傳經過範圍檢查的乾淨移動資料
    x: clamp(data.x, -500, 500), // 限制 x 座標在 -500 到 500 之間
    z: clamp(data.z, -500, 500), // 限制 z 座標在 -500 到 500 之間
    facing: clamp(facingRaw, -Math.PI * 2, Math.PI * 2), // 限制面向弧度在 -2π 到 2π 之間
  };
}

function sanitizeProgressData(data) { // 輔助函式：檢查作答進度資料的合法範圍
  if (!data || typeof data !== 'object') return null; // 若資料格式不正確則回傳 null
  if (!isFiniteNumber(data.correctCount) || !isFiniteNumber(data.firstTryCorrectCount)) { // 檢查兩項題數是否為數字
    return null; // 不合法則回傳 null
  }
  const correctCount = clamp(Math.floor(data.correctCount), 0, TOTAL_QUESTIONS); // 答對題數限制在 0 ~ 6 的整數
  const firstTryCorrectCount = clamp( // 第一次就答對題數限制在 0 ~ correctCount 之間
    Math.floor(data.firstTryCorrectCount),
    0,
    correctCount
  );
  return { // 回傳檢查後的作答進度
    correctCount, // 答對題數
    firstTryCorrectCount, // 第一次就答對題數
  };
}

function buildPublicPlayersList() { // 輔助函式：整理所有玩家的位置與基本狀態供廣播使用
  const list = []; // 建立暫存陣列
  for (const player of players.values()) { // 走訪目前記憶體中所有玩家
    list.push({ // 加入單一玩家公開資訊
      id: player.id, // 玩家 Socket ID
      nickname: player.nickname, // 玩家暱稱
      characterId: player.characterId, // 角色編號
      x: player.x, // X 座標
      z: player.z, // Z 座標
      facing: player.facing, // 面向角度
      correctCount: player.correctCount, // 目前答對題數
      firstTryCorrectCount: player.firstTryCorrectCount, // 目前第一次答對題數
      completed: player.completed, // 是否已完成六題全對
    });
  }
  return list; // 回傳玩家陣列
}

function broadcastRank() { // 輔助函式：將目前記憶體中的排行榜廣播給所有連線客戶端
  io.emit('rank', leaderboard); // 發出 rank 事件並帶上最新排行榜陣列
}

function updateLeaderboardForPlayer(player) { // 輔助函式：處理六題全對時的完成順序、用時與排行榜更新
  const now = Date.now(); // 取得目前伺服器的時間戳記（毫秒）
  if (player.completed) return; // 若該玩家已經記錄過完成成績，避免重複寫入
  player.completed = true; // 標記該玩家已完成六題全對
  player.completedAt = now; // 記錄伺服器完成時間戳記
  const elapsedMs = Math.max(0, now - player.joinedAt); // 用伺服器時間計算從加入至今的用時（毫秒）
  const rankNumber = leaderboard.length + 1; // 依目前排行榜人數決定完成順序（第幾名完成）
  const entry = { // 建立排行榜紀錄物件
    id: player.id, // 玩家 ID
    nickname: player.nickname, // 玩家暱稱
    characterId: player.characterId, // 角色編號
    order: rankNumber, // 完成順序（1 表示第 1 位完成）
    elapsedMs, // 總用時（毫秒）
    elapsedSec: Number((elapsedMs / 1000).toFixed(2)), // 總用時（秒，保留兩位小數）
    correctCount: player.correctCount, // 答對題數（6）
    firstTryCorrectCount: player.firstTryCorrectCount, // 第一次就答對題數
    completedAt: now, // 伺服器記錄的完成時間戳記
  };
  leaderboard.push(entry); // 將成績加入記憶體排行榜陣列
  broadcastRank(); // 排行榜有變化，立即廣播 rank 事件給大家
}

io.on('connection', (socket) => { // 監聽新的玩家 Socket.IO 連線
  console.log(`玩家已連線: ${socket.id}`); // 在伺服器主控台印出連線 ID
  socket.emit('rank', leaderboard); // 玩家剛連上時，先傳送目前的排行榜資料

  socket.on('join', (payload) => { // 監聽玩家送出的 join 事件（暱稱、角色編號）
    const safePayload = payload && typeof payload === 'object' ? payload : {}; // 確保 payload 為物件
    const nickname = sanitizeNickname(safePayload.nickname); // 檢查並限制暱稱最多 12 個字
    const characterId = sanitizeCharacterId(safePayload.characterId); // 檢查並限制角色編號範圍
    const now = Date.now(); // 記錄伺服器收到加入請求的時間
    const existing = players.get(socket.id); // 檢查該 socket 是否已存在於玩家清單中
    players.set(socket.id, { // 寫入或更新玩家狀態到記憶體 Map
      id: socket.id, // 玩家 ID
      nickname, // 清理後的暱稱
      characterId, // 清理後的角色編號
      x: existing ? existing.x : 0, // 保留既有 x 座標或預設為 0
      z: existing ? existing.z : 0, // 保留既有 z 座標或預設為 0
      facing: existing ? existing.facing : 0, // 保留既有面向或預設為 0
      correctCount: 0, // 重設答對題數為 0
      firstTryCorrectCount: 0, // 重設第一次答對題數為 0
      joinedAt: now, // 記錄加入時間（伺服器時間）
      completed: false, // 尚未完成六題全對
      completedAt: null, // 完成時間尚未產生
    });
    socket.emit('joined', { id: socket.id, nickname, characterId }); // 回覆該玩家加入成功資訊
  });

  socket.on('move', (payload) => { // 監聽玩家送出的 move 事件（x、z、面向）
    const player = players.get(socket.id); // 從記憶體取得該玩家資料
    if (!player) return; // 若玩家尚未 join 則忽略移動封包
    const cleanMove = sanitizeMoveData(payload); // 檢查座標與面向是否在合法範圍內
    if (!cleanMove) return; // 若資料格式或數值不合法則忽略
    player.x = cleanMove.x; // 更新玩家 X 座標
    player.z = cleanMove.z; // 更新玩家 Z 座標
    player.facing = cleanMove.facing; // 更新玩家面向角度
  });

  socket.on('progress', (payload) => { // 監聽玩家送出的 progress 事件（答對題數、第一次就答對題數）
    const player = players.get(socket.id); // 從記憶體取得該玩家資料
    if (!player) return; // 若玩家尚未 join 則忽略進度封包
    const cleanProgress = sanitizeProgressData(payload); // 檢查題數是否在合法範圍內
    if (!cleanProgress) return; // 若資料不合法則忽略
    player.correctCount = cleanProgress.correctCount; // 更新玩家答對題數
    player.firstTryCorrectCount = cleanProgress.firstTryCorrectCount; // 更新玩家第一次就答對題數
    if (player.correctCount >= TOTAL_QUESTIONS) { // 檢查是否六題全對
      updateLeaderboardForPlayer(player); // 六題全對時用伺服器時間記錄完成順序與用時並廣播排行榜
    }
  });

  socket.on('reset', (payload) => { // 監聽老師送出的 reset 事件
    const key = typeof payload === 'string' // 支援直接傳字串或傳物件 { key: '...' }
      ? payload
      : (payload && typeof payload === 'object' ? payload.key : ''); // 取出密碼欄位
    if (typeof key !== 'string' || key !== TEACHER_KEY) { // 比對密碼是否與環境變數 TEACHER_KEY 完全相符
      socket.emit('reset_result', { ok: false, message: '密碼錯誤，無法重設' }); // 密碼錯誤則回覆失敗訊息
      return; // 中止重設流程
    }
    leaderboard = []; // 清空記憶體中的排行榜
    const resetTime = Date.now(); // 取得新一局開始的伺服器時間
    for (const player of players.values()) { // 走訪目前所有線上玩家並重設作答狀態
      player.correctCount = 0; // 答對題數歸零
      player.firstTryCorrectCount = 0; // 第一次答對題數歸零
      player.completed = false; // 完成狀態重設為未完成
      player.completedAt = null; // 清除完成時間
      player.joinedAt = resetTime; // 重新計算新一局起算時間
    }
    io.emit('game_reset', { resetAt: resetTime }); // 廣播新一局已開始的事件給所有玩家
    broadcastRank(); // 廣播已清空的排行榜給所有玩家
    socket.emit('reset_result', { ok: true, message: '已清空排行榜並開啟新一局' }); // 回覆老師重設成功
  });

  socket.on('disconnect', () => { // 監聽玩家斷線事件
    console.log(`玩家已離線: ${socket.id}`); // 在伺服器主控台印出離線 ID
    players.delete(socket.id); // 從記憶體 Map 移除該玩家
  });
});

setInterval(() => { // 設定每 0.1 秒（100 毫秒）執行的定時器
  io.emit('players', buildPublicPlayersList()); // 將所有玩家的位置與狀態廣播給大家
}, 100); // 定時器間隔為 100 毫秒（0.1 秒）

server.listen(PORT, () => { // 啟動 HTTP 與 Socket.IO 伺服器並監聽指定埠號
  console.log(`多人遊戲伺服器已啟動: http://localhost:${PORT}`); // 印出伺服器啟動網址
});