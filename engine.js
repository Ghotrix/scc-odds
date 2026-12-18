/* SCC live odds: match logic and simulator. Runs as a Web Worker so the page stays
   responsive. Same model as scc_predict.py / scc_live.py; keep the numbers in step. */
'use strict';

// ---------- match format and model settings ----------
const SEGS = ['5+1', '3+1', '1+1'];
const POOL = { '5+1': 'blitz', '3+1': 'blitz', '1+1': 'bullet' };
const TC = { '300+1': '5+1', '180+1': '3+1', '60+1': '1+1' };
// Minutes per game (mean, spread, minimum) fitted to 2026 SCC matches; draw = base draw rate.
const GAME = {
  '5+1': { mean: 11.15, std: 2.6, min: 4.0, draw: 0.36 },
  '3+1': { mean: 7.35, std: 1.3, min: 2.5, draw: 0.28 },
  '1+1': { mean: 3.85, std: 1.0, min: 1.4, draw: 0.26 },
};
const FORMATS = {
  75: { '5+1': 75, '3+1': 50, '1+1': 25 },
  90: { '5+1': 90, '3+1': 60, '1+1': 30 },
};
const WHITE_ADV = 25, TB_GAMES = 4, TB_TARGET = 2.5;

const SIMS = 40000, POLL = 15, BREAK_GAP = 90, MATCH_GAP = 45 * 60, QUIET_END = 20 * 60;
const RATING_K = 16, DEFAULT_RD = 35, LOOKBACK_MONTHS = 12, H2H_PRIOR = 8;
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

/* st: {score, tb, tb_games, segment, minutes_left, next_white}; ratings/rds: {blitz:[a,b], bullet:[a,b]} */
function simulate(minutes, st, ratings, rds, bias, n = SIMS, seed = 42) {
  const { u, normal } = rng(seed);
  const start = SEGS.indexOf(st.segment);          // -1 = tiebreak
  const reg = [0, 0], tb = [0, 0], arm = [0, 0], lines = new Map();
  let ties = 0, games = 0, s1 = 0, s2 = 0;
  const pw = new Float64Array(6), pd = new Float64Array(6);

  for (let i = 0; i < n; i++) {
    // True strengths for this simulated match (Glicko rating +- RD, plus any head-to-head edge).
    const d = {};
    for (const p of ['blitz', 'bullet'])
      d[p] = ratings[p][0] + rds[p][0] * normal() - ratings[p][1] - rds[p][1] * normal() + bias;
    for (let k = 0; k < 3; k++) for (let c = 0; c < 2; c++) {      // c=0: player 1 is White
      const diff = d[POOL[SEGS[k]]], e = expected((c ? -diff : diff) + WHITE_ADV);
      const dr = GAME[SEGS[k]].draw * 4 * e * (1 - e);
      pw[2 * k + c] = e - dr / 2; pd[2 * k + c] = dr;
    }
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
        clock -= Math.max(g.min, g.mean + g.std * normal());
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
    if (r.status === 404) { err = new ApiError('Player not found on Chess.com', true); wait = 0; }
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

/* Past SCC matches between these two players, excluding the one currently being tracked (identified
   by its first game's start time), for a small head-to-head nudge to the rating-based prediction. */
async function headToHead(p1, p2, excludeStart) {
  const d = new Date(now() * 1000); let y = d.getUTCFullYear(), m = d.getUTCMonth() + 1;
  const months = []; for (let i = 0; i < LOOKBACK_MONTHS; i++) { months.push([y, m]); [y, m] = before(y, m); }
  const byMonth = await Promise.all(months.map(([yy, mm]) => monthGames(p1, yy, mm).catch(() => [])));
  const opp = low(p2), games = byMonth.flat().filter(g => low(g.white) === opp || low(g.black) === opp)
    .sort((a, b) => a.start - b.start);
  let wins1 = 0, wins2 = 0;
  for (const gs of splitMatches(games)) {
    if (gs[0].start === excludeStart) continue;
    const st = deriveState(gs, p1, FORMATS[detectFormat(gs)]);
    if (st.winner === null) continue;
    if (st.winner === 0) wins1++; else wins2++;
  }
  return [wins1, wins2];
}

/* Elo-equivalent edge implied by a small head-to-head record, shrunk toward even (as if H2H_PRIOR
   wins apiece were already on the board) so a match or two barely moves the prediction and it takes
   a lopsided, repeated record to meaningfully override the rating-based estimate. */
function h2hDiff(wins1, wins2) {
  const n = wins1 + wins2;
  if (!n) return 0;
  const rate = (wins1 + H2H_PRIOR) / (n + 2 * H2H_PRIOR);
  return -400 * Math.log10(1 / rate - 1);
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
      return stats ? stats[j][pool].rating : null;
    });
  }
  return out;
}

const memo = new Map();
function predict(minutes, st, ratings, rds, bias) {
  if (st.winner !== null) return { p_win: [1 - st.winner, st.winner], done: true };
  const key = JSON.stringify([minutes, st.score, st.tb, st.tb_games, st.segment, st.minutes_left.toFixed(3), st.next_white, ratings, rds, bias]);
  if (!memo.has(key)) { if (memo.size > 3000) memo.clear(); memo.set(key, simulate(minutes, st, ratings, rds, bias)); }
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

  const statsP = Promise.all(players.map(playerStats));
  const namesP = Promise.all(players.map(async p => (await playerName(p)) || p));
  const h2hP = headToHead(p1, p2, games.length ? games[0].start : null);
  let stats = null, statsErr = null;
  try { stats = await statsP; }
  catch (e) { if (e.notFound) throw new ApiError('One of these usernames does not exist on Chess.com'); statsErr = e; }
  const names = await namesP, h2h = await h2hP, bias = h2hDiff(h2h[0], h2h[1]);
  const rd = {}, used = {}, scale = { 0: 0, 2: 2 }[q.rd] ?? 1;
  for (const p of ['blitz', 'bullet']) {
    rd[p] = [0, 1].map(j => (stats && stats[j][p].rd) || DEFAULT_RD);
    used[p] = rd[p].map(x => x * scale);
  }
  const ratingsFor = k => {
    const r = ratingsAt(k, games, players, stats);
    for (const p in r) for (const j of [0, 1]) {
      if (+q[p + (j + 1)]) r[p][j] = +q[p + (j + 1)];
      if (!r[p][j]) throw statsErr || new ApiError(`No ${p} rating available for ${players[j]}; type one in under Settings`);
    }
    return r;
  };

  const history = games.map((_, k) => predict(minutes, deriveState(games.slice(0, k), p1, minutes), ratingsFor(k), used, bias).p_win[0]);
  const st = deriveState(games, p1, minutes), ratings = ratingsFor(games.length), last = games[games.length - 1];
  // Seconds may remain on the 1+1 clock without another game being started.
  if (last && st.winner === null && st.segment === '1+1' && st.score[0] !== st.score[1] && now() - last.end > QUIET_END)
    Object.assign(st, { winner: st.score[1] > st.score[0] ? 1 : 0, status: 'finished', minutes_left: 0 });
  const prediction = predict(minutes, st, ratings, used, bias);
  history.push(prediction.p_win[0]);
  const whatIf = st.winner !== null ? [] : [['win1', 1], ['draw', 0.5], ['win2', 0]].map(([label, pts]) => ({
    label, p1: predict(minutes, deriveState([...games, nextGame(games, st, players, pts)], p1, minutes), ratings, used, bias).p_win[0] }));
  // Chess.com trouble: say which data is affected and since when.
  const failing = [...cache].filter(([k, c]) => c.err && c.err.problem && players.some(u => k.startsWith(low(u) + '/')));
  const worst = failing.find(([k]) => k.includes('/games/')) || failing[0];
  const problem = worst ? { ...worst[1].err.problem, what: worst[0].includes('/games/') ? 'games' : 'ratings', since: worst[1].ok } : null;
  const { rows, ...state } = st;
  return {
    players, names, h2h, format: fmt, state, prediction, history, what_if: whatIf, ratings, rd, api_games: apiGames, manual: codes,
    segments: SEGS.map(s => ({ name: s, minutes: minutes[s] })), last_end: last ? last.end : null, now: now(),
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
