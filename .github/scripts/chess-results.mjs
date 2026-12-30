/* Reads pairings and results of the World Rapid and Blitz from Chess-Results and writes them as JSON, as a backup for
   the World page when the Lichess broadcast fails or lags. Browsers can't read Chess-Results themselves (it doesn't
   allow other sites to), so a scheduled GitHub Action runs this and publishes the file on the "data" branch.
   Usage: node chess-results.mjs <output file> [--all]   (--all: ignore the event dates, for testing) */
import { writeFileSync, readFileSync, existsSync } from 'node:fs';

// Events to follow, keyed like world/pairings.json; days are in UTC, with a day's margin either side.
const EVENTS = {
  rapid2026: { tnr: 1562607, from: '2026-12-25', to: '2026-12-30' },
  blitz2026: { tnr: 1562609, from: '2026-12-28', to: '2026-12-31' },
};
const SITE = 'https://s2.chess-results.com/', UA = 'scc-odds (github.com/Ghotrix/scc-odds)';
const out = process.argv[2], all = process.argv.includes('--all');
if (!out) { console.error('usage: node chess-results.mjs <output file> [--all]'); process.exit(2); }

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function page(tnr, query) {
  const url = `${SITE}tnr${tnr}.aspx?lan=1&turdet=YES&zeilen=99999&${query}`;
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });
      if (r.ok) { await sleep(1500); return await r.text(); }         // one page at a time, politely
      throw new Error('HTTP ' + r.status);
    } catch (e) { if (i === 2) throw new Error(`${url}: ${e.message}`); await sleep(5000); }
  }
}
const text = h => h.replace(/<[^>]*>/g, '').replace(/&frac12;/g, '½').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/\s*\*\)$/, '').trim();
/* Rows of the main table as lists of cell texts. */
function rows(html) {
  const t = /<table class="CRs1"[\s\S]*?<\/table>/.exec(html);
  if (!t) return [];
  return [...t[0].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map(m => [...m[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)].map(c => text(c[1])));
}
// White's points; a forfeit counts as played, as on the official standings.
const RESULT = { '1 - 0': 1, '0 - 1': 0, '½ - ½': 0.5, '+ - -': 1, '- - +': 0 };

async function follow(key, { tnr }) {
  const list = await page(tnr, 'art=0'), byNo = new Map(), players = {};
  for (const c of rows(list).slice(1)) {             // No., flag, title, name, FIDE ID, federation, rating
    const [no, , title, name, fide, fed, rating] = c;
    if (!/^\d+$/.test(no) || !/^\d+$/.test(fide)) continue;
    byNo.set(+no, +fide); players[fide] = [name, +rating || 0, title, fed];
  }
  if (!byNo.size) throw new Error(key + ': no players found');
  const paired = Math.max(0, ...[...list.matchAll(/art=2&amp;rd=(\d+)/g)].map(m => +m[1]));
  const rounds = {};
  for (let n = 1; n <= paired; n++) {
    const games = [], [head, ...body] = rows(await page(tnr, 'art=2&rd=' + n));
    // Columns by their headings: finished rounds get an extra PGN column at the end
    const wNo = head ? head.indexOf('No.') : -1, bNo = head ? head.lastIndexOf('No.') : -1, rNo = head ? head.indexOf('Result') : -1;
    if (wNo < 0 || bNo === wNo || rNo < 0) throw new Error(`${key} round ${n}: unexpected table headings ${JSON.stringify(head)}`);
    for (const c of body) {
      const w = byNo.get(+c[wNo]), b = byNo.get(+c[bNo]), res = c[rNo];
      if (!w || !b) continue;                        // byes and players not paired
      games.push([w, b, res in RESULT ? RESULT[res] : null]);
    }
    if (games.length) rounds[n] = games;
  }
  return { players, rounds };
}

const day = new Date().toISOString().slice(0, 10);
const data = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : {};
let changed = false, failed = false;
for (const [key, ev] of Object.entries(EVENTS)) {
  if (!all && (day < ev.from || day > ev.to)) continue;
  try {
    const got = await follow(key, ev), old = data[key];
    // Never lose a round: if one that was there comes back empty, keep the old copy
    for (const [n, games] of Object.entries(old ? old.rounds : {})) if (!got.rounds[n]) { got.rounds[n] = games; console.error(`${key} round ${n}: missing now, kept the earlier copy`); }
    const summary = Object.entries(got.rounds).map(([n, g]) => `${n}:${g.filter(x => x[2] !== null).length}/${g.length}`).join(' ');
    console.log(key, Object.keys(got.players).length, 'players, rounds', summary || 'none');
    if (!old || JSON.stringify([old.players, old.rounds]) !== JSON.stringify([got.players, got.rounds])) {
      data[key] = { updated: new Date().toISOString(), ...got }; changed = true;
    }
  } catch (e) { console.error(key, e.message); failed = true; }  // keep what was there; the next run tries again
}
if (changed) writeFileSync(out, JSON.stringify(data));
console.log(changed ? 'updated ' + out : 'no change');
if (failed && !changed) process.exitCode = 1;
