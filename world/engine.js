/* World Rapid and Blitz odds: simulates the rest of a Swiss tournament for the whole field.
   Runs as a Web Worker: receives {id, q}, answers {id, data}. */

// ---------- model settings (fitted on 12 World Rapid and 12 World Blitz Championships, 2013 to 2025) ----------
// white: White's advantage in Elo. draw: draws get more common between stronger players.
const MODEL = {
  rapid: { white: 32, draw: { base: -0.614, slope: 0.342, centre: 2558 } },
  blitz: { white: 26, draw: { base: -1.274, slope: 0.336, centre: 2558 } },
};
let WHITE_ADV, D_TABLE;
const SIMS = 10000, TIME_LIMIT = 6000;      // simulations, and the most milliseconds to spend on them
const API = 'https://lichess.org/api/broadcast/';
// Backup when Lichess fails or lags: Chess-Results pairings and results, copied by a GitHub Action every ~10 minutes.
const BACKUP = 'https://raw.githubusercontent.com/Ghotrix/scc-odds/data/results.json', BACKUP_EVERY = 120000;
const BURST = 7, FAST = 350, SLOW = 3000;   // Lichess refuses more than about ten quick requests: a few fast, then one per 3 s
const RESULT = { '1-0': 1, '0-1': 0, '½-½': 0.5, '1/2-1/2': 0.5 };

const now = () => Date.now();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const logistic = x => 1 / (1 + Math.exp(-x));
const K = Math.LN10 / 400;

// Lookup tables: the simulation asks for these millions of times.
const P_TABLE = Float32Array.from({ length: 2401 }, (_, i) => logistic((i - 1200) * K));
const drawTable = ({ base, slope, centre }) => Float32Array.from({ length: 1601 }, (_, i) => logistic(base + slope * (i + 1600 - centre) / 100));
function configure(kind) {
  WHITE_ADV = MODEL[kind].white;
  D_TABLE = drawTable(MODEL[kind].draw);
}
configure('rapid');
const BLITZ_D = drawTable(MODEL.blitz.draw);   // the Rapid's play-off is played at blitz
/* Expected score and draw chance for White, given both strengths. */
function chances(white, black) {
  const p = P_TABLE[Math.max(0, Math.min(2400, Math.round(white - black + WHITE_ADV) + 1200))];
  const d = Math.min(4 * p * (1 - p) * D_TABLE[Math.max(0, Math.min(1600, Math.round((white + black) / 2) - 1600))],
    1.98 * Math.min(p, 1 - p));
  return [p, d];
}
/* White's points in one simulated game; the play-off passes blitz settings. */
function play(white, black, adv = WHITE_ADV, table = D_TABLE) {
  const i = Math.max(0, Math.min(2400, Math.round(white - black + adv) + 1200)), p = P_TABLE[i];
  const j = Math.max(0, Math.min(1600, Math.round((white + black) / 2) - 1600));
  const d = Math.min(4 * p * (1 - p) * table[j], 1.98 * Math.min(p, 1 - p)), u = Math.random();
  return u < p - d / 2 ? 1 : u < p + d / 2 ? 0.5 : 0;
}
let spare = null;
function gauss() {
  if (spare !== null) { const s = spare; spare = null; return s; }
  let u, v, r;
  do { u = Math.random() * 2 - 1; v = Math.random() * 2 - 1; r = u * u + v * v; } while (r >= 1 || r === 0);
  r = Math.sqrt(-2 * Math.log(r) / r); spare = v * r;
  return u * r;
}

// ---------- tournament state ----------
/* players: [{id, rating, s, sd}] in starting-rank order. rounds: [[{w, b, res}]] with player indexes and
   res = White's points, or null while the game is unfinished. */
function buildState(players, rounds, total) {
  const n = players.length, st = {
    n, total, done: 0, score: new Float64Array(n), played: new Int16Array(n), colour: new Int8Array(n), last: new Int8Array(n),
    opp: new Int16Array(n * total).fill(-1), met: new Uint8Array(n * n), active: new Uint8Array(n).fill(1), bye: new Uint8Array(n),
    pending: [], games: [], current: 0, partial: false,
  };
  rounds.forEach((games, r) => {
    const seen = new Uint8Array(n), before = st.score.slice();
    let open = 0;
    for (const { w, b, res } of games) {
      seen[w] = seen[b] = 1;
      st.met[w * n + b] = st.met[b * n + w] = 1;
      st.opp[w * total + r] = b; st.opp[b * total + r] = w;
      st.colour[w]++; st.colour[b]--; st.last[w] = 1; st.last[b] = -1;
      if (res === null) { st.pending.push([w, b]); open++; continue; }
      st.score[w] += res; st.score[b] += 1 - res; st.played[w]++; st.played[b]++;
      st.games.push([w, b, res]);
    }
    const missing = [];
    for (let i = 0; i < n; i++) if (!seen[i] && st.active[i]) missing.push(i);
    const later = rounds.slice(r + 1).some(g => g.length);
    // With an odd field one player sits out with a full point, once at most. Others missing have left (so has anyone
    // who never plays again), unless so many are missing that the broadcast simply doesn't cover them.
    if (missing.length * 2 > n) st.partial = true;
    else {
      const back = i => later && rounds.slice(r + 1).some(g => g.some(x => x.w === i || x.b === i));
      const returning = missing.filter(back);
      // The bye goes to one of the lowest scores: in the newest round, anyone higher up who is missing has left.
      const paired = []; if (!later) for (let i = 0; i < n; i++) if (seen[i]) paired.push(before[i]);
      const low = paired.sort((a, b) => a - b)[Math.floor(paired.length / 4)] ?? Infinity;
      const one = later ? returning : missing.filter(i => before[i] <= low), bye = one.length === 1 && !st.bye[one[0]] ? one[0] : -1;
      for (const i of missing) {
        if (i === bye) { st.score[i] += 1; st.bye[i] = 1; } else if (!returning.includes(i)) st.active[i] = 0;
      }
    }
    if (open === 0) st.done = r + 1;
    st.current = r + 1;
  });
  return st;
}

/* Strengths updated with the results of this tournament: mean and remaining uncertainty. */
function update(players, games) {
  const n = players.length, mean = Float64Array.from(players, p => p.s), sd = Float64Array.from(players, p => p.sd);
  if (!games.length) return { mean, sd };
  const mine = Array.from({ length: n }, () => []);
  for (const [w, b, res] of games) { mine[w].push([b, res, 1]); mine[b].push([w, 1 - res, -1]); }
  const d = new Float64Array(n), post = Float64Array.from(sd);
  for (let pass = 0; pass < 15; pass++) for (let i = 0; i < n; i++) {
    const prior = 1 / (players[i].sd * players[i].sd);
    let g = -d[i] * prior, h = prior;
    for (const [o, s, c] of mine[i]) {
      const p = logistic(K * (players[i].s + d[i] - players[o].s - d[o] + c * WHITE_ADV));
      g += K * (s - p); h += K * K * p * (1 - p);
    }
    d[i] += g / h; post[i] = 1 / Math.sqrt(h);
  }
  for (let i = 0; i < n; i++) mean[i] += d[i];
  return { mean, sd: post };
}

/* Buchholz and Buchholz Cut 1: the sum of the opponents' scores, without and with the lowest dropped. */
function buchholz(i, opp, score, total, rounds) {
  let sum = 0, low = 99;
  for (let r = 0; r < rounds; r++) {
    const o = opp[i * total + r], v = o >= 0 ? score[o] : Math.min(score[i], rounds / 2);   // no opponent: a dummy
    sum += v; if (v < low) low = v;
  }
  return rounds ? [sum - low, sum] : [0, 0];
}

/* Rapid play-off for first place, at blitz with blitz strengths: two players play 2 games and then sudden death;
   more play a sudden-death knockout. blitz[i]: how much stronger player i is at blitz than at rapid. */
function playoff(tied, theta, blitz) {
  const t = i => theta[i] + blitz[i], adv = MODEL.blitz.white;
  const sudden = (a, b) => Math.random() < P_TABLE[Math.max(0, Math.min(2400, Math.round(t(a) - t(b)) + 1200))];
  if (tied.length === 2) {
    const [a, b] = tied, x = play(t(a), t(b), adv, BLITZ_D) + 1 - play(t(b), t(a), adv, BLITZ_D);
    return x > 1 ? a : x < 1 ? b : sudden(a, b) ? a : b;
  }
  let size = 1; while (size < tied.length) size *= 2;
  let seeds = [0]; while (seeds.length < size) { const m = seeds.length * 2 - 1; seeds = seeds.flatMap(s => [s, m - s]); }
  let field = seeds.map(s => (s < tied.length ? tied[s] : -1));
  while (field.length > 1) {
    const next = [];
    for (let i = 0; i < field.length; i += 2) {
      const a = field[i], b = field[i + 1];
      next.push(a < 0 ? b : b < 0 ? a : sudden(a, b) ? a : b);
    }
    field = next;
  }
  return field[0];
}

/* Knockout match: 4 games with alternating colours, then one sudden-death game, where a draw counts for Black.
   m: {a, b, games: [{w, b, res}], sudden: {w, b, res} or null}. Returns the winner, or -1 if undecided. */
function decided(m) {
  let x = 0, n = 0;
  for (const g of m.games) if (g.res !== null) { x += g.w === m.a ? g.res : 1 - g.res; n++; }
  if (x > 2) return m.a;
  if (n - x > 2) return m.b;
  return m.sudden && m.sudden.res !== null ? (m.sudden.res === 1 ? m.sudden.w : m.sudden.b) : -1;
}
function playMatch(m, theta) {
  const w = decided(m); if (w >= 0) return w;
  let x = 0, n = 0, white = m.a;                   // the higher seed usually starts with White
  for (const g of m.games) { x += g.res === null ? (g.w === m.a ? play(theta[m.a], theta[m.b]) : 1 - play(theta[m.b], theta[m.a])) : g.w === m.a ? g.res : 1 - g.res; n++; white = g.w === m.a ? m.b : m.a; }
  for (; n < 4 && x <= 2 && n - x <= 2; n++) { x += white === m.a ? play(theta[m.a], theta[m.b]) : 1 - play(theta[m.b], theta[m.a]); white = white === m.a ? m.b : m.a; }
  if (x !== 2) return x > 2 ? m.a : m.b;
  return Math.random() < P_TABLE[Math.max(0, Math.min(2400, Math.round(theta[m.a] - theta[m.b]) + 1200))] ? m.a : m.b;
}
/* Top four after the Swiss: 1 v 4 and 2 v 3, then the final. ko holds the real matches, as far as they are known. */
function knockout(four, ko, theta) {
  const semis = ko.semis.length === 2 ? ko.semis : [{ a: four[0], b: four[3], games: [], sudden: null }, { a: four[1], b: four[2], games: [], sudden: null }];
  const [x, y] = semis.map(m => playMatch(m, theta));
  const final = ko.final || { a: x, b: y, games: [], sudden: null };
  return [playMatch(final, theta), final.a, final.b, semis];
}

/* Simulate the rest of the tournament many times. */
function simulate(players, st, sims = SIMS, limit = TIME_LIMIT, report = () => {}) {
  const { n, total, ko } = st, { mean, sd } = update(players, ko ? st.games.concat(ko.played) : st.games);
  const win = new Float64Array(n), top3 = new Float64Array(n), top10 = new Float64Array(n), sum = new Float64Array(n);
  const blitz = Float64Array.from(players, p => p.blitz || 0);
  const theta = new Float64Array(n), score = new Float64Array(n), colour = new Int8Array(n), last = new Int8Array(n);
  const bye = new Uint8Array(n), opp = new Int16Array(n * total), met = new Uint8Array(n * n);
  const buckets = Array.from({ length: 2 * total + 1 }, () => []), used = new Uint8Array(n), winners = new Float64Array(2 * total + 1);
  const begin = now();
  let k = 0;

  const game = (w, b, r) => {
    const x = play(theta[w], theta[b]);
    score[w] += x; score[b] += 1 - x;
    if (r < 0) return;
    opp[w * total + r] = b; opp[b * total + r] = w; met[w * n + b] = met[b * n + w] = 1;
    colour[w]++; colour[b]--; last[w] = 1; last[b] = -1;
  };
  // Two players can't meet if both have had the same colour twice more than the other.
  const clash = (a, b) => (colour[a] >= 2 && colour[b] >= 2) || (colour[a] <= -2 && colour[b] <= -2);
  const meet = (a, b, r, board) => {               // a is ranked higher
    let white;
    if (colour[a] !== colour[b]) white = colour[a] < colour[b];
    else if (last[a]) white = last[a] < 0;
    else white = board;                            // round 1: colours alternate down the list
    white ? game(a, b, r) : game(b, a, r);
  };

  /* Simplified FIDE (Dutch) pairing: inside each score group the top half meets the bottom half. */
  const pairRound = r => {
    for (const b of buckets) b.length = 0;
    for (let i = 0; i < n; i++) if (st.active[i]) buckets[score[i] * 2].push(i);
    let pool = [], coin = Math.random() < 0.5;
    for (let g = buckets.length - 1; g >= 0; g--) {
      if (!buckets[g].length) continue;
      pool = pool.concat(buckets[g]);
      const half = pool.length >> 1, rest = [];
      for (const i of pool) used[i] = 0;
      for (let a = 0; a < half; a++) {
        const p = pool[a]; let q = -1;
        for (let pass = 0; pass < 2 && q < 0; pass++) for (let j = half; j < pool.length; j++) {
          const c = pool[j]; if (!used[c] && !met[p * n + c] && (pass || !clash(p, c))) { q = c; break; }
        }
        if (q >= 0) { used[p] = used[q] = 1; meet(p, q, r, coin); coin = !coin; }
      }
      for (const i of pool) if (!used[i]) rest.push(i);
      // Whoever is left: pair among themselves if possible, otherwise float down.
      for (let a = 0; a < rest.length; a++) for (let b = a + 1; b < rest.length && !used[rest[a]]; b++)
        if (!used[rest[b]] && !met[rest[a] * n + rest[b]]) { used[rest[a]] = used[rest[b]] = 1; meet(rest[a], rest[b], r, coin); coin = !coin; }
      pool = rest.filter(i => !used[i]);
    }
    if (pool.length % 2) {                         // odd field: the lowest player without a bye gets a point
      let i = pool.length - 1; while (i > 0 && bye[pool[i]]) i--;
      const [out] = pool.splice(i, 1); score[out] += 1; bye[out] = 1;
    }
    for (let i = 0; i + 1 < pool.length; i += 2) meet(pool[i], pool[i + 1], r, coin);
  };

  while (k < sims && (k % 100 || now() - begin < limit)) {
    if (k % 250 === 0) report(Math.max(k / sims, (now() - begin) / limit));
    k++;
    for (let i = 0; i < n; i++) theta[i] = mean[i] + sd[i] * gauss();
    score.set(st.score); colour.set(st.colour); last.set(st.last); bye.set(st.bye); opp.set(st.opp); met.set(st.met);
    for (const [w, b] of st.pending) game(w, b, -1);
    for (let r = st.current; r < total; r++) pairRound(r);

    let order = [];
    for (let i = 0; i < n; i++) { sum[i] += score[i]; order.push(i); }
    order.sort((a, b) => score[b] - score[a]);
    const line = score[order[Math.min(9, n - 1)]];
    order = order.filter(i => score[i] >= line);   // only the top needs tie-breaks
    const bh = new Map(order.map(i => [i, buchholz(i, opp, score, total, total)]));
    order.sort((a, b) => score[b] - score[a] || bh.get(b)[0] - bh.get(a)[0] || bh.get(b)[1] - bh.get(a)[1] || a - b);
    winners[score[order[0]] * 2]++;
    if (ko) {                                      // top3 counts finalists here, and top10 the four who qualify
      const [champion, x, y, semis] = knockout(order, ko, theta);
      win[champion]++; top3[x]++; top3[y]++;
      for (const m of semis) { top10[m.a]++; top10[m.b]++; }
      continue;
    }
    const tied = order.filter(i => score[i] === score[order[0]]);
    const champion = tied.length === 1 ? tied[0] : playoff(tied, theta, blitz);
    win[champion]++; top3[champion]++; top10[champion]++;
    let place = 1;
    for (const i of order) { if (i === champion) continue; place++; if (place <= 3) top3[i]++; if (place <= 10) top10[i]++; else break; }
  }
  const avg = a => Array.from(a, x => x / k);
  return { sims: k, ms: now() - begin, win: avg(win), top3: avg(top3), top10: avg(top10), expected: avg(sum), winning: avg(winners), strength: Array.from(mean, Math.round) };
}

/* Places as they stand: points, then the official tie-breaks. */
function standings(st) {
  const rounds = st.done, bh = Array.from({ length: st.n }, (_, i) => buchholz(i, st.opp, st.score, st.total, rounds));
  const order = Array.from({ length: st.n }, (_, i) => i)
    .sort((a, b) => st.score[b] - st.score[a] || bh[b][0] - bh[a][0] || bh[b][1] - bh[a][1] || a - b);
  const place = new Array(st.n); order.forEach((i, k) => { place[i] = k + 1; });
  return place;
}

// ---------- data ----------
class DataError extends Error { constructor(kind, code = null) { super(kind); this.kind = kind; this.code = code; } }
let asked = 0, blocked = 0, quick = BURST;
async function lichess(path, as = 'json') {
  if (now() < blocked) throw new DataError('limited', 429);
  quick = Math.min(BURST, quick + (now() - asked) / SLOW);         // the allowance refills with time
  const wait = asked + (quick >= 1 ? FAST : SLOW) - now(); if (wait > 0) await sleep(wait);
  quick = Math.max(0, quick - 1); asked = now();
  let r;
  try { r = await fetch(API + path, { signal: AbortSignal.timeout(20000) }); }
  catch (e) { throw new DataError(navigator.onLine === false ? 'offline' : 'unreachable'); }
  if (r.status === 429) { blocked = now() + 65000; throw new DataError('limited', 429); }
  if (!r.ok) throw new DataError('server', r.status);
  try { return await r[as](); } catch (e) { throw new DataError('server', r.status); }
}

/* One round with its games. Lichess lets copies of a finished round be reused for half an hour, so a game that ended
   last can look unfinished all that time. Its game file is never more than seconds old: take such results from there. */
async function lichessRound(id) {
  const d = await lichess('-/-/' + id), open = (d.games || []).filter(g => !(g.status in RESULT));
  if (!d.round.finished || !open.length) return d;
  try {
    const found = new Map();
    for (const game of (await lichess(`round/${id}.pgn?clocks=false&comments=false`, 'text')).split(/(?=\[Event ")/)) {
      const url = /\[GameURL "[^"]*\/(\w+)"\]/.exec(game), res = /\[Result "([^"]+)"\]/.exec(game);
      if (url && res) found.set(url[1], res[1].replace('1/2-1/2', '½-½'));
    }
    for (const g of open) if (found.get(g.id) in RESULT) g.status = found.get(g.id);
  } catch (e) { /* the next look will do */ }
  return d;
}

/* Finished rounds never change, so the browser keeps them. */
const KEEP = 'world-rounds-1';
async function kept(id) {
  try { const r = await (await caches.open(KEEP)).match(API + id); return r ? await r.json() : null; } catch (e) { return null; }
}
async function keep(id, data) {
  try { await (await caches.open(KEEP)).put(API + id, new Response(JSON.stringify(data))); } catch (e) { /* private window: do without */ }
}

/* The knockout is a separate broadcast. Each phase has rounds "Game 1" to "Game 4" and a sudden-death game. */
async function refreshKnockout(ev) {
  if (!ev.koTour || now() - ev.koAt > 60000) { ev.koTour = await lichess(ev.info.koTour); ev.koAt = now(); }
  for (const phase of ['semi', 'final']) {
    const list = ev.koTour.rounds.filter(r => (/semi/i.test(r.name) ? 'semi' : /final/i.test(r.name) && !/quarter/i.test(r.name) ? 'final' : '') === phase);
    if (phase === 'semi' && [...ev.ko.values()].some(p => p.phase === 'final' && p.games.length)) continue;   // semifinals are over
    for (const r of list) {
      const old = ev.ko.get(r.id);
      if (old && old.final) continue;
      // A round is either one game of the phase ("Semifinals | Game 2", "... | Sudden Death") or all of them ("Semifinals").
      // In the second case a pair's fifth game, or one named so, is the sudden-death game, and Lichess may call the
      // round finished between games: it is over only when every match in it is decided, and it is never kept.
      const SUDDEN = /sudden|armageddon|tie/i, whole = !/game/i.test(r.name) && !SUDDEN.test(r.name), count = new Map();
      const saved = whole ? null : await kept(r.id), d = saved || await lichessRound(r.id);
      const games = (d.games || []).filter(g => g.players && g.players.length === 2 && g.players.every(p => p.fideId)).map(g => {
        const pair = g.players.map(p => p.fideId).sort().join('|'), k = (count.get(pair) || 0) + 1; count.set(pair, k);
        return { w: g.players[0], b: g.players[1], res: g.status in RESULT ? RESULT[g.status] : null, started: !!g.lastMove,
          sudden: whole && (k > 4 || /sudden|armageddon/i.test(g.name || '')) };   // game names are usually just the players
      });
      const settled = () => {                   // every pair in the round has a winner
        const pairs = new Map();
        for (const g of games) { if (g.res === null) return false; const k = [g.w.fideId, g.b.fideId].sort().join('|'), m = pairs.get(k) || { pts: new Map(), sd: false };
          if (g.sudden) m.sd = true; else { m.pts.set(g.w.fideId, (m.pts.get(g.w.fideId) || 0) + g.res); m.pts.set(g.b.fideId, (m.pts.get(g.b.fideId) || 0) + 1 - g.res); }
          pairs.set(k, m); }
        return pairs.size > 0 && [...pairs.values()].every(m => m.sd || Math.max(...m.pts.values()) > 2);
      };
      const over = !!d.round.finished && (!whole || settled());
      ev.ko.set(r.id, { phase, sudden: !whole && SUDDEN.test(r.name), final: over, games: over ? games.filter(g => g.res !== null) : games });
      if (over && !saved && !whole) await keep(r.id, { round: { finished: true }, games: d.games });
      if (!over) break;                         // later games of this phase haven't begun
    }
  }
}

const events = new Map();                   // event name -> {info, rounds: Map(number -> {final, games}), ...}
async function getEvent(name) {
  if (events.has(name)) return events.get(name);
  const r = await fetch(name + '.json', { cache: 'no-cache' });
  if (!r.ok) throw new DataError('missing', r.status);
  const info = await r.json();
  if (info.kind === 'rapid') try {                 // blitz strengths for a play-off; without them it uses the rapid ones
    const b = await fetch(name.replace('rapid', 'blitz') + '.json');
    if (b.ok) info.blitz = Object.fromEntries((await b.json()).players.map(p => [p.id, p.s]));
  } catch (e) { /* optional */ }
  const ev = { info, parts: new Map(), ko: new Map(), koTour: null, koAt: 0, tours: null, toursAt: 0, early: {}, backup: null, backupAt: 0, ok: null };
  events.set(name, ev);
  return ev;
}

/* Before the real pairings are out, Lichess may fill the next round with a copy of the one being played.
   Nobody meets the same opponent twice in a Swiss, so such a copy shows by its repeated pairings. */
function isCopy(ev, n, games) {
  const pair = (a, b) => [a, b].map(p => (p && (p.fideId || p.name)) || '').sort().join('|'), met = new Set();
  for (const part of ev.parts.values()) if (part.n < n) for (const g of part.games) met.add(pair(g.w, g.b));
  return games.filter(g => met.has(pair(g.players[0], g.players[1]))).length > games.length / 10;
}

/* Fetch what changed since the last time. Finished rounds are asked for only once. */
async function refresh(ev, progress) {
  if (!ev.info.live) return;
  const baked = new Set(Object.keys(ev.info.results || {}).map(Number));
  if (!ev.tours || now() - ev.toursAt > 60000) {
    const t = [];
    for (const id of ev.info.tours) t.push(await lichess(id));
    ev.tours = t; ev.toursAt = now();
    try { ev.early = (await (await fetch('pairings.json', { cache: 'no-cache' })).json())[ev.info.kind + ev.info.title.slice(-4)] || {}; }
    catch (e) { /* optional: pairings from Chess-Results, which has them hours before Lichess */ }
  }
  const todo = [];
  ev.tours.forEach((t, k) => {
    let next = true;                          // also look at the first round that hasn't started: pairings come early
    for (const r of t.rounds) {
      const m = /^Round (\d+)/.exec(r.name); if (!m || baked.has(+m[1])) continue;
      const key = k + ':' + m[1], old = ev.parts.get(key);
      if (old && old.final) continue;
      const started = r.ongoing || r.finished || r.startsAt <= now();
      if (!started && !next) continue;
      if (!started) { next = false; if (r.startsAt - now() > 3 * 3600e3) continue; }
      todo.push({ key, n: +m[1], id: r.id });
    }
  });
  todo.sort((a, b) => a.n - b.n);             // whole rounds first, in case Lichess stops answering
  let k = 0;
  for (const t of todo) {
    if (todo.length > 4) progress(++k, todo.length);
    let saved = await kept(t.id);
    if (saved && isCopy(ev, t.n, saved.games || [])) saved = null;
    const d = saved || await lichessRound(t.id), games = d.games || [];
    if (isCopy(ev, t.n, games)) { ev.parts.delete(t.key); continue; }   // not paired yet
    const all = games.length > 0 && games.every(g => g.status in RESULT);
    ev.parts.set(t.key, { n: t.n, final: all && !!d.round.finished, games: games.map(g => ({
      w: g.players[0], b: g.players[1], res: g.status in RESULT ? RESULT[g.status] : null, started: !!g.lastMove, id: g.id, round: t.id })) });
    if (!saved && ev.parts.get(t.key).final) await keep(t.id, { round: { finished: true }, games });
  }
  const left = n => ev.tours.some((_, k) => !(ev.parts.get(k + ':' + n) || {}).final);
  if (ev.info.koTour && !(left(ev.info.rounds) && !baked.has(ev.info.rounds))) await refreshKnockout(ev);
  ev.ok = now();
}

/* The Chess-Results copy of this event, if any; it never stops the page from working. */
async function refreshBackup(ev) {
  if (!ev.info.live || now() - ev.backupAt < BACKUP_EVERY) return;
  ev.backupAt = now();
  try {
    const r = await fetch(BACKUP, { signal: AbortSignal.timeout(15000) });
    if (r.ok) ev.backup = (await r.json())[ev.info.kind + ev.info.title.slice(-4)] || ev.backup;
  } catch (e) { /* keep the last copy */ }
}

/* Players and rounds in the form the simulator wants. Late entrants are added as they appear. */
function assemble(ev, upTo) {
  const B0 = ev.info.blitz || {}, players = ev.info.players.map(p => ({ ...p, blitz: p.id in B0 ? B0[p.id] - p.s : 0 })), index = new Map(players.map((p, i) => [p.id, i])), rounds = [];
  const [base, slope] = ev.info.fallback;
  const who = p => {
    const id = p.fideId || 'name:' + p.name;
    if (!index.has(id)) {
      index.set(id, players.length);
      players.push({ id, name: p.name, title: p.title || '', fed: p.fed || '', rating: p.rating || 0, games: 0, s: Math.round(base + slope * ((p.rating || 2350) - 2600)), sd: 45 });
    }
    return index.get(id);
  };
  const put = (n, g) => { (rounds[n - 1] = rounds[n - 1] || []).push(g); };
  for (const [n, games] of Object.entries(ev.info.results || {})) for (const [w, b, res] of games) put(+n, { w: who({ fideId: w }), b: who({ fideId: b }), res, started: true });
  const whole = n => ev.info.tours.every((_, k) => ev.parts.has(k + ':' + n));   // all boards loaded
  for (const part of ev.parts.values()) if (whole(part.n)) for (const g of part.games) {
    if (!g.w || !g.b || !g.w.name || !g.b.name) continue;
    const w = who(g.w), b = who(g.b), twin = (rounds[part.n - 1] || []).find(x => x.w === w && x.b === b);
    if (twin) { if (twin.res === null && g.res !== null) { twin.res = g.res; twin.started = true; } continue; }   // Lichess sometimes lists a game twice
    put(part.n, { w, b, res: g.res, started: g.started, url: `https://lichess.org/broadcast/-/-/${g.round}/${g.id}` });
  }
  // Chess-Results fills what Lichess doesn't have: whole rounds, and results of games that look unfinished there.
  // Once it has every result of a round, it also settles disagreements: it is the official list, and Lichess has had
  // wrong results (seven in round 18 of the Blitz 2026). Until then Lichess is ahead of this copy.
  let backup = null;
  const B = ev.backup, info = id => { const p = B.players[id] || []; return { fideId: +id, name: p[0], rating: p[1], title: p[2], fed: p[3] }; };
  if (B) for (const [n, games] of Object.entries(B.rounds)) {
    if (!rounds[n - 1]) {
      for (const [w, b, res] of games) put(+n, { w: who(info(w)), b: who(info(b)), res, started: res !== null });
      backup = B.updated;
      continue;
    }
    const found = new Map(games.map(([w, b, res]) => [w + '|' + b, res])), complete = games.length > 0 && games.every(g => g[2] !== null);
    for (const g of rounds[n - 1]) {
      if (g.res !== null && !complete) continue;
      const [w, b] = [players[g.w].id, players[g.b].id], res = found.get(w + '|' + b) ?? found.get(b + '|' + w);
      if (res == null) continue;
      const official = found.has(w + '|' + b) ? res : 1 - res;
      if (g.res === null) { g.started = true; backup = B.updated; }
      g.res = official;
    }
  }
  let next = 0; while (rounds[next]) next++;
  const over = next > 0 && rounds[next - 1].every(g => g.res !== null);
  if (over) for (const [w, b] of (ev.early || {})[next + 1] || []) put(next + 1, { w: who({ fideId: w }), b: who({ fideId: b }), res: null, started: false });
  const list = [];
  for (let r = 0; r < Math.min(rounds.length, upTo ?? Infinity); r++) { if (!rounds[r]) break; list.push(rounds[r]); }
  // Knockout games, as matches
  let ko = null;
  if (ev.info.kind === 'blitz') {
    ko = { semis: [], final: null, played: [] };
    const all = (ev.info.ko || []).map(([phase, sudden, w, b, res]) => ({ phase, sudden, w: who({ fideId: w }), b: who({ fideId: b }), res, started: true }));
    for (const p of ev.ko ? ev.ko.values() : []) for (const g of p.games) all.push({ ...g, phase: p.phase, sudden: p.sudden || g.sudden, w: who(g.w), b: who(g.b) });
    if (list.length === ev.info.rounds) for (const g of all) {
      if (g.phase === 'semi' ? upTo <= ev.info.rounds : upTo <= ev.info.rounds + 1) continue;
      let m = g.phase === 'final' ? ko.final : ko.semis.find(x => x.a === g.w || x.b === g.w);
      if (!m) { m = { a: g.w, b: g.b, games: [], sudden: null }; if (g.phase === 'final') ko.final = m; else ko.semis.push(m); }
      if (g.sudden) m.sudden = g; else m.games.push(g);
      if (g.res !== null) ko.played.push([g.w, g.b, g.res]);
    }
    if (ko.semis.length !== 2) ko.semis = [];
  }
  return { players, rounds: list, ko, backup };
}

/* The knockout matches of the current phase, with each side's chance of winning the match. */
function matches(ko, sim) {
  return (ko.final ? [ko.final] : ko.semis).map(m => {
    let x = 0, n = 0;
    for (const g of m.games) if (g.res !== null) { x += g.w === m.a ? g.res : 1 - g.res; n++; }
    const p = ko.final ? sim.win[m.a] : sim.top3[m.a];
    return { a: m.a, b: m.b, x, y: n - x, begun: m.games.length > 0, sudden: !!(m.sudden && (m.sudden.res !== null || m.sudden.started)), winner: decided(m), p };
  });
}

/* Chances to win as they stood after round r, for the chart: a smaller simulation, one round per request so the
   page's own updates never wait long. Only players with some chance are listed. */
const HISTORY_SIMS = 2000, HISTORY_LIMIT = 1500;
async function history(q) {
  const ev = await getEvent(q.event);
  configure(ev.info.kind);
  const { players, rounds, ko } = assemble(ev, q.history), st = buildState(players, rounds, ev.info.rounds);
  if (st.done < q.history || st.pending.length) return { r: q.history, win: null };   // not finished yet
  st.ko = ko;
  const sim = simulate(players, st, HISTORY_SIMS, HISTORY_LIMIT), win = {};
  players.forEach((p, i) => { if (sim.win[i] >= 0.0005) win[p.id] = +sim.win[i].toFixed(4); });
  return { r: q.history, win, sims: sim.sims };
}

const memory = new Map();
async function build(q, progress = () => {}, report = () => {}) {
  if (q.history != null) return history(q);
  const ev = await getEvent(q.event);
  let problem = null;
  try { await refresh(ev, progress); }
  catch (e) { if (!(e instanceof DataError)) throw e; problem = { kind: e.kind, code: e.code, since: ev.ok }; }
  await refreshBackup(ev);
  configure(ev.info.kind);
  const { players, rounds, ko, backup } = assemble(ev, q.round), total = ev.info.rounds, st = buildState(players, rounds, total);
  st.ko = ko;
  const place = standings(st), swissDone = st.done === total;
  let expected = false;
  if (ko && swissDone && !ko.semis.length) {       // pairings not published yet: 1 v 4 and 2 v 3
    const [a, b, c, d] = [1, 2, 3, 4].map(k => place.indexOf(k));
    ko.semis = [[a, d], [b, c]].map(([x, y]) => ({ a: x, b: y, games: [], sudden: null })); expected = true;
  }
  if (ko && swissDone && !ko.final && ko.semis.length === 2) {   // both semifinals decided: the final, before Lichess lists its games
    const w = ko.semis.map(decided);
    if (w.every(x => x >= 0)) { const [a, b] = place[w[0]] < place[w[1]] ? w : [w[1], w[0]]; ko.final = { a, b, games: [], sudden: null }; expected = true; }
  }
  const key = q.event + '|' + JSON.stringify([players.length, rounds.map(r => r.map(g => [g.w, g.b, g.res])), ko && [ko.semis, ko.final]]);
  let sim = memory.get(key);
  if (!sim) {
    sim = simulate(players, st, SIMS, TIME_LIMIT, report);
    if (memory.size >= 20) memory.delete(memory.keys().next().value);   // keep recent ones: going back a round is instant
    memory.set(key, sim);
  }
  const champion = ko && ko.final ? decided(ko.final) : -1, finished = ko ? champion >= 0 : swissDone;
  const next = ev.tours ? ev.tours[0].rounds.find(r => !r.finished && (!r.ongoing || r.startsAt > now()) && +(/\d+/.exec(r.name) || [0])[0] > st.done) : null;
  return {
    info: { kind: ev.info.kind, title: ev.info.title, section: ev.info.section, place: ev.info.place, rounds: total, asOf: ev.info.asOf, since: new Date(ev.info.since).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }), live: !!ev.info.live, starts: ev.info.starts, stored: Object.keys(ev.info.results || {}).length + (ev.info.ko ? 2 : 0) },
    swissDone, expected, matches: swissDone && ko ? matches(ko, sim) : null, phase: !swissDone || !ko ? '' : ko.final ? 'final' : 'semi',
    done: st.done, current: st.current, finished, partial: st.partial, problem, backup, now: now(), nextStart: next ? next.startsAt : null,
    sims: sim.sims, ms: sim.ms, winning: sim.winning,
    players: players.map((p, i) => ({ id: p.id, name: p.name, title: p.title, fed: p.fed, rating: p.rating, games: p.games, active: !!st.active[i], place: place[i],
      score: st.score[i], played: st.played[i], win: sim.win[i], top3: sim.top3[i], top10: sim.top10[i], expected: sim.expected[i], strength: sim.strength[i] })),
    games: (rounds[st.current - 1] || []).map(g => { const [p, d] = chances(sim.strength[g.w], sim.strength[g.b]); return { ...g, white: p - d / 2, draw: d, black: 1 - p - d / 2 }; }),
    path: players.map((_, i) => rounds.map(r => { const g = r.find(x => x.w === i || x.b === i); return g ? { o: g.w === i ? g.b : g.w, c: g.w === i ? 'w' : 'b', s: g.res === null ? null : g.w === i ? g.res : 1 - g.res } : null; })),
  };
}

// ---------- worker entry point ----------
if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  onmessage = async e => {
    const { id, q } = e.data;
    try { postMessage({ id, data: await build(q, (k, of) => postMessage({ id, progress: [k, of] }), part => postMessage({ id, part })) }); }
    catch (err) {
      if (!(err instanceof DataError)) console.error(err);
      postMessage({ id, data: { error: err instanceof DataError ? err.kind : 'internal' } });
    }
  };
}
