/* SCC live odds: match logic and simulator. Runs as a Web Worker so the page stays
   responsive. */
'use strict';

// ---------- match format and model settings ----------
const SEGS = ['5+1', '3+1', '1+1'];
const POOL = { '5+1': 'blitz', '3+1': 'blitz', '1+1': 'bullet' };
const TC = { '300+1': '5+1', '180+1': '3+1', '60+1': '1+1' };
// Minutes per game (mean, spread, minimum) fitted to 43 SCC matches, 2024-2026; draw = base draw rate.
const GAME = {
  '5+1': { mean: 10.76, std: 2.07, min: 3.0, draw: 0.36 },
  '3+1': { mean: 6.98, std: 1.54, min: 2.0, draw: 0.28 },
  '1+1': { mean: 3.43, std: 1.13, min: 1.0, draw: 0.26 },
};
// Some matches are quick or slow throughout: spread of a match's own pace around those means. The 2026-27
// season runs about 5% slow over its first 10 matches; half of that is assumed to last. Revisit each season.
const PACE_SPREAD = 0.06, SEASON_PACE = 1.03;
const FORMATS = {
  75: { '5+1': 75, '3+1': 50, '1+1': 25 },
  90: { '5+1': 90, '3+1': 60, '1+1': 30 },
};
const WHITE_ADV = 25, TB_GAMES = 4, TB_TARGET = 2.5;

const SIMS = 40000, POLL = 15, BREAK_GAP = 90, MATCH_GAP = 45 * 60, QUIET_END = 20 * 60, STOPPED = 2 * 3600;
const RATING_K = 16, DEFAULT_RD = 35, LOOKBACK_MONTHS = 12;
/* Strength model, fitted to 77 matches with 5+1, 3+1 and 1+1 segments (2024-2026; about half SCC, where
   refitting gives nearly the same values) using only what was known at kickoff.
   GAP: share of a rating gap that shows up over the board. H2H_K: games of "even" evidence the
   head-to-head is weighed against. POOL_K: the same for a player with few blitz or bullet games.
   SPREAD, RHO: uncertainty (Elo) of the blitz and bullet edges, and how far they move together. */
const HISTORY_DAYS = 180, GAP = 0.65, H2H_K = 50, POOL_K = 20, SPREAD = 60, RHO = 0.5;
const API = 'https://api.chess.com/pub/player/';

let now = () => Date.now() / 1000;
const low = s => s.toLowerCase();
const expected = d => 1 / (1 + Math.pow(10, -d / 400));

// ---------- simulator ----------
function rng(seed) {                       // mulberry32 + Box-Muller
  let a = seed >>> 0, spare = null;
  const u = () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const normal = () => {
    if (spare !== null) { const s = spare; spare = null; return s; }
    const r = Math.sqrt(-2 * Math.log(1 - u())), th = 2 * Math.PI * u();
    spare = r * Math.sin(th);
    return r * Math.cos(th);
  };
  return { u, normal };
}

/* st: {score, tb, tb_games, segment, minutes_left, next_white}; edge: see edgeAt(); pace: see paceAt() */
function simulate(minutes, st, edge, pace, n = SIMS, seed = 42) {
  const { u, normal } = rng(seed);
  const start = SEGS.indexOf(st.segment);          // -1 = tiebreak
  const reg = [0, 0], tb = [0, 0], arm = [0, 0], lines = new Map();
  let ties = 0, games = 0, s1 = 0, s2 = 0;
  const pw = new Float64Array(6), pd = new Float64Array(6);

  const [[v1, cov], [, v2]] = edge.cov, l1 = Math.sqrt(v1), l21 = l1 ? cov / l1 : 0, l2 = Math.sqrt(Math.max(0, v2 - l21 * l21));
  for (let i = 0; i < n; i++) {
    // Player 1's true edge in this simulated match; blitz and bullet are correlated.
    const z = normal(), d = { blitz: edge.mean[0] + l1 * z, bullet: edge.mean[1] + l21 * z + l2 * normal() };
    for (let k = 0; k < 3; k++) for (let c = 0; c < 2; c++) {      // c=0: player 1 is White
      const diff = d[POOL[SEGS[k]]], e = expected((c ? -diff : diff) + WHITE_ADV);
      const dr = GAME[SEGS[k]].draw * 4 * e * (1 - e);
      pw[2 * k + c] = e - dr / 2; pd[2 * k + c] = dr;
    }
    const speed = pace.mean + pace.sd * normal();
    let a = st.score[0], b = st.score[1], white = st.next_white;
    const play = k => {                            // points for player 1
      const x = u(), j = 2 * k + white;
      const w = x < pw[j] ? 1 : x < pw[j] + pd[j] ? 0.5 : 0;
      const pts = white ? 1 - w : w;
      white = 1 - white; games++;
      return pts;
    };
    if (start >= 0) for (let k = start; k < 3; k++) {
      const g = GAME[SEGS[k]];
      let clock = k === start ? st.minutes_left : minutes[SEGS[k]];
      while (clock > 0) {
        const p = play(k); a += p; b += 1 - p;
        clock -= Math.max(g.min, g.mean * speed + g.std * normal());
      }
    }
    s1 += a; s2 += b;
    const key = a + '|' + b; lines.set(key, (lines.get(key) || 0) + 1);
    if (a !== b) { reg[a > b ? 0 : 1]++; continue; }
    ties++;
    let t1 = st.tb[0], t2 = st.tb[1];
    for (let g = st.tb_games; g < TB_GAMES && t1 < TB_TARGET && t2 < TB_TARGET; g++) {
      const p = play(2); t1 += p; t2 += 1 - p;
    }
    if (t1 !== t2) tb[t1 > t2 ? 0 : 1]++;
    else arm[u() < expected(d.bullet) ? 0 : 1]++;  // Armageddon
  }
  const win = (reg[0] + tb[0] + arm[0]) / n;
  return {
    p_win: [win, 1 - win], p_tie: ties / n, exp_score: [s1 / n, s2 / n], exp_games_left: games / n,
    top_lines: [...lines].sort((x, y) => y[1] - x[1]).slice(0, 8)
      .map(([k, c]) => [...k.split('|').map(Number), c / n]),
  };
}

// ---------- Chess.com public API (cached, polite) ----------
class ApiError extends Error {
  constructor(msg, notFound = false, problem = null) { super(msg); this.notFound = notFound; this.problem = problem; }
}
const cache = new Map();

/* A connection problem, worded for the visitor by the page. Kinds: server (Chess.com is
   failing), limited (it refuses us for now), unreachable (only Chess.com fails), offline. */
const trouble = (kind, code = null) => new ApiError('Chess.com problem', false, { kind, code });

/* Browsers hide the status of many failed requests, so find out whose side it is on. */
async function diagnose(url) {
  if (navigator.onLine === false) return trouble('offline');
  const probe = (u, o) => fetch(u, { cache: 'no-store', signal: AbortSignal.timeout(10000), ...o }).then(() => true, () => false);
  if (await probe(url, { mode: 'no-cors' })) return trouble('server');      // it answers, but not properly
  return trouble(await probe(self.location.href, { method: 'HEAD' }) ? 'unreachable' : 'offline');
}

async function get(path, maxAge = POLL) {
  let c = cache.get(path);
  if (c) {
    const age = c.err && !c.err.notFound ? Math.min(maxAge, POLL) : maxAge;
    if (now() - c.at < age) { if (c.data) return c.data; throw c.err; }
  }
  const old = c ? c.data : null;
  let err, wait = 45;
  try {
    const r = await fetch(API + path, { signal: AbortSignal.timeout(20000) });
    if (r.ok) {
      const data = await r.json();
      cache.set(path, { at: now(), ok: now(), data, err: null });
      return data;
    }
    // Chess.com also answers 404 when it fails internally; only the message tells that from a missing player.
    const missing = r.status === 404 && !/internal error/i.test(await r.text());
    if (missing) { err = new ApiError('Player not found on Chess.com', true); wait = 0; }
    else {
      const limited = r.status === 429 || r.status === 403;
      err = trouble(limited ? 'limited' : 'server', r.status);
      if (limited) wait = 300;
    }
  } catch (e) { err = e instanceof SyntaxError ? trouble('server') : await diagnose(API + path); }
  cache.set(path, { at: now() + wait, ok: c ? c.ok : null, data: old, err });   // keep the last good data
  if (old) return old;
  throw err;
}

function parseGame(g) {
  if (!TC[g.time_control] || g.rules !== 'chess' || !g.pgn) return null;
  const h = {};
  for (const m of g.pgn.matchAll(/\[(\w+) "([^"]*)"\]/g)) h[m[1]] = m[2];
  const pts = { '1-0': 1, '0-1': 0, '1/2-1/2': 0.5 }[h.Result];
  const start = Date.parse(`${(h.UTCDate || '').replace(/\./g, '-')}T${h.UTCTime}Z`) / 1000;
  if (pts === undefined || !start) return null;
  return { seg: TC[g.time_control], url: g.url, start, end: g.end_time,
    white: g.white.username, black: g.black.username, wr: g.white.rating, br: g.black.rating, white_pts: pts };
}

let monthGames = async (user, y, m) => {
  const d = new Date(now() * 1000), past = y * 12 + m < d.getUTCFullYear() * 12 + d.getUTCMonth() + 1;
  const raw = await get(`${low(user)}/games/${y}/${String(m).padStart(2, '0')}`, past ? 3600 : POLL);
  return (raw.games || []).map(parseGame).filter(Boolean).sort((a, b) => a.start - b.start);
};
let playerStats = async user => {
  const d = await get(low(user) + '/stats'), out = {};
  for (const p of ['blitz', 'bullet']) {
    const l = (d['chess_' + p] || {}).last || {};
    out[p] = { rating: l.rating || null, rd: l.rd || null };
  }
  return out;
};
/* Real name from the player's public profile, if they set one. */
let playerName = async user => {
  try { return (await get(low(user), 3600)).name || null; } catch (e) { return null; }
};
const orEmpty = p => p.catch(e => { if (e.notFound) return []; throw e; });   // no games that month
const before = (y, m) => (m > 1 ? [y, m - 1] : [y - 1, 12]);

async function lastMatchMonth(user) {
  const d = new Date(now() * 1000);
  let y = d.getUTCFullYear(), m = d.getUTCMonth() + 1;
  for (let i = 0; i < LOOKBACK_MONTHS; i++) {
    [y, m] = before(y, m);
    const games = await orEmpty(monthGames(user, y, m));
    const key = g => [g.white, g.black].sort().join('|');
    const pairs = games.filter(g => g.seg === '5+1').map(key);
    const real = pairs.filter(p => pairs.filter(q => q === p).length >= 3);
    if (real.length) return games.filter(g => key(g) === real[real.length - 1]);
  }
  return [];
}

/* Group a chronological game list into matches: a new one starts after a long gap or when the
   segment order resets (a fresh 5+1 after a 1+1, say). */
function splitMatches(games) {
  const out = [];
  for (const g of games) {
    const last = out[out.length - 1], l = last && last[last.length - 1];
    if (l && (g.start - l.end > MATCH_GAP || SEGS.indexOf(g.seg) < SEGS.indexOf(l.seg))) out.push([g]);
    else if (last) last.push(g); else out.push([g]);
  }
  return out;
}

async function findMatch(p1, p2, date) {
  const when = date ? new Date(date + 'T00:00:00Z') : new Date(now() * 1000);
  const y = when.getUTCFullYear(), m = when.getUTCMonth() + 1;
  let games = await orEmpty(monthGames(p1, y, m));
  if (when.getUTCDate() === 1) games = (await orEmpty(monthGames(p1, ...before(y, m)))).concat(games);
  const me = low(p1), opp = g => (low(g.white) === me ? g.black : g.white);
  if (date) games = games.filter(g => new Date(g.start * 1000).toISOString().slice(0, 10) === date);
  if (!p2) {
    let first = games.filter(g => g.seg === '5+1');
    if (!first.length && !date) { games = await lastMatchMonth(p1); first = games.filter(g => g.seg === '5+1'); }
    if (!first.length) throw new ApiError(`No 5+1 match found for ${p1} `
      + (date ? 'on that date. ' : `in the last ${LOOKBACK_MONTHS} months. `)
      + 'Check the spelling, or if a match is about to start, enter the opponent too.');
    p2 = opp(first[first.length - 1]);
  }
  const groups = splitMatches(games.filter(g => low(opp(g)) === low(p2)));
  const match = groups[groups.length - 1] || [];
  if (date && !match.length) throw new ApiError(`No match between ${p1} and ${p2} found on ${date} (UTC)`);
  if (match.length) { const g = match[0]; [p1, p2] = low(g.white) === me ? [g.white, g.black] : [g.black, g.white]; }
  return [p1, p2, match];
}

/* Both players' rated blitz and bullet games in the months before kickoff: average and latest rating and
   number of games per pool, and the games they played each other (points, and what ratings predicted). */
const histories = new Map(), oldMonths = new Set();
async function history(players, kickoff) {
  const key = low(players.join('|')) + '|' + (kickoff || Math.floor(now() / 3600));   // not started: refresh hourly
  if (histories.has(key)) return histories.get(key);
  const until = kickoff || now(), from = until - HISTORY_DAYS * 86400, months = [];
  const first = new Date(from * 1000), d = new Date(until * 1000);
  for (let y = d.getUTCFullYear(), m = d.getUTCMonth() + 1; y * 12 + m >= first.getUTCFullYear() * 12 + first.getUTCMonth() + 1; [y, m] = before(y, m)) months.push([y, m]);
  let complete = true;
  const out = { avg: { blitz: [null, null], bullet: [null, null] }, last: { blitz: [null, null], bullet: [null, null] }, n: { blitz: [0, 0], bullet: [0, 0] }, h2h: { points: [0, 0], expected: 0 } };
  await Promise.all(players.map(async (user, j) => {
    const me = low(user), sum = { blitz: 0, bullet: 0 }, latest = { blitz: 0, bullet: 0 };
    for (const [y, m] of months) {                 // one at a time: Chess.com limits parallel requests
      const path = `${me}/games/${y}/${String(m).padStart(2, '0')}`;
      if (y !== months[0][0] || m !== months[0][1]) oldMonths.add(path);
      let raw;
      try { raw = await get(path, 3600); } catch (e) { if (!e.notFound) complete = false; continue; }
      for (const g of raw.games || []) {
        const pool = g.time_class;
        if (!g.rated || g.rules !== 'chess' || !(pool in sum) || g.end_time >= until || g.end_time < from) continue;
        const isW = low(g.white.username) === me, mine = isW ? g.white : g.black, other = isW ? g.black : g.white;
        sum[pool] += mine.rating; out.n[pool][j]++;
        if (g.end_time > latest[pool]) { latest[pool] = g.end_time; out.last[pool][j] = mine.rating; }
        if (j === 0 && low(other.username) === low(players[1])) {
          const pts = mine.result === 'win' ? 1 : other.result === 'win' ? 0 : 0.5;
          out.h2h.points[0] += pts; out.h2h.points[1] += 1 - pts;
          out.h2h.expected += expected(mine.rating - other.rating + (isW ? WHITE_ADV : -WHITE_ADV));
        }
      }
    }
    for (const p in sum) if (out.n[p][j]) out.avg[p][j] = sum[p] / out.n[p][j];
  }));
  if (complete) {                                  // otherwise a later poll retries what is missing
    histories.set(key, out);
    for (const path of oldMonths) cache.delete(path);   // months of games are large; keep the summary only
  }
  return out;
}

// ---------- match state from the list of finished games ----------
/* Minutes of segment clock used. It runs through the few seconds between games but is
   paused during the mid-segment break. */
function playClock(gs) {
  let t = 0;
  gs.forEach((g, i) => {
    t += g.end - g.start;
    if (i) { const gap = g.start - gs[i - 1].end; if (gap > 0 && gap <= BREAK_GAP) t += gap; }
  });
  return t / 60;
}

function detectFormat(games) {
  return SEGS.slice(0, 2).some(s => {
    const gs = games.filter(g => g.seg === s);
    return gs.length > 1 && playClock(gs.slice(0, -1)) > FORMATS[75][s];
  }) ? '90' : '75';
}

function deriveState(games, p1, minutes) {
  const me = low(p1), score = [0, 0], tb = [0, 0], reg = { '5+1': [], '3+1': [], '1+1': [] }, rows = [];
  let tbN = 0, winner = null;
  for (const g of games) {
    const isW = low(g.white) === me, pts = isW ? g.white_pts : 1 - g.white_pts;
    const inTb = g.seg === '1+1' && reg['1+1'].length && playClock(reg['1+1']) >= minutes['1+1'] && score[0] === score[1];
    let phase = g.seg;
    if (inTb || tbN) {
      phase = 'tiebreak';
      if (Math.max(...tb) < TB_TARGET && tbN < TB_GAMES) {
        tb[0] += pts; tb[1] += 1 - pts; tbN++;
        if (Math.max(...tb) >= TB_TARGET) winner = tb[1] > tb[0] ? 1 : 0;
      } else if (winner === null) winner = isW !== (g.white_pts === 1) ? 1 : 0;   // Armageddon: draw = Black
    } else { score[0] += pts; score[1] += 1 - pts; reg[g.seg].push(g); }
    rows.push({ phase, score: [...score], tb: [...tb], pts });
  }
  let segment = '5+1', left = minutes['5+1'], status = 'pre', next = 0;
  if (games.length) {
    status = 'live';
    segment = [...SEGS].reverse().find(s => reg[s].length);
    left = minutes[segment] - playClock(reg[segment]);
    while (left <= 0 && segment !== '1+1') { segment = SEGS[SEGS.indexOf(segment) + 1]; left = minutes[segment]; }
    if (left <= 0) {
      left = 0;
      if (score[0] !== score[1]) winner = score[1] > score[0] ? 1 : 0; else segment = 'tiebreak';
    }
    if (winner !== null) status = 'finished';
    next = low(games[games.length - 1].white) === me ? 1 : 0;
  }
  const r = reg[segment] || [];
  const hadBreak = r.some((g, i) => i && g.start - r[i - 1].end > BREAK_GAP);
  return { score, tb, tb_games: tbN, segment, minutes_left: left, next_white: next, status, winner, rows,
    segment_started: segment === 'tiebreak' || r.length > 0,
    break_likely: (segment === '5+1' || segment === '3+1') && r.length > 0 && !hadBreak && left <= 0.53 * minutes[segment] };
}

/* Is the match over although some 1+1 clock seems to be left? The clock is an estimate, so its last minute may
   not bring another game. With more left, silence only means that Chess.com lists the games late: it has been
   over 20 minutes between the last 3+1 game and the first 1+1 game listed. A match that really stopped early is
   recognised after two hours. */
function quietEnd(st, last, t) {
  if (!last || st.winner !== null || st.segment !== '1+1' || st.score[0] === st.score[1]) return false;
  const decided = st.segment_started && st.minutes_left < 1 && Math.abs(st.score[0] - st.score[1]) > 1;   // one game can't turn it
  return t - last.end > (decided ? QUIET_END : STOPPED);
}

// ---------- ratings and prediction ----------
function ratingsAt(k, games, players, stats) {
  const out = {};
  for (const pool of ['blitz', 'bullet']) {
    const all = games.map((g, i) => [g, i]).filter(([g]) => POOL[g.seg] === pool && g.wr !== undefined);
    const done = all.filter(([, i]) => i < k);
    out[pool] = players.map((u, j) => {
      const isW = g => low(g.white) === low(u);
      if (done.length) { const g = done[done.length - 1][0]; return isW(g) ? g.wr : g.br; }
      if (all.length) {                            // undo the first game's rating change
        const g = all[0][0], delta = RATING_K * (g.white_pts - expected(g.wr - g.br));
        return isW(g) ? g.wr - delta : g.br + delta;
      }
      return stats[j][pool].rating;
    });
  }
  return out;
}

/* Player 1's edge at kickoff, in Elo: {mean: [blitz, bullet], cov}. Long-run average ratings beat the
   latest snapshot, and gaps between top players overstate the difference, so they are shrunk. */
function kickoffEdge(avg, n, h2h, spread = SPREAD) {
  const gap = ['blitz', 'bullet'].map(p => avg[p][0] - avg[p][1]);
  const trust = ['blitz', 'bullet'].map(p => { const k = Math.min(...n[p]); return k / (k + POOL_K); });
  const games = h2h.points[0] + h2h.points[1];
  const direct = 4 * 400 / Math.LN10 * (h2h.points[0] - h2h.expected) / (games + H2H_K);
  const mean = [0, 1].map(i => {                   // a thin pool leans on the other one
    const lean = (1 - trust[i]) * trust[1 - i];
    return GAP * (gap[i] * (1 - lean) + gap[1 - i] * lean) + direct;
  });
  const v = spread * spread;
  return { mean, cov: [[v, RHO * v], [RHO * v, v]] };
}

/* The edge after the games of this match (Bayesian update; each game also informs the other pool). */
function edgeAt(start, games, p1) {
  let { mean, cov } = start;
  for (const g of games) {
    const i = POOL[g.seg] === 'blitz' ? 0 : 1, isW = low(g.white) === low(p1);
    const e = expected(mean[i] + (isW ? WHITE_ADV : -WHITE_ADV)), pts = isW ? g.white_pts : 1 - g.white_pts;
    const slope = Math.LN10 / 400 * e * (1 - e), noise = e * (1 - e) * (1 - GAME[g.seg].draw);
    const k = cov.map(r => r[i] * slope / (slope * slope * cov[i][i] + noise)), row = cov[i];
    mean = mean.map((x, a) => x + k[a] * (pts - e));
    cov = cov.map((r, a) => r.map((x, b) => x - k[a] * slope * row[b]));
  }
  return { mean, cov };
}

/* This match's pace (1 = usual game lengths) after its finished games; typed results have no real length. */
function paceAt(games) {
  let weight = 1 / PACE_SPREAD ** 2, sum = weight * SEASON_PACE;
  for (const g of games) {
    if (g.wr === undefined) continue;
    const { mean, std } = GAME[g.seg], w = (mean / std) ** 2;
    weight += w; sum += w * ((g.end - g.start) / 60 + 0.05) / mean;   // 3 s between games
  }
  return { mean: sum / weight, sd: Math.sqrt(1 / weight) };
}

const memo = new Map();
function predict(minutes, st, edge, pace) {
  if (st.winner !== null) return { p_win: [1 - st.winner, st.winner], done: true };
  const key = JSON.stringify([minutes, st.score, st.tb, st.tb_games, st.segment, st.minutes_left.toFixed(3), st.next_white, edge, pace]);
  if (!memo.has(key)) { if (memo.size > 3000) memo.clear(); memo.set(key, simulate(minutes, st, edge, pace)); }
  return memo.get(key);
}

/* Append a made-up next game (a typed result, or a what-if). pts = points for player 1. */
function nextGame(games, st, players, pts, extra) {
  const seg = st.segment === 'tiebreak' ? '1+1' : st.segment, len = GAME[seg].mean * 60;
  const t = games.length ? games[games.length - 1].end + 3 : now() - len;
  return { seg, start: t, end: t + len, white: players[st.next_white], black: players[1 - st.next_white],
    white_pts: st.next_white === 0 ? pts : 1 - pts, ...extra };
}

const seen = {};
function publishDelay(players, games) {            // how late Chess.com lists finished games
  const key = low(players.join('|')), r = seen[key] || (seen[key] = { at: 0, n: null, d: [] });
  if (r.n !== null && now() - r.at < 60 && games.length === r.n + 1) r.d.push(now() - games[games.length - 1].end);
  r.at = now(); r.n = games.length;
  const s = r.d.slice(-5).sort((a, b) => a - b);
  return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : null;
}

async function build(q) {
  const name = /^[A-Za-z0-9_-]{2,40}$/, date = q.date || null;
  let p1 = (q.p1 || '').trim(), p2 = (q.p2 || '').trim() || null, games;
  if (!name.test(p1) || (p2 && !name.test(p2))) throw new ApiError('Enter a valid Chess.com username');
  if (date && !/^\d{4}-\d\d-\d\d$/.test(date)) throw new ApiError('The date must look like 2026-12-16');
  [p1, p2, games] = await findMatch(p1, p2, date);
  const players = [p1, p2], apiGames = games.length, delay = publishDelay(players, games);
  const fmt = FORMATS[q.format] ? q.format : detectFormat(games), minutes = FORMATS[fmt];

  // Typed results only stand in for games the API has not listed yet.
  const codes = (q.manual || '').replace(/[^1d0]/g, '').slice(Math.max(0, apiGames - (+q.manual_base || 0)));
  games = [...games];
  for (const c of codes) {
    const s = deriveState(games, p1, minutes);
    if (s.winner !== null) break;
    games.push(nextGame(games, s, players, { 1: 1, d: 0.5, 0: 0 }[c], { manual: true }));
  }

  let statsErr = null;
  const statsP = Promise.all(players.map(u => playerStats(u).catch(e => { statsErr = e; return null; })));
  const namesP = Promise.all(players.map(async p => (await playerName(p)) || p));
  const pastP = history(players, apiGames ? games[0].start : null);
  const current = await statsP, names = await namesP, past = await pastP;
  if (statsErr && statsErr.notFound) throw new ApiError('One of these usernames does not exist on Chess.com');
  // Without a player's current ratings, the ones after their latest games do just as well.
  const stats = current.map((s, j) => Object.fromEntries(['blitz', 'bullet'].map(p =>
    [p, { rating: (s && s[p].rating) || past.last[p][j], rd: s && s[p].rd }])));
  const rd = {}, scale = { 0: 0, 2: 2 }[q.rd] ?? 1;
  for (const p of ['blitz', 'bullet']) {
    rd[p] = [0, 1].map(j => stats[j][p].rd || DEFAULT_RD);
  }
  const ratingsFor = k => {
    const r = ratingsAt(k, games, players, stats);
    for (const p in r) for (const j of [0, 1]) {
      if (+q[p + (j + 1)]) r[p][j] = +q[p + (j + 1)];
      if (!r[p][j]) throw statsErr || new ApiError(`No ${p} rating available for ${players[j]}; type one in under Settings`);
    }
    return r;
  };

  // Ratings typed under Settings win; without recent games in a pool, use the rating at kickoff.
  const atStart = ratingsFor(0), avg = {};
  for (const p in atStart) avg[p] = [0, 1].map(j => +q[p + (j + 1)] || past.avg[p][j] || atStart[p][j]);
  const start = kickoffEdge(avg, past.n, past.h2h, SPREAD * scale);
  const predictAfter = gs => predict(minutes, deriveState(gs, p1, minutes), edgeAt(start, gs, p1), paceAt(gs));

  const curve = games.map((_, k) => predictAfter(games.slice(0, k)).p_win[0]);
  const st = deriveState(games, p1, minutes), ratings = ratingsFor(games.length), last = games[games.length - 1];
  if (quietEnd(st, last, now()))
    Object.assign(st, { winner: st.score[1] > st.score[0] ? 1 : 0, status: 'finished', minutes_left: 0 });
  const prediction = predict(minutes, st, edgeAt(start, games, p1), paceAt(games));
  // Once it is over: after how many games the final score (before any tiebreak) was the likeliest one.
  const called = st.winner === null ? [] : games.flatMap((_, k) => {
    const t = (predictAfter(games.slice(0, k)).top_lines || [])[0];
    return t && t[0] === st.score[0] && t[1] === st.score[1] ? [k] : [];
  });
  curve.push(prediction.p_win[0]);
  const whatIf = st.winner !== null ? [] : [['win1', 1], ['draw', 0.5], ['win2', 0]].map(([label, pts]) => ({
    label, p1: predictAfter([...games, nextGame(games, st, players, pts)]).p_win[0] }));
  // Chess.com trouble: only missing games matter here, as ratings can come from the games too.
  const failing = [...cache].find(([k, c]) => c.err && c.err.problem && !oldMonths.has(k) && players.some(u => k.startsWith(low(u) + '/games/')));
  const problem = failing ? { ...failing[1].err.problem, since: failing[1].ok } : null;
  const { rows, ...state } = st;
  return {
    called, players, names, h2h: past.h2h.points, avg, format: fmt, state, prediction, history: curve, what_if: whatIf, ratings, rd, api_games: apiGames, manual: codes,
    segments: SEGS.map(s => ({ name: s, minutes: minutes[s] })), first_start: last ? games[0].start : null, last_end: last ? last.end : null, now: now(),
    api_delay: delay, problem,
    games: games.map((g, i) => ({ ...rows[i], white: g.white, url: g.url, manual: !!g.manual, minutes: (g.end - g.start) / 60 })),
  };
}

// ---------- worker entry point ----------
if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  onmessage = async e => {
    try { postMessage({ id: e.data.id, data: await build(e.data.q) }); }
    catch (err) {
      if (!(err instanceof ApiError)) console.error(err);
      postMessage({ id: e.data.id, data: { error: err instanceof ApiError ? err.message : 'Something went wrong: ' + err.message, problem: err.problem || null } });
    }
  };
}
