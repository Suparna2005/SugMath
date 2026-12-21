const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const VALID_MODES = new Set(['easy', 'moderate', 'hard']);
const MAX_LEVEL = 20;
const MAX_BODY_BYTES = 16 * 1024;
const HTML_PATH = path.join(__dirname, 'sugar-swap.html');
const FOOD_ICONS = {
  '/assets/foods/food-0.png': path.join(__dirname, 'assets', 'foods', 'food-0.png'),
  '/assets/foods/food-1.png': path.join(__dirname, 'assets', 'foods', 'food-1.png'),
  '/assets/foods/food-2.png': path.join(__dirname, 'assets', 'foods', 'food-2.png'),
  '/assets/foods/food-3.png': path.join(__dirname, 'assets', 'foods', 'food-3.png'),
  '/assets/foods/food-4.png': path.join(__dirname, 'assets', 'foods', 'food-4.png'),
  '/assets/foods/food-5.png': path.join(__dirname, 'assets', 'foods', 'food-5.png'),
  '/assets/foods/bomb.png': path.join(__dirname, 'assets', 'foods', 'bomb.png')
};

function defaultDbPath() {
  return process.env.VERCEL
    ? path.join(os.tmpdir(), 'sugmath.db')
    : path.join(__dirname, 'data', 'sugmath.db');
}

function sanitizeName(raw) {
  if (typeof raw !== 'string') return 'Player';
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 20);
  return cleaned || 'Player';
}

function openSqlite(dbPath) {
  if (dbPath === ':memory:') return new DatabaseSync(':memory:');
  try {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    return db;
  } catch {
    // Fallback for read-only serverless filesystems
    const tmpPath = path.join(os.tmpdir(), 'sugmath.db');
    try {
      return new DatabaseSync(tmpPath);
    } catch {
      return new DatabaseSync(':memory:');
    }
  }
}

function ensureColumn(db, table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some(col => col.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function initDatabase(dbPath) {
  const db = openSqlite(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS players (
      name TEXT PRIMARY KEY,
      games_played INTEGER NOT NULL DEFAULT 0,
      total_score INTEGER NOT NULL DEFAULT 0,
      best_easy INTEGER NOT NULL DEFAULT 0,
      best_moderate INTEGER NOT NULL DEFAULT 0,
      best_hard INTEGER NOT NULL DEFAULT 0,
      best_combo INTEGER NOT NULL DEFAULT 1,
      best_level INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS scores (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      player_name TEXT NOT NULL,
      mode TEXT NOT NULL CHECK(mode IN ('easy', 'moderate', 'hard')),
      level INTEGER NOT NULL DEFAULT 1,
      score INTEGER NOT NULL CHECK(score >= 0),
      combo INTEGER NOT NULL DEFAULT 1,
      moves_used INTEGER NOT NULL DEFAULT 0,
      won INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_scores_mode_score ON scores(mode, score DESC, id ASC);
  `);
  ensureColumn(db, 'players', 'best_level', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'scores', 'level', 'INTEGER NOT NULL DEFAULT 1');
  return db;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', err => reject(err));
  });
}

function createApp(dbPath = defaultDbPath()) {
  const db = initDatabase(dbPath);

  const stmtGetPlayer = db.prepare('SELECT * FROM players WHERE name = ?');
  const stmtEnsurePlayer = db.prepare('INSERT OR IGNORE INTO players (name) VALUES (?)');
  const stmtInsertScore = db.prepare(`
    INSERT INTO scores (player_name, mode, level, score, combo, moves_used, won)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtLeaderboard = db.prepare(`
    SELECT id, player_name AS name, mode, level, score, combo, moves_used AS movesUsed, won, created_at AS createdAt
    FROM scores
    WHERE mode = ?
    ORDER BY score DESC, combo DESC, id ASC
    LIMIT ?
  `);
  const stmtModeStats = db.prepare(`
    SELECT
      COUNT(*) AS totalGames,
      COALESCE(SUM(won), 0) AS wins,
      COALESCE(MAX(score), 0) AS topScore,
      COALESCE(MAX(combo), 1) AS bestCombo
    FROM scores
    WHERE mode = ?
  `);
  const stmtCountHigher = db.prepare(`
    SELECT COUNT(*) AS higher
    FROM scores
    WHERE mode = ? AND (score > ? OR (score = ? AND id < ?))
  `);

  function getOrCreatePlayer(rawName) {
    const name = sanitizeName(rawName);
    stmtEnsurePlayer.run(name);
    return stmtGetPlayer.get(name);
  }

  function getLeaderboardPayload(mode, limit = 8) {
    const entries = stmtLeaderboard.all(mode, limit);
    const stats = stmtModeStats.get(mode);
    return { mode, entries, stats };
  }

  function recordScore({ name: rawName, mode, level, score, combo, movesUsed, won }) {
    if (!VALID_MODES.has(mode)) {
      throw Object.assign(new Error('Invalid mode'), { statusCode: 400 });
    }
    const cleanLevel = Number(level ?? 1);
    const cleanScore = Number(score);
    const cleanCombo = Number(combo ?? 1);
    const cleanMoves = Number(movesUsed ?? 0);
    if (!Number.isInteger(cleanLevel) || cleanLevel < 1 || cleanLevel > MAX_LEVEL) {
      throw Object.assign(new Error('Invalid level'), { statusCode: 400 });
    }
    if (!Number.isInteger(cleanScore) || cleanScore < 0 || cleanScore > 1000000) {
      throw Object.assign(new Error('Invalid score'), { statusCode: 400 });
    }
    if (!Number.isInteger(cleanCombo) || cleanCombo < 1 || cleanCombo > 100) {
      throw Object.assign(new Error('Invalid combo'), { statusCode: 400 });
    }
    if (!Number.isInteger(cleanMoves) || cleanMoves < 0 || cleanMoves > 100) {
      throw Object.assign(new Error('Invalid movesUsed'), { statusCode: 400 });
    }

    const name = sanitizeName(rawName);
    const wonFlag = won ? 1 : 0;
    const bestCol = mode === 'easy' ? 'best_easy' : mode === 'hard' ? 'best_hard' : 'best_moderate';

    db.exec('BEGIN IMMEDIATE');
    try {
      stmtEnsurePlayer.run(name);
      const before = stmtGetPlayer.get(name);
      const isNewBest = cleanScore > before[bestCol];

      const info = stmtInsertScore.run(name, mode, cleanLevel, cleanScore, cleanCombo, cleanMoves, wonFlag);
      const insertedId = Number(info.lastInsertRowid);

      db.prepare(`
        UPDATE players
        SET games_played = games_played + 1,
            total_score = total_score + ?,
            ${bestCol} = MAX(${bestCol}, ?),
            best_combo = MAX(best_combo, ?),
            best_level = MAX(best_level, ?),
            updated_at = CURRENT_TIMESTAMP
        WHERE name = ?
      `).run(cleanScore, cleanScore, cleanCombo, cleanLevel, name);

      db.exec('COMMIT');

      const { higher } = stmtCountHigher.get(mode, cleanScore, cleanScore, insertedId);
      const player = stmtGetPlayer.get(name);
      return {
        ok: true,
        id: insertedId,
        rank: higher + 1,
        isNewBest,
        player,
        leaderboard: getLeaderboardPayload(mode)
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  async function handler(req, res) {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/sugar-swap.html')) {
        const html = await fs.promises.readFile(HTML_PATH, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && Object.prototype.hasOwnProperty.call(FOOD_ICONS, url.pathname)) {
        const img = await fs.promises.readFile(FOOD_ICONS[url.pathname]);
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'public, max-age=86400'
        });
        res.end(img);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/health') {
        sendJson(res, 200, { ok: true, database: 'sqlite', uptime: Math.round(process.uptime()) });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/session') {
        const body = req.body !== undefined ? req.body : await readJsonBody(req);
        const player = getOrCreatePlayer(body.name);
        sendJson(res, 200, { ok: true, player });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/leaderboard') {
        const modeParam = url.searchParams.get('mode') || 'moderate';
        const mode = VALID_MODES.has(modeParam) ? modeParam : 'moderate';
        const rawLimit = Number(url.searchParams.get('limit') || 8);
        const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 25) : 8;
        sendJson(res, 200, { ok: true, ...getLeaderboardPayload(mode, limit) });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/scores') {
        const body = req.body !== undefined ? req.body : await readJsonBody(req);
        const result = recordScore(body);
        sendJson(res, 201, result);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      const code = err.statusCode || 500;
      sendJson(res, code, { ok: false, error: code === 500 ? 'Internal server error' : err.message });
    }
  }

  const server = http.createServer(handler);

  return {
    handler,
    server,
    db,
    close: () => new Promise(resolve => {
      server.close(() => {
        try { db.close(); } catch {}
        resolve();
      });
    })
  };
}

let sharedApp = null;
function vercelHandler(req, res) {
  if (!sharedApp) sharedApp = createApp(defaultDbPath());
  return sharedApp.handler(req, res);
}

if (require.main === module) {
  const port = Number(process.env.PORT || 8000);
  const { server } = createApp();
  server.listen(port, () => {
    console.log(`Sugar Swap full-stack server running at http://localhost:${port}/`);
  });
}

vercelHandler.createApp = createApp;
vercelHandler.sanitizeName = sanitizeName;
vercelHandler.defaultDbPath = defaultDbPath;
module.exports = vercelHandler;
