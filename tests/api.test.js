const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const serverModule = require('../server');
const { createApp, sanitizeName, defaultDbPath } = serverModule;

async function withServer(run) {
  const app = createApp(':memory:');
  await new Promise(resolve => app.server.listen(0, resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await run(baseUrl);
  } finally {
    await app.close();
  }
}

test('sanitizeName strips control characters and falls back to Player', () => {
  assert.equal(sanitizeName('  Suparna\t\n '), 'Suparna');
  assert.equal(sanitizeName('   '), 'Player');
  assert.equal(sanitizeName('A'.repeat(30)).length, 20);
});

test('serves Sugar Swap HTML on / and /sugar-swap.html with valid JS', async () => {
  await withServer(async baseUrl => {
    for (const route of ['/', '/sugar-swap.html']) {
      const res = await fetch(baseUrl + route);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.match(html, /Sugar Swap/);
      const match = html.match(/<script>([\s\S]*?)<\/script>/);
      assert.ok(match, 'inline script present');
      assert.doesNotThrow(() => new Function(match[1]));
    }
  });
});

test('health, session, score submission, and leaderboard ranking work end-to-end', async () => {
  await withServer(async baseUrl => {
    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.database, 'sqlite');

    const s1 = await (await fetch(`${baseUrl}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Suparna' })
    })).json();
    assert.equal(s1.ok, true);
    assert.equal(s1.player.name, 'Suparna');
    assert.equal(s1.player.games_played, 0);

    const r1 = await fetch(`${baseUrl}/api/scores`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Suparna', mode: 'moderate', score: 980, combo: 3, movesUsed: 20, won: true })
    });
    assert.equal(r1.status, 201);
    const d1 = await r1.json();
    assert.equal(d1.rank, 1);
    assert.equal(d1.isNewBest, true);
    assert.equal(d1.player.best_moderate, 980);
    assert.equal(d1.player.best_combo, 3);

    const r2 = await fetch(`${baseUrl}/api/scores`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Alex', mode: 'moderate', score: 1240, combo: 4, movesUsed: 20, won: true })
    });
    const d2 = await r2.json();
    assert.equal(d2.rank, 1);
    assert.equal(d2.leaderboard.entries.length, 2);
    assert.equal(d2.leaderboard.entries[0].name, 'Alex');
    assert.equal(d2.leaderboard.entries[1].name, 'Suparna');
    assert.equal(d2.leaderboard.stats.totalGames, 2);
  });
});

test('exports Vercel-compatible request handler and tmp DB path when VERCEL=1', async () => {
  assert.equal(typeof serverModule, 'function');
  const prev = process.env.VERCEL;
  try {
    process.env.VERCEL = '1';
    assert.equal(defaultDbPath(), path.join(os.tmpdir(), 'sugmath.db'));
  } finally {
    if (prev === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = prev;
  }
});

test('rejects invalid mode and negative score payloads', async () => {
  await withServer(async baseUrl => {
    const badMode = await fetch(`${baseUrl}/api/scores`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Suparna', mode: 'impossible', score: 500 })
    });
    assert.equal(badMode.status, 400);

    const badScore = await fetch(`${baseUrl}/api/scores`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Suparna', mode: 'easy', score: -10 })
    });
    assert.equal(badScore.status, 400);
  });
});

test('serves all 6 real-life food icon PNG assets and bomb PNG asset', async () => {
  await withServer(async baseUrl => {
    const paths = [
      ...Array.from({ length: 6 }, (_, i) => `/assets/foods/food-${i}.png`),
      '/assets/foods/bomb.png'
    ];
    for (const assetPath of paths) {
      const res = await fetch(`${baseUrl}${assetPath}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'image/png');
      const buf = Buffer.from(await res.arrayBuffer());
      assert.deepEqual(buf.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    }
    const missing = await fetch(`${baseUrl}/assets/foods/food-99.png`);
    assert.equal(missing.status, 404);
  });
});

test('records and validates levels 1 through 20 and serves strictly harder progression', async () => {
  await withServer(async baseUrl => {
    const res14 = await fetch(`${baseUrl}/api/scores`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Suparna', mode: 'hard', level: 14, score: 2210, combo: 4, movesUsed: 18, won: true })
    });
    assert.equal(res14.status, 201);
    const data14 = await res14.json();
    assert.equal(data14.player.best_level, 14);
    assert.equal(data14.leaderboard.entries[0].level, 14);

    for (const badLevel of [0, 21, 1.5]) {
      const bad = await fetch(`${baseUrl}/api/scores`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Suparna', mode: 'hard', level: badLevel, score: 500 })
      });
      assert.equal(bad.status, 400);
    }

    const html = await (await fetch(baseUrl + '/')).text();
    const match = html.match(/const LEVELS = (\[[\s\S]*?\]);/);
    assert.ok(match, 'LEVELS table present');
    const levels = new Function(`return ${match[1]}`)();
    assert.equal(levels.length, 20);
    for (let i = 1; i < levels.length; i += 1) {
      assert.ok(levels[i].goal > levels[i - 1].goal, `level ${levels[i].level} goal increases`);
    }
    assert.ok(levels[0].moves <= 16 && levels[0].goal >= 650);
    assert.ok(levels[19].moves <= 8 && levels[19].goal >= 5000);
    assert.match(html, /computeUnlocked/);
    assert.match(html, /renderRoadmap/);
    assert.match(html, /cfg\.level <= levelProgress\.unlocked/);
    assert.match(html, /Math\.min\(Math\.max\(1, Number\(level\) \|\| 1\), levelProgress\.unlocked\)/);
  });
});
