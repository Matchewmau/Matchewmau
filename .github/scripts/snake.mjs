// Generates dist/github-contribution-grid-snake.svg and its -dark variant:
// a snake that hunts the contribution cells in a random order (different every
// day), stays inside the grid, avoids its own body, and grows longer and
// thicker with every cell it eats.
//
// Usage: node .github/scripts/snake.mjs <github-username>
// With GITHUB_TOKEN it reads the calendar from the GraphQL API; without one
// it falls back to the public contributions page (handy for local previews).

import { mkdir, writeFile } from "node:fs/promises";

const user = process.argv[2] || process.env.GITHUB_REPOSITORY_OWNER;
if (!user) throw new Error("Pass a GitHub username as the first argument.");

// ---- contribution calendar -------------------------------------------------

// The grid shows the current calendar year, January to December, like the
// year view on a GitHub profile. Days that have not happened yet are empty.
const YEAR = new Date().getUTCFullYear();
const TODAY = new Date().toISOString().slice(0, 10);

const LEVELS = { NONE: 0, FIRST_QUARTILE: 1, SECOND_QUARTILE: 2, THIRD_QUARTILE: 3, FOURTH_QUARTILE: 4 };

async function fromGraphQL(token) {
  const query = `query($login:String!,$from:DateTime!,$to:DateTime!){user(login:$login){contributionsCollection(from:$from,to:$to){contributionCalendar{
    weeks{contributionDays{date contributionLevel}}}}}}`;
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": "profile-readme-snake" },
    body: JSON.stringify({ query, variables: { login: user, from: `${YEAR}-01-01T00:00:00Z`, to: `${YEAR}-12-31T23:59:59Z` } }),
  });
  const json = await res.json();
  if (!res.ok || json.errors) throw new Error(`GraphQL failed: ${JSON.stringify(json.errors || res.status)}`);
  return json.data.user.contributionsCollection.contributionCalendar.weeks.flatMap((w) =>
    w.contributionDays.map((d) => ({ date: d.date, level: LEVELS[d.contributionLevel] ?? 0 })),
  );
}

async function fromPage() {
  const res = await fetch(`https://github.com/users/${user}/contributions?from=${YEAR}-01-01&to=${YEAR}-12-31`, { headers: { "User-Agent": "profile-readme-snake" } });
  if (!res.ok) throw new Error(`Contributions page returned ${res.status}`);
  const html = await res.text();
  const days = [];
  for (const [tag] of html.matchAll(/<td[^>]*data-date="[^"]+"[^>]*>/g)) {
    const date = tag.match(/data-date="([^"]+)"/)[1];
    const level = Number(tag.match(/data-level="(\d)"/)?.[1] ?? 0);
    days.push({ date, level });
  }
  if (!days.length) throw new Error("Could not find any contribution days on the page.");
  return days;
}

const days = (process.env.GITHUB_TOKEN ? await fromGraphQL(process.env.GITHUB_TOKEN) : await fromPage()).sort((a, b) =>
  a.date.localeCompare(b.date),
);

// Place each day on the grid: row = weekday (Sunday on top), a new column every Sunday.
let col = 0;
const cells = new Map(); // "col,row" -> level
days.forEach((d, i) => {
  const row = new Date(`${d.date}T00:00:00Z`).getUTCDay();
  if (i > 0 && row === 0) col++;
  cells.set(`${col},${row}`, d.level);
});
const COLS = col + 1;
const firstRow = new Date(`${days[0].date}T00:00:00Z`).getUTCDay();

// ---- route -----------------------------------------------------------------
// The snake slides in through a door on the left edge, then hunts: each time
// it picks one of the few nearest remaining contribution cells at random and
// walks to it. When everything is eaten it goes home and leaves by the door.
//
// Classic snake rules apply: running into its own body is game over. Paths
// are planned around where the body will be at each future step, and every
// finished route is replayed by a referee (`collisions`) before it is used.
// If a hunt ends in a trap or a collision, another random hunt is tried.

const START_LEN = 1; // cells: starts as a single block
const MAX_GROW = 45; // the snake stops growing after this many meals, so busy years still fit
const grown = (meals) => Math.min(meals, MAX_GROW);
const CHOICES = 5; // pick the next meal at random among this many nearest
const MAX_ATTEMPTS = 1500;
const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const key = (p) => `${p.c},${p.r}`;
const door = { c: 0, r: Math.max(firstRow, 3) };

const rng = (seed) => () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

function buildRoute(seed, keepGap) {
  const rand = rng(seed);
  const food = new Set([...cells].filter(([, level]) => level > 0).map(([k]) => k));
  let head = { c: -1, r: door.r }; // just outside the picture
  const route = [head];
  const eats = []; // step index at which the head reaches each contribution cell
  const lastVisit = new Map();
  const step = (p) => {
    head = p;
    route.push(p);
    lastVisit.set(key(p), route.length - 1);
    if (food.delete(key(p))) eats.push(route.length - 1);
  };
  step(door);

  // Will the body still be on cell k when the head gets there `d` steps from
  // now? (Keeps one spare cell behind the tail so the head never grazes it.)
  const occupied = (k, d) => {
    const j = lastVisit.get(k);
    return j !== undefined && j > route.length - 1 + d - (START_LEN + grown(eats.length)) - 1;
  };

  // Would stepping from p onto q put the head right beside a stretch of body?
  // (With keepGap on, the snake keeps a one-cell gap from itself at all times.)
  const beside = (q, p, d) =>
    keepGap &&
    DIRS.some(([dc, dr]) => {
      const n = { c: q.c + dc, r: q.r + dr };
      return !(n.c === p.c && n.r === p.r) && occupied(key(n), d);
    });

  // Breadth-first search that avoids the body (and, with keepGap, the cells
  // beside it). Other food is treated as a wall, so the snake's length, and so
  // the tail timing, is exact along the way.
  //   search(target) -> shortest path to that cell, or null
  //   search(null)   -> path to a far-away reachable cell, to wait out the tail
  const search = (target) => {
    const prev = new Map([[key(head), null]]);
    const trace = (q) => {
      const path = [];
      for (let at = q; at !== head; at = prev.get(key(at))) path.unshift(at);
      return path;
    };
    let frontier = [head];
    let layers = [];
    for (let d = 1; frontier.length; d++) {
      const next = [];
      for (const p of frontier) {
        for (const [dc, dr] of DIRS) {
          const q = { c: p.c + dc, r: p.r + dr };
          const k = key(q);
          if (!cells.has(k) || prev.has(k)) continue;
          if (k !== target && food.has(k)) continue;
          if (occupied(k, d) || beside(q, p, d)) continue;
          prev.set(k, p);
          if (k === target) return trace(q);
          next.push(q);
        }
      }
      if (next.length) layers.push(next);
      frontier = next;
    }
    if (target !== null || !layers.length) return null;
    // Retreat: somewhere in the farther half of what is reachable.
    const far = layers.slice(Math.floor(layers.length / 2)).flat();
    return trace(far[Math.floor(rand() * far.length)]);
  };
  // How many cells could the head still get to from where it is now?
  const roomToMove = () => {
    const seen = new Set([key(head)]);
    let frontier = [head];
    for (let d = 1; frontier.length && seen.size < 60; d++) {
      const next = [];
      for (const p of frontier) {
        for (const [dc, dr] of DIRS) {
          const q = { c: p.c + dc, r: p.r + dr };
          const k = key(q);
          if (!cells.has(k) || seen.has(k) || occupied(k, d) || beside(q, p, d)) continue;
          seen.add(k);
          next.push(q);
        }
      }
      frontier = next;
    }
    return seen.size - 1;
  };

  // Walk a path, but take it all back if any step would touch the body, or if
  // it ends in a dead end (the snake must still have room to move on).
  const walk = (path, needRoom = true) => {
    const saved = { head, steps: route.length, meals: eats.length, eaten: [], visits: [] };
    let ok = true;
    for (const p of path) {
      saved.visits.push([key(p), lastVisit.get(key(p))]);
      if (food.has(key(p))) saved.eaten.push(key(p));
      const clear = !occupied(key(p), 1) && !beside(p, head, 1);
      step(p);
      if (!clear) {
        ok = false;
        break;
      }
    }
    if (ok && (!needRoom || roomToMove() >= Math.min(40, START_LEN + grown(eats.length) + 6))) return true;
    head = saved.head;
    route.length = saved.steps;
    eats.length = saved.meals;
    saved.eaten.forEach((k) => food.add(k));
    saved.visits.reverse().forEach(([k, j]) => (j === undefined ? lastVisit.delete(k) : lastVisit.set(k, j)));
    return false;
  };
  const retreat = () => {
    for (let tries = 0; tries < 6; tries++) {
      const path = search(null);
      if (path && walk(path)) return true;
    }
    return false;
  };

  let stalls = 0;
  while (food.size) {
    const byDistance = [...food]
      .map((k) => {
        const [c, r] = k.split(",").map(Number);
        return { k, dist: Math.abs(c - head.c) + Math.abs(r - head.r) };
      })
      .sort((a, b) => a.dist - b.dist);
    const pool = byDistance.slice(0, CHOICES);
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    let moved = false;
    for (const t of [...pool, ...byDistance.slice(CHOICES)]) {
      const path = search(t.k);
      if (path && walk(path)) {
        moved = true;
        break;
      }
    }
    if (moved) stalls = 0;
    else if (++stalls > 40 || !retreat()) return null;
  }

  stalls = 0;
  while (key(head) !== key(door)) {
    const path = search(key(door));
    if (path && walk(path, false)) continue;
    if (++stalls > 40 || !retreat()) return null;
  }
  // Keep going left until the whole body is out of the grid (anything left of
  // the grid is clipped, so the snake vanishes at the edge instead of sliding
  // over the weekday labels).
  for (let i = 1, out = START_LEN + grown(eats.length) + 2; i <= out; i++) step({ c: -i, r: door.r });
  return { route, eats };
}

// The referee: replay the route as it is drawn and count the steps where the
// head lands on its body (`hits`) or right beside it (`touches`).
function referee({ route, eats }) {
  let hits = 0;
  let touches = 0;
  for (let s = 1; s < route.length; s++) {
    if (route[s].c < 0) continue; // outside the picture
    const len = START_LEN + grown(eats.filter((e) => e < s).length);
    // The drawn body reaches one cell further back than its length in cells.
    for (let j = Math.max(0, s - len); j < s; j++) {
      const gap = Math.abs(route[j].c - route[s].c) + Math.abs(route[j].r - route[s].r);
      if (gap === 0) hits++;
      else if (gap === 1 && j < s - 1) touches++;
    }
  }
  return { hits, touches };
}

let baseSeed = 0;
for (const ch of TODAY) baseSeed = (Math.imul(baseSeed, 31) + ch.charCodeAt(0)) >>> 0;
// Try many random hunts and keep the shortest clean one. First insist on a
// gap between the snake and itself; if the grid is too crowded for that, settle
// for never crossing itself.
let hunt = null;
let attempts = 0;
let rule = "";
for (const keepGap of [true, false]) {
  const clean = [];
  for (let i = 0; i < MAX_ATTEMPTS && (clean.length < 12 || i < 60) && !(clean.length && i >= 400); i++) {
    const candidate = buildRoute(baseSeed + i, keepGap);
    attempts++;
    if (!candidate) continue;
    const { hits, touches } = referee(candidate);
    if (hits === 0 && (touches === 0 || !keepGap)) clean.push(candidate);
  }
  if (clean.length) {
    hunt = clean.reduce((best, c) => (c.route.length < best.route.length ? c : best));
    rule = keepGap ? "never touches itself" : "never crosses itself";
    break;
  }
}
if (!hunt) throw new Error(`No hunt without self-contact found in ${attempts} attempts; keeping the previous image.`);
const { route, eats } = hunt;

// ---- geometry and timing ---------------------------------------------------

const PITCH = 14; // distance between cell centres
const CELL = 10;
const MARGIN = 10;
const LEFT = 36; // room for the weekday labels
const TOP = 26; // room for the month labels
const W = LEFT + MARGIN + COLS * PITCH - (PITCH - CELL);
const H = TOP + MARGIN + 7 * PITCH - (PITCH - CELL);
const cx = (c) => LEFT + c * PITCH + CELL / 2;
const cy = (r) => TOP + r * PITCH + CELL / 2;

// Labels, laid out the way GitHub's own contribution graph does it: a month
// name above the first column that starts in that month, and Mon/Wed/Fri down
// the side.
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const columnMonth = []; // month of the first day placed in each column
{
  let c = 0;
  days.forEach((d, i) => {
    const date = new Date(`${d.date}T00:00:00Z`);
    if (i > 0 && date.getUTCDay() === 0) c++;
    columnMonth[c] ??= date.getUTCMonth();
  });
}
let monthLabels = [];
columnMonth.forEach((m, c) => {
  if (c === 0 || m !== columnMonth[c - 1]) monthLabels.push({ c, m });
});
// Drop a label that would run into the next one (a short first or last month).
monthLabels = monthLabels.filter((l, i) => (monthLabels[i + 1]?.c ?? COLS + 1) - l.c >= 3);
const labels =
  monthLabels.map((l) => `<text class="l" x="${LEFT + l.c * PITCH}" y="${TOP - 9}">${MONTHS[l.m]}</text>`).join("") +
  [[1, "Mon"], [3, "Wed"], [5, "Fri"]].map(([r, name]) => `<text class="l" x="${LEFT - 8}" y="${cy(r) + 3.5}" text-anchor="end">${name}</text>`).join("");

const MIN_WIDTH = 4;
const MAX_WIDTH = 8;
const END = route.length - 1; // step at which the head reaches the last cell
const FADE = 2; // steps to fade the snake out
const REFILL = 10; // steps for the eaten cells to grow back
const PAUSE = 12; // steps to rest before looping
const TOTAL = END + FADE + REFILL + PAUSE;
// Aim for a loop of about 18 seconds, within a comfortable speed range.
const STEP_MS = Math.min(90, Math.max(40, 18000 / TOTAL));
const pct = (step) => `${((step / TOTAL) * 100).toFixed(3)}%`;
const n = (v) => Number(v.toFixed(2));

// Length after `s` steps: each meal adds one cell, paid out over the next step
// (the tail simply waits one step, exactly like the classic game).
const eatenAt = (s) => Math.min(MAX_GROW, eats.reduce((sum, e) => sum + Math.min(1, Math.max(0, s - e)), 0));
const widthAt = (s) => MIN_WIDTH + (MAX_WIDTH - MIN_WIDTH) * (eats.length ? eatenAt(s) / grown(eats.length) : 0);

const keySteps = [...new Set([0, END, ...eats, ...eats.map((e) => e + 1)])].filter((s) => s <= END).sort((a, b) => a - b);
const GAP = 100000;

const bodyFrames = keySteps
  .map((s) => {
    const len = START_LEN + eatenAt(s);
    return `${pct(s)}{stroke-dasharray:${n(len * PITCH)} ${GAP};stroke-dashoffset:${n((len - s) * PITCH)};stroke-width:${n(widthAt(s))}}`;
  })
  .join("");
const headFrames = keySteps.map((s) => `${pct(s)}{stroke-dashoffset:${n(-s * PITCH)};stroke-width:${n(widthAt(s) + 2)}}`).join("");
const hold = (frames) => frames + frames.slice(frames.lastIndexOf(pct(END))).replace(pct(END), "100%");

const pathD = route.map((p, i) => `${i ? "L" : "M"}${cx(p.c)} ${cy(p.r)}`).join("");

// ---- render ----------------------------------------------------------------

const THEMES = {
  light: { empty: "#ebedf0", levels: ["#9be9a8", "#40c463", "#30a14e", "#216e39"], body: "#8250df", head: "#6639ba", label: "#57606a" },
  dark: { empty: "#161b22", levels: ["#0e4429", "#006d32", "#26a641", "#39d353"], body: "#bf91f3", head: "#e7d6ff", label: "#c9d1d9" },
};

function render(t) {
  const dur = `${((TOTAL * STEP_MS) / 1000).toFixed(2)}s`;
  let css = `.c{shape-rendering:geometricPrecision}
.l{font:10px -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;fill:${t.label}}
.s{fill:none;stroke-linecap:round;stroke-linejoin:round;animation:${dur} linear infinite}
#snake{animation:fade ${dur} linear infinite}
#body{stroke:${t.body};animation-name:body}
#head{stroke:${t.head};stroke-dasharray:0.1 ${GAP};animation-name:head}
@keyframes fade{0%,${pct(END)}{opacity:1}${pct(END + FADE)},100%{opacity:0}}
@keyframes body{${hold(bodyFrames)}}
@keyframes head{${hold(headFrames)}}
`;
  let rects = "";
  for (const [key, level] of cells) {
    const [c, r] = key.split(",").map(Number);
    const base = `<rect class="c" x="${LEFT + c * PITCH}" y="${TOP + r * PITCH}" width="${CELL}" height="${CELL}" rx="2"`;
    if (level === 0) {
      rects += `${base} fill="${t.empty}"/>`;
      continue;
    }
    const step = route.findIndex((p) => p.c === c && p.r === r);
    const color = t.levels[level - 1];
    const id = `k${step}`;
    css += `@keyframes ${id}{0%,${pct(step)}{fill:${color}}${pct(step + 0.6)},${pct(END + FADE)}{fill:${t.empty}}${pct(END + FADE + REFILL)},100%{fill:${color}}}\n`;
    rects += `${base} fill="${color}" style="animation:${id} ${dur} linear infinite"/>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="A snake eating its way through my GitHub contribution graph, growing as it goes">
<style>${css}</style>
<clipPath id="grid"><rect x="${LEFT - 3}" y="${TOP - 3}" width="${W}" height="${H}"/></clipPath>
${labels}
${rects}
<g clip-path="url(#grid)"><g id="snake"><path id="body" class="s" d="${pathD}"/><path id="head" class="s" d="${pathD}"/></g></g>
</svg>
`;
}

await mkdir("dist", { recursive: true });
await writeFile("dist/github-contribution-grid-snake.svg", render(THEMES.light));
await writeFile("dist/github-contribution-grid-snake-dark.svg", render(THEMES.dark));
console.log(`${attempts} hunts tried, picked ${route.length} steps (${rule}); ${days.length} days, ${COLS} columns, ${eats.length} cells to eat, loop ${((TOTAL * STEP_MS) / 1000).toFixed(1)}s`);
