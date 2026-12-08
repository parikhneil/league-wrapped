#!/usr/bin/env node
/* Builds the evidence packet Claude ranks from for one week of
 * claude-rankings-data.js. A packet holds only what was known heading into that
 * week: standings and scores through the previous week, each roster at
 * kickoff, that week's NFL injury report and IR list, and byes. Nothing later.
 *
 * Not a site asset: build-netlify.mjs and server.mjs never publish it.
 *
 *   node claude-rankings-packet.js <nflverse-dir> <week|next> [out-file]
 *
 * <nflverse-dir> holds injuries_<season>.csv and roster_weekly_<season>.csv from
 * https://github.com/nflverse/nflverse-data/releases (tags injuries, weekly_rosters).
 * "next" means the week after the newest week in claude-rankings-data.js.
 * Week N follows power-rankings-data.js: the ranking heading into week N, with
 * week 1 = preseason. Once the playoffs are over, week (last playoff week + 1)
 * is the final ranking. */
const path = require("path"),
  fs = require("fs");
global.window = globalThis;
require("./league-data.js");
const claude = require("./claude-rankings-data.js");

const [nflDir, weekArg, outFile] = process.argv.slice(2);
if (!nflDir || !weekArg) {
  console.error("usage: node claude-rankings-packet.js <nflverse-dir> <week|next> [out-file]");
  process.exit(2);
}
const S = window.LEAGUE_SNAPSHOT.filter((x) => x.src === "Sleeper");
const s = S.find((x) => String(x.league.season) === String(claude.season));
const prev = S.find((x) => Number(x.league.season) === Number(claude.season) - 1);
if (!s) throw new Error(`No ${claude.season} Sleeper season in league-data.js`);

const N =
  weekArg === "next"
    ? Math.max(...claude.weeks.map((w) => w.week)) + 1
    : Number(weekArg);
const scoredThrough = Number(s.league.settings.last_scored_leg) || 0;
const playoffStart = Number(s.league.settings.playoff_week_start) || 15;
const lastWeek = Math.max(
  playoffStart,
  ...s.weeks.map((w, i) => (w.some((m) => m.matchup_id != null) ? i + 1 : 0)),
);
if (!Number.isInteger(N) || N < 1) throw new Error(`Bad week ${weekArg}`);
if (N - 1 > scoredThrough) {
  console.log(
    `NOT_READY: week ${N} needs scores through week ${N - 1}, but league-data.js is scored through week ${scoredThrough}.`,
  );
  process.exit(3);
}
if (N > lastWeek + 1) {
  console.log(`SEASON_DONE: the final ranking (week ${lastWeek + 1}) is the last one.`);
  process.exit(4);
}
const final = N === lastWeek + 1;

// Manager keys must match power-rankings-data.js.
const KEY = { Sathkrith: "Sath", Ekaansh: "Eka", Rafael: "Raf" };
const uname = Object.fromEntries(s.users.map((u) => [u.user_id, u.display_name]));
const key = (name) => KEY[name] || name;
const mgr = Object.fromEntries(s.rosters.map((r) => [r.roster_id, key(uname[r.owner_id])]));

const csv = (f) => {
  if (!fs.existsSync(f)) throw new Error(`Missing ${f}`);
  const [h, ...rows] = fs
    .readFileSync(f, "utf8")
    .trim()
    .split("\n")
    .map((l) => {
      const out = [];
      let cur = "",
        q = false;
      for (const c of l) {
        if (c === '"') q = !q;
        else if (c === "," && !q) {
          out.push(cur);
          cur = "";
        } else cur += c;
      }
      out.push(cur);
      return out;
    });
  return rows.map((r) => Object.fromEntries(h.map((k, i) => [k, r[i]])));
};
const inj = csv(path.join(nflDir, `injuries_${claude.season}.csv`));
const wr = csv(path.join(nflDir, `roster_weekly_${claude.season}.csv`));
const nflWeek = Math.min(N, 18);
const P = (pid) => s.players[pid] || prev?.players?.[pid] || { name: pid, position: "?" };
const allTeams = [...new Set(wr.map((r) => r.team))];
const reportTeams = new Set(inj.filter((r) => Number(r.week) === nflWeek).map((r) => r.team));
// A team that filed no injury report that week had no game (bye, or eliminated).
const byes = final || !reportTeams.size ? [] : allTeams.filter((t) => !reportTeams.has(t));
const injuries = {};
if (!final) {
  for (const r of inj)
    if (Number(r.week) === nflWeek && r.report_status)
      injuries[r.gsis_id] = `${r.report_status}${r.report_primary_injury ? ` (${r.report_primary_injury})` : ""}`;
  for (const r of wr)
    if (Number(r.week) === nflWeek && ["RES", "INA", "EXE"].includes(r.status) && !injuries[r.gsis_id])
      injuries[r.gsis_id] = r.status === "RES" ? "IR/reserve" : r.status === "INA" ? "Inactive list" : "Exempt";
}
const teamOf = {};
for (const r of wr) if (Number(r.week) <= nflWeek) teamOf[r.gsis_id] = r.team;

// Kickoff of week N's Thursday game: transactions after it happened during week N.
const opener = Date.UTC(Number(claude.season), 8, 11, 0, 0); // Fri 00:00 UTC after Week 1 TNF
const cutoff = (w) => opener + (w - 1) * 7 * 864e5;
const tx = (s.transactions || []).filter((t) => t.status === "complete");
function rosterAt(rid, w) {
  const week = s.weeks[Math.min(w, s.weeks.length) - 1] || [];
  const set = new Set(week.find((x) => x.roster_id === rid)?.players || s.rosters.find((r) => r.roster_id === rid)?.players || []);
  if (final) return [...set];
  const later = tx
    .filter((t) => Number(t.leg) === w && (t.status_updated || t.created) >= cutoff(w))
    .sort((a, b) => (b.status_updated || b.created) - (a.status_updated || a.created));
  for (const t of later) {
    for (const [pid, r] of Object.entries(t.adds || {})) if (r === rid) set.delete(pid);
    for (const [pid, r] of Object.entries(t.drops || {})) if (r === rid) set.add(pid);
  }
  return [...set];
}
const f1 = (x) => (Math.round(x * 10) / 10).toFixed(1);
const pair = (ms, m) => ms.find((x) => x.matchup_id != null && x.matchup_id === m.matchup_id && x.roster_id !== m.roster_id);

const upto = N - 1,
  regUpto = Math.min(upto, playoffStart - 1);
const st = {};
for (const r of s.rosters) st[r.roster_id] = { w: 0, l: 0, t: 0, pf: 0, pa: 0, scores: [], res: [], post: [], apW: 0, apL: 0 };
for (let w = 1; w <= upto; w++) {
  const ms = s.weeks[w - 1] || [];
  for (const m of ms) {
    const o = pair(ms, m),
      a = st[m.roster_id];
    if (!a) continue;
    const p = Number(m.points);
    if (w > regUpto) {
      a.post.push(o ? `W${w} ${p > Number(o.points) ? "W" : "L"} ${f1(p)}-${f1(Number(o.points))} vs ${mgr[o.roster_id]}` : `W${w} ${f1(p)} (no game)`);
      continue;
    }
    if (!o) continue;
    const q = Number(o.points);
    a.pf += p;
    a.pa += q;
    a.scores.push(p);
    if (p > q) a.w++;
    else if (p < q) a.l++;
    else a.t++;
    a.res.push(`W${w} ${p > q ? "W" : p < q ? "L" : "T"} ${f1(p)}-${f1(q)} vs ${mgr[o.roster_id]}`);
    for (const x of ms)
      if (x.roster_id !== m.roster_id) {
        if (p > Number(x.points)) a.apW++;
        else if (p < Number(x.points)) a.apL++;
      }
  }
}
const ppg = {};
const games = upto ? [[s, upto]] : prev ? [[prev, 17]] : [];
for (const [season, through] of games)
  for (let w = 1; w <= through; w++)
    for (const m of season.weeks[w - 1] || [])
      for (const [pid, v] of Object.entries(m.players_points || {})) {
        if (Number(v) === 0 && !m.starters?.includes(pid)) continue;
        (ppg[pid] ||= []).push(Number(v));
      }
const record = (a) => `${a.w}-${a.l}${a.t ? `-${a.t}` : ""}`;

let out = `PACKET: ${final ? `final ranking after the ${claude.season} season (all games final)` : `heading into Week ${N} of the ${claude.season} season (${N === 1 ? "preseason: after the draft, before any games" : `games through Week ${upto} are final`})`}.
You know nothing that happened after this point.
League: ${s.rosters.length} teams, Sleeper, lineup ${(s.league.roster_positions || []).filter((p) => p !== "BN").join(" ")}. Regular season ends Week ${playoffStart - 1}; playoffs start Week ${playoffStart} (top ${s.league.settings.playoff_teams || 6} make it).
NFL teams with no game in Week ${N}: ${byes.join(", ") || "none listed"}.
`;
if (regUpto) {
  const order = Object.keys(st).sort((a, b) => st[b].w - st[a].w || st[b].pf - st[a].pf);
  out += `\nREGULAR-SEASON STANDINGS (record, PF, PA, all-play record, avg, last-3 avg):\n`;
  for (const rid of order) {
    const a = st[rid],
      l3 = a.scores.slice(-3);
    out += `  ${mgr[rid]}: ${record(a)}, PF ${f1(a.pf)}, PA ${f1(a.pa)}, all-play ${a.apW}-${a.apL}, avg ${f1(a.pf / Math.max(1, a.scores.length))}, last3 ${f1(l3.reduce((x, y) => x + y, 0) / Math.max(1, l3.length))}\n`;
  }
}
if (upto >= playoffStart) {
  out += `\nPOSTSEASON SO FAR (winners bracket rounds and seeds):\n`;
  for (const g of s.bracket || []) out += `  Round ${g.r} game ${g.m}: ${mgr[g.t1] || "TBD"} vs ${mgr[g.t2] || "TBD"}${g.w ? ` -> winner ${mgr[g.w]}` : ""}${g.p ? ` (placement game for ${g.p}${g.p === 1 ? "st" : g.p === 3 ? "rd" : "th"})` : ""}\n`;
}
const next = final ? [] : s.weeks[N - 1] || [];
const ids = [...new Set(next.map((m) => m.matchup_id).filter((x) => x != null))];
if (ids.length)
  out += `\nWEEK ${N} MATCHUPS: ${ids.map((id) => next.filter((m) => m.matchup_id === id).map((m) => mgr[m.roster_id]).join(" vs ")).join("; ")}\n`;
for (const r of s.rosters) {
  const rid = r.roster_id,
    a = st[rid];
  out += `\n=== ${mgr[rid]} ===\n`;
  if (a.res.length) out += `Results: ${a.res.join("; ")}\n`;
  if (a.post.length) out += `Postseason: ${a.post.join("; ")}\n`;
  if (!upto) {
    const lastSeason = prev?.rosters.find((x) => key(uname[x.owner_id] || prev.users.find((u) => u.user_id === x.owner_id)?.display_name) === mgr[rid]);
    out += `Last season: ${lastSeason ? `${lastSeason.settings.wins}-${lastSeason.settings.losses}` : "n/a"}. Draft (round.pick): ${(s.picks || [])
      .filter((p) => p.roster_id === rid)
      .sort((x, y) => x.pick_no - y.pick_no)
      .map((p) => `${p.round}.${p.pick_no} ${P(p.player_id).name} ${p.metadata?.position || ""}`)
      .join(", ")}\n`;
  }
  const roster = rosterAt(rid, Math.min(N, lastWeek))
    .map((pid) => {
      const p = P(pid),
        g = ppg[pid] || [],
        team = teamOf[p.gsis_id] || p.team || "?";
      return { name: p.name, pos: p.position, team, g: g.length, ppg: g.length ? g.reduce((x, y) => x + y, 0) / g.length : null, status: injuries[p.gsis_id], bye: byes.includes(team) };
    })
    .sort((x, y) => (y.ppg ?? -1) - (x.ppg ?? -1));
  out += `Roster${final ? "" : ` heading into Week ${N}`} (pos name team | ${upto ? claude.season : "last season's"} fantasy PPG over games played | flags):\n`;
  for (const p of roster)
    out += `  ${p.pos} ${p.name} ${p.team} | ${p.ppg == null ? "no games" : `${f1(p.ppg)} ppg in ${p.g}`}${p.status ? ` | ${p.status}` : ""}${p.bye ? " | NO GAME" : ""}\n`;
  if (upto && !final) {
    const moves = tx.filter(
      (t) =>
        Number(t.leg) >= Math.max(1, N - 1) &&
        Number(t.leg) <= N &&
        (t.status_updated || t.created) < cutoff(N) &&
        (Object.values(t.adds || {}).includes(rid) || Object.values(t.drops || {}).includes(rid)),
    );
    if (moves.length)
      out += `Recent moves: ${moves
        .map((t) => `${t.type}: +${Object.entries(t.adds || {}).filter(([, x]) => x === rid).map(([p]) => P(p).name).join("/") || "-"} -${Object.entries(t.drops || {}).filter(([, x]) => x === rid).map(([p]) => P(p).name).join("/") || "-"}`)
        .join("; ")}\n`;
  }
}
if (outFile) {
  fs.writeFileSync(outFile, out);
  console.log(`WROTE week ${N}${final ? " (final)" : ""} -> ${outFile}`);
} else process.stdout.write(out);
