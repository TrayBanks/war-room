#!/usr/bin/env node
// The "This week" card, computed: lock calls for both lineups, Tray's next moves (lock now, bench swaps, conditional
// swaps, injury checks), projected totals and the live-week projection the season sim uses.
//   node tools/week_page.js data/live/week_<date>.json   -> data/live/week_page_<date>.json, data/live/weekproj_<date>.json
// Locks: Sleeper's API doesn't expose them, so they come from (1) data/locks.json {"<week>": [player ids]} for locks
// Tray told us about, and (2) inference: once a starter has played again, Sleeper's counted points (starters_points)
// matching an earlier game instead of his latest one means that earlier game is locked. The page also lets him mark
// a lock on his phone.
const fs = require("fs"), path = require("path"), vm = require("vm");
const base = path.join(__dirname, "..");
const ctx = {}; vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(base, "extension/data.js"), "utf8") + ";this.WR_DATA=WR_DATA;", ctx);
const D = ctx.WR_DATA;
global.WR_DEFAULT_Z = D.league.lock.z;
const L = require(path.join(base, "extension/lock.js"));
const Z = D.league.lock.z, POOL = D.league.lock.pool_cv;
const byId = Object.fromEntries(D.players.map((p) => [String(p.id), p]));
// rest-of-season per-game values from tools/values.js (last season + preseason + this season), when the refresh made them
const valFile = path.join(base, "reports", `values_${path.basename(process.argv[2]).replace(/^week_|\.json$/g, "")}.json`);
const VAL = fs.existsSync(valFile) ? JSON.parse(fs.readFileSync(valFile, "utf8")) : null;
const vEst = (id) => { if (!VAL || !VAL.players[id]) return null; return VAL.players[id][VAL.cols.indexOf("est")]; };

const file = process.argv[2];
const W = JSON.parse(fs.readFileSync(file, "utf8"));
const locksFile = path.join(base, "data", "locks.json");
const told = (fs.existsSync(locksFile) ? JSON.parse(fs.readFileSync(locksFile, "utf8")) : {})[String(W.week)] || {};
const manual = new Map(Array.isArray(told) ? told.map((id) => [String(id), ""]) : Object.entries(told).map(([id, d]) => [String(id), d || ""]));
const today = W.today;
const DAY = (iso) => new Date(iso + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
const DAYL = (iso) => new Date(iso + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
const schedule = W.games.map(([date, home, away, status]) => ({ date, home, away, status }));
const gamesOf = (team) => schedule.filter((g) => g.home === team || g.away === team).sort((a, b) => a.date.localeCompare(b.date));
const vsText = (team, g) => `${DAY(g.date)} ${g.home === team ? "vs" : "at"} ${g.home === team ? g.away : g.home}`;
const f1 = (x) => (Math.round(x * 10) / 10).toFixed(1);
const SLOT_OK = { PG: ["PG"], SG: ["SG"], G: ["PG", "SG"], SF: ["SF"], PF: ["PF"], F: ["SF", "PF"], C: ["C"], UTIL: null };
const fits = (slot, pos) => !SLOT_OK[slot] || pos.some((p) => SLOT_OK[slot].includes(p));

function player(id) {
  const p = byId[id], live = W.P[id] || [];
  const mu = vEst(id) != null ? vEst(id) : p ? p.f : live[4] || 12;
  return { id, n: live[0] || (p && p.n) || id, team: live[1] || (p && p.t), pos: (live[2] || (p ? p.p.join("/") : "")).split("/").filter(Boolean),
    inj: live[3] || "", mu, cv: p ? p.cv : POOL, rest: p ? p.rest : 0.1, known: !!p };
}
const statsOf = (ids) => W.rows.filter((r) => ids.includes(r[0])).map(([player_id, date, team, pts, sp]) => ({ player_id, date, team, pts_std: pts || 0, sp: sp || 0 }));
const WKL = require(path.join(base, "tools", "lockweek.js"));
const side = (team, risk, manualLocks) => WKL.analyzeSide({ L, starters: team.starters, points: team.starters_points, slots: W.slots, player, schedule,
  stats: statsOf(team.starters), today, manual: manualLocks || new Map(), unsure: team.unsure || [], risk, z: Z });

let me = side(W.me, "even", manual), op = W.opp ? side(W.opp, "even") : null;
const diff = op ? me.exp - op.exp : 0;
// win odds by simulating each starter from where he stands (locked score, or his remaining games under each mode's lock lines)
const sim = WKL.matchupOdds({ L, z: Z, mine: (r) => side(W.me, r, manual).res.rows, opp: op ? op.res.rows : null });
const risk = sim.best;
if (risk !== "even") me = side(W.me, risk, manual);
if (op) WKL.applyMatchup(me.res.rows, WKL.lockOdds({ L, z: Z, rows: me.res.rows, risk, opp: op.res.rows }));

// ---------- rows ----------
const STATUS = { locked: "Locked", lock: "Lock now", hold: "Hold", wait: "Wait", final: "Final", none: "No games", live: "Live", pending: "Pending" };
const rows = me.res.rows.map((r) => {
  const pl = r.pl, fut = gamesOf(pl.team).filter((g) => g.date >= today && g.status === "pre_game");
  let why = r.text;
  if (r.verdict === "hold") why = `Line ${f1(r.threshold)}. ${fut.map((g) => vsText(pl.team, g)).join(", ")}.`;
  if (r.verdict === "lock") why = `Beats his ${f1(r.threshold)} line. ${fut.length} game${fut.length > 1 ? "s" : ""} left, worth about ${f1(L.solve(pl.mu, pl.cv, r.q, 6, { risk, z: Z }).cont(r.latest, r.k))} if you wait.`;
  if (r.verdict === "locked") why = r.inferred ? `Locked at ${f1(r.latest || 0)} (Sleeper's count shows it).` : `Locked at ${f1(r.latest || 0)}.`;
  if (r.odds) why = r.matchup ? `${r.verdict === "lock" ? "Lock" : "Wait"} for this matchup: ${Math.round(r.odds.lock * 100)}% to win if you lock, ${Math.round(r.odds.wait * 100)}% if you wait (his line is ${f1(r.threshold)}).` : `${why} Win odds: lock ${Math.round(r.odds.lock * 100)}%, wait ${Math.round(r.odds.wait * 100)}%.`;
  if (r.feed != null) why = `${why} Sleeper's feed shows ${f1(r.feed)} right now; check the app if unsure.`;
  if (pl.inj && r.verdict !== "locked") why = `Listed ${pl.inj}. ${why}`;
  return { id: r.id, n: r.n, slot: r.slot, score: r.latest, status: STATUS[r.verdict] || r.verdict, why, exp: +r.exp.toFixed(1),
    canMark: ["hold", "lock"].includes(r.verdict) && r.latest != null, src: r.verdict === "locked" ? (r.inferred ? "auto" : "told") : ""};
});

// ---------- moves ----------
const moves = [];
for (const r of []) {   // lock calls live in the Lock or wait card (checked live on the page)
  const g = gamesOf(r.pl.team).find((x) => x.date >= today && x.status === "pre_game");
  moves.push({ rank: 0, when: g ? `Before ${DAYL(g.date)}` : "Now", what: `Lock ${r.n} at ${f1(r.latest)}`, why: `It beats his ${f1(r.threshold)} lock line. Waiting is worth less.` });
}
const bench = W.me.bench.map((id) => player(id)).map((b) => {
  const q0 = Math.max(0, Math.min(1, 1 - (b.rest || 0.07))), q = b.inj === "Out" ? 0 : /^(Questionable|DTD|GTD|Doubtful)$/i.test(b.inj) ? q0 * 0.6 : q0;
  return { ...b, q, sol: L.solve(b.mu, b.cv, q, 6, { risk, z: Z }), fut: gamesOf(b.team).filter((g) => g.date >= today && g.status === "pre_game") };
}).filter((b) => b.fut.length && b.q > 0);
const cands = [];
for (const r of me.res.rows) {
  if (["locked", "live", "pending", "lock"].includes(r.verdict)) continue;
  const sFut = gamesOf(r.pl.team).filter((g) => g.date >= today && g.status === "pre_game");
  for (const b of bench) {
    if (!fits(r.slot, b.pos)) continue;
    if (["final", "none"].includes(r.verdict) || (r.verdict === "hold" && r.k >= 1 && b.fut.length > r.k) || r.verdict === "wait") {
      const vb = b.sol.cont(0, b.fut.length), gain = vb - r.exp;
      if (gain >= 2) cands.push({ rank: 1, s: r.id, b: b.id, gain, when: `Before ${DAYL(b.fut[0].date)}`, what: `Start ${b.n} at ${r.slot} for ${r.n}`,
        why: `${r.n} ${r.verdict === "final" ? `is done at ${f1(r.latest)}` : r.verdict === "none" ? "has no games left" : `projects about ${f1(r.exp)}`}. ${b.n} plays ${b.fut.map((g) => DAY(g.date)).join(", ")} and is worth about ${f1(vb)}.` });
    }
    if (sFut.length === 1 && ["hold", "wait"].includes(r.verdict)) {
      const after = b.fut.filter((g) => g.date > sFut[0].date);
      if (!after.length) continue;
      const vb = b.sol.cont(0, after.length);
      if (vb >= 0.6 * r.pl.mu) cands.push({ rank: 2, s: r.id, b: b.id, gain: vb - 0.6 * r.pl.mu, when: `${DAYL(sFut[0].date)} night`, what: `${r.n.split(" ").pop()} under ${Math.round(vb)}: start ${b.n} at ${r.slot}`,
        why: `${r.n} has no game after ${DAYL(sFut[0].date)}. ${b.n} plays ${after.map((g) => `${DAY(g.date)}`).join(", ")} and is worth about ${f1(vb)}.` });
    }
  }
}
cands.sort((a, b) => a.rank - b.rank || b.gain - a.gain);
const usedS = new Set(), usedB = new Set();
// bench swaps now come from the "Start these 9" plan (planLineup); moves keep injury checks
for (const r of me.res.rows) {
  if (!/^(Questionable|GTD|DTD|Doubtful)$/i.test(r.pl.inj) || !["hold", "wait"].includes(r.verdict) || usedS.has(r.id)) continue;
  const alt = bench.find((b) => fits(r.slot, b.pos));
  moves.push({ rank: 3, when: "Before tip", what: `Check ${r.n}'s status`, why: `Listed ${r.pl.inj}.${alt ? ` If he sits, ${alt.n} can take ${r.slot}.` : ""}` });
}
const swaps = moves.slice(0, 4).map(({ when, what, why }) => ({ when, what, why }));
if (!swaps.length) swaps.push({ when: "This week", what: "No moves: hold everyone", why: "No starter is above his lock line, and no bench player beats a starter for his slot." });

// ---------- header ----------
const myTeams = new Set([...W.me.starters, ...W.me.bench].map((id) => player(id).team));
const left = [...new Set(schedule.filter((g) => g.status === "pre_game" && g.date >= today && (myTeams.has(g.home) || myTeams.has(g.away))).map((g) => g.date))].sort();
const RISK = { chase: "Aggressive gives the best odds: the lock lines hold out for bigger games.", protect: "Safe gives the best odds: the lock lines lock good games sooner.", even: "Normal lock lines give the best odds." };
// ---------- start these 9: today and each game day left ----------
const counted = {}, lockedIds = new Set(), toLock = new Set();
for (const r of me.res.rows) { if (["lock", "hold", "final", "locked", "live", "pending"].includes(r.verdict) && r.latest != null) counted[r.id] = r.latest; if (r.verdict === "locked") lockedIds.add(r.id); if (r.verdict === "lock") toLock.add(r.id); }
const myRoster = [...W.me.starters, ...W.me.bench].filter((id) => id && id !== "0");
let lineupNow = W.me.starters.slice();   // later days build on the day before (tentative: those games haven't happened)
const plan = [...new Set(schedule.filter((g) => g.date >= today).map((g) => g.date))].sort().map((day) => {
  const pl = WKL.planLineup({ L, z: Z, risk, slots: W.slots, starters: lineupNow, counted, locks: lockedIds, toLock, roster: myRoster, player, schedule, day, today });
  lineupNow = pl.rows.map((r) => r.id || "0");
  for (const r of pl.rows) if (r.id && r.plays && !r.fixed) counted[r.id] = Math.max(counted[r.id] || 0, r.worth);
  return { day, gain: pl.gain, rows: pl.rows.map((r) => ({ slot: r.slot, id: r.id, n: r.id ? player(r.id).n : "Empty", was: r.was && r.was !== "0" ? player(r.was).n : "Empty",
    change: r.change, locked: r.locked, toLock: r.toLock, fixed: r.fixed, plays: r.plays, worth: r.worth })) };
});
const out = {
  week: W.week, today, opp: W.opp ? W.opp.name : "", me: +W.me.points.toFixed(1), oppPts: W.opp ? +W.opp.points.toFixed(1) : 0,
  projMe: Math.round(sim.modes[risk].mean), projOpp: op ? Math.round(sim.opp.mean) : 0, risk,
  sim: { best: sim.best, opp: sim.opp && { mean: +sim.opp.mean.toFixed(1), lo: +sim.opp.lo.toFixed(1), hi: +sim.opp.hi.toFixed(1) },
    modes: Object.fromEntries(Object.entries(sim.modes).map(([k, v]) => [k, { win: v.win == null ? null : +v.win.toFixed(3), mean: +v.mean.toFixed(1), lo: +v.lo.toFixed(1), hi: +v.hi.toFixed(1) }])) },
  daysLeft: left.length ? `${left.map(DAY).join(" · ")} left` : "Week is done",
  oddsNote: `to win this week. ${RISK[risk]}`,
  rows, swaps, plan,
  opp_rows: op ? op.res.rows.map((r) => ({ n: r.n, status: STATUS[r.verdict] || r.verdict, score: r.latest, exp: +r.exp.toFixed(1) })) : [],
};
// everything the page needs to redo these calls live from Sleeper between refreshes
const zArr = Array.from(Z);
const ids = [...new Set([...W.me.starters, ...W.me.bench, ...(W.opp ? [...W.opp.starters, ...(W.opp.bench || [])] : []), ...Object.keys(W.P)])];
out.live = { league: W.league || "1398532731020828672", season: W.season || "2026", week: W.week, rid: W.me.rid, oppRid: W.opp ? W.opp.rid : null,
  oppName: W.opp ? W.opp.name : "", slots: W.slots, risk, z: zArr.map((x) => +x.toFixed(4)), pool: POOL, manual: Object.fromEntries(manual),
  players: Object.fromEntries(ids.map((id) => { const p = player(id); return [id, [p.n, p.team || "", p.pos.join("/"), p.inj, +p.mu.toFixed(2), +p.cv.toFixed(3), +(p.rest || 0.1).toFixed(3)]]; })) };
const sdOf = (s) => Math.max(3, +(22 * Math.sqrt(s.remFrac)).toFixed(1));
const sdSim = (m) => Math.max(3, +((m.hi - m.lo) / 2.56).toFixed(1));
const proj = { [W.me.rid]: { mean: +sim.modes[risk].mean.toFixed(1), sd: sdSim(sim.modes[risk]) } };
if (op) proj[W.opp.rid] = { mean: +sim.opp.mean.toFixed(1), sd: sdSim(sim.opp) };
const dir = path.dirname(file), tag = path.basename(file).replace(/^week_/, "");
fs.writeFileSync(path.join(dir, `week_page_${tag}`), JSON.stringify(out));
fs.writeFileSync(path.join(dir, `weekproj_${tag}`), JSON.stringify({ week: W.week, proj }));
console.error(`week ${W.week}: you ${out.me} (proj ${out.projMe}) vs ${out.opp} ${out.oppPts} (proj ${out.projOpp}), risk ${risk}, win ${Object.entries(sim.modes).map(([k, v]) => k + " " + (v.win * 100).toFixed(0) + "%").join(" ")}`);
for (const r of rows) console.error(`  ${r.n.padEnd(20)} ${String(r.score ?? "-").padStart(5)} ${r.status.padEnd(9)} ${r.why}`);
for (const s of swaps) console.error(`  > ${s.when}: ${s.what} — ${s.why}`);
