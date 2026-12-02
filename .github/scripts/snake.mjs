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

const LEVELS = { NONE: 0, FIRST_QUARTILE: 1, SECOND_QUARTILE: 2, THIRD_QUARTILE: 3, FOURTH_QUARTILE: 4 };

async function fromGraphQL(token) {
  const query = `query($login:String!){user(login:$login){contributionsCollection{contributionCalendar{
    weeks{contributionDays{date contributionLevel}}}}}}`;
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": "profile-readme-snake" },
    body: JSON.stringify({ query, variables: { login: user } }),
  });
  const json = await res.json();
  if (!res.ok || json.errors) throw new Error(`GraphQL failed: ${JSON.stringify(json.errors || res.status)}`);
  return json.data.user.contributionsCollection.contributionCalendar.weeks.flatMap((w) =>
    w.contributionDays.map((d) => ({ date: d.date, level: LEVELS[d.contributionLevel] ?? 0 })),
  );
}

async function fromPage() {
  const res = await fetch(`https://github.com/users/${user}/contributions`, { headers: { "User-Agent": "profile-readme-snake" } });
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
const CHOICES = 5; // pick the next meal at random among this many nearest
const MAX_ATTEMPTS = 500;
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

function buildRoute(seed) {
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
    return j !== undefined && j > route.length - 1 + d - (START_LEN + eats.length) - 1;
  };

  // Shortest path to `target` that avoids the body. Other food is treated as
  // a wall, so the snake's length (and so the tail timing) is exact en route.
  const findPath = (target) => {
    const prev = new Map([[key(head), null]]);
    let frontier = [head];
    for (let d = 1; frontier.length; d++) {
      const next = [];
      for (const p of frontier) {
        for (const [dc, dr] of DIRS) {
          const q = { c: p.c + dc, r: p.r + dr };
          const k = key(q);
          if (!cells.has(k) || prev.has(k)) continue;
          if (k !== target && food.has(k)) continue;
          if (occupied(k, d)) continue;
          prev.set(k, p);
          if (k === target) {
            const path = [];
            for (let at = q; at !== head; at = prev.get(key(at))) path.unshift(at);
            return path;
          }
          next.push(q);
        }
      }
      frontier = next;
    }
    return null;
  };

  // No path right now: take one safe step towards the most open space and let
  // the tail move out of the way. Returns false if the snake is boxed in.
  const openSpace = (from) => {
    const seen = new Set([key(from)]);
    const queue = [from];
    while (queue.length && seen.size < 60) {
      const p = queue.pop();
      for (const [dc, dr] of DIRS) {
        const q = { c: p.c + dc, r: p.r + dr };
        const k = key(q);
        if (cells.has(k) && !seen.has(k) && !occupied(k, 0)) seen.add(k), queue.push(q);
      }
    }
    return seen.size;
  };
  const survive = () => {
    const options = DIRS.map(([dc, dr]) => ({ c: head.c + dc, r: head.r + dr })).filter((q) => cells.has(key(q)) && !occupied(key(q), 1));
    if (!options.length) return false;
    options.sort((a, b) => openSpace(b) - openSpace(a));
    step(options[0]);
    return true;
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
    let path = null;
    for (const t of [...pool, ...byDistance.slice(CHOICES)]) if ((path = findPath(t.k))) break;
    if (path) {
      path.forEach(step);
      stalls = 0;
    } else if (++stalls > 80 || !survive()) return null;
  }

  stalls = 0;
  while (key(head) !== key(door)) {
    const path = findPath(key(door));
    if (path) path.forEach(step);
    else if (++stalls > 80 || !survive()) return null;
  }
  // Keep going left until the whole body is out of the picture (anything left
  // of the grid is clipped by the SVG edge).
  for (let i = 1, out = START_LEN + eats.length + 2; i <= out; i++) step({ c: -i, r: door.r });
  return { route, eats };
}

// The referee: replay the route and count the steps where the head lands on a
// cell the body is still covering.
function collisions({ route, eats }) {
  let hits = 0;
  for (let s = 1; s < route.length; s++) {
    if (route[s].c < 0) continue; // outside the picture
    const len = START_LEN + eats.filter((e) => e < s).length;
    for (let j = Math.max(0, s - len + 1); j < s; j++) {
      if (route[j].c === route[s].c && route[j].r === route[s].r) hits++;
    }
  }
  return hits;
}

let baseSeed = 0;
for (const ch of days[days.length - 1].date) baseSeed = (Math.imul(baseSeed, 31) + ch.charCodeAt(0)) >>> 0;
let hunt = null;
let attempts = 0;
while (!hunt && attempts < MAX_ATTEMPTS) {
  const candidate = buildRoute(baseSeed + attempts++);
  if (candidate && collisions(candidate) === 0) hunt = candidate;
}
if (!hunt) throw new Error(`No collision-free hunt found in ${MAX_ATTEMPTS} attempts; keeping the previous image.`);
const { route, eats } = hunt;

// ---- geometry and timing ---------------------------------------------------

const PITCH = 14; // distance between cell centres
const CELL = 10;
const MARGIN = 10;
const W = MARGIN * 2 + COLS * PITCH - (PITCH - CELL);
const H = MARGIN * 2 + 7 * PITCH - (PITCH - CELL);
const cx = (c) => MARGIN + c * PITCH + CELL / 2;
const cy = (r) => MARGIN + r * PITCH + CELL / 2;

const MIN_WIDTH = 5;
const MAX_WIDTH = 10;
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
const eatenAt = (s) => eats.reduce((sum, e) => sum + Math.min(1, Math.max(0, s - e)), 0);
const widthAt = (s) => MIN_WIDTH + (MAX_WIDTH - MIN_WIDTH) * (eats.length ? eatenAt(s) / eats.length : 0);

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
  light: { empty: "#ebedf0", levels: ["#9be9a8", "#40c463", "#30a14e", "#216e39"], body: "#8250df", head: "#6639ba" },
  dark: { empty: "#161b22", levels: ["#0e4429", "#006d32", "#26a641", "#39d353"], body: "#bf91f3", head: "#e7d6ff" },
};

function render(t) {
  const dur = `${((TOTAL * STEP_MS) / 1000).toFixed(2)}s`;
  let css = `.c{shape-rendering:geometricPrecision}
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
    const base = `<rect class="c" x="${MARGIN + c * PITCH}" y="${MARGIN + r * PITCH}" width="${CELL}" height="${CELL}" rx="2"`;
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
${rects}
<g id="snake"><path id="body" class="s" d="${pathD}"/><path id="head" class="s" d="${pathD}"/></g>
</svg>
`;
}

await mkdir("dist", { recursive: true });
await writeFile("dist/github-contribution-grid-snake.svg", render(THEMES.light));
await writeFile("dist/github-contribution-grid-snake-dark.svg", render(THEMES.dark));
console.log(`attempt ${attempts}, ${route.length} steps, 0 collisions; ${days.length} days, ${COLS} columns, ${eats.length} cells to eat, loop ${((TOTAL * STEP_MS) / 1000).toFixed(1)}s`);
