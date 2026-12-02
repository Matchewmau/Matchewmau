// Generates dist/profile.svg: a profile summary card (username only, no real
// name) with a chart of weekly contributions over the last year.
//
// Usage: GITHUB_TOKEN=... node .github/scripts/profile-card.mjs <github-username>

import { mkdir, writeFile } from "node:fs/promises";

const user = process.argv[2] || process.env.GITHUB_REPOSITORY_OWNER;
if (!user) throw new Error("Pass a GitHub username as the first argument.");
if (!process.env.GITHUB_TOKEN) throw new Error("GITHUB_TOKEN is required (the contribution calendar needs the GraphQL API).");

const query = `query($login:String!){user(login:$login){
  login createdAt location
  repositories(privacy:PUBLIC, ownerAffiliations:OWNER, isFork:false){totalCount}
  contributionsCollection{contributionCalendar{totalContributions weeks{contributionDays{date contributionCount}}}}
}}`;
const res = await fetch("https://api.github.com/graphql", {
  method: "POST",
  headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, "Content-Type": "application/json", "User-Agent": "profile-readme-card" },
  body: JSON.stringify({ query, variables: { login: user } }),
});
const json = await res.json();
if (!res.ok || json.errors) throw new Error(`GraphQL failed: ${JSON.stringify(json.errors || res.status)}`);
const u = json.data.user;
const calendar = u.contributionsCollection.contributionCalendar;

const weeks = calendar.weeks.map((w) => ({
  date: new Date(`${w.contributionDays[0].date}T00:00:00Z`),
  total: w.contributionDays.reduce((sum, d) => sum + d.contributionCount, 0),
}));

const years = Math.floor((Date.now() - new Date(u.createdAt)) / (365.25 * 24 * 3600 * 1000));
const joined = years >= 1 ? `Joined GitHub ${years} year${years === 1 ? "" : "s"} ago` : "Joined GitHub this year";
const facts = [
  `${calendar.totalContributions.toLocaleString("en-US")} contributions in the last year`,
  `${u.repositories.totalCount} public repos`,
  joined,
  ...(u.location ? [u.location] : []),
];

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const n = (v) => Number(v.toFixed(1));

// ---- layout ----------------------------------------------------------------

const W = 840;
const H = 210;
const PAD = 28;
const chart = { x: 350, y: 52, w: W - 350 - PAD - 34, h: 112 }; // 34px on the right for the axis numbers

// A round number at or above the busiest week, for the top of the axis.
const peak = Math.max(1, ...weeks.map((w) => w.total));
const magnitude = 10 ** Math.floor(Math.log10(peak));
const top = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((v) => v >= peak);

const px = (i) => chart.x + (i / (weeks.length - 1)) * chart.w;
const py = (v) => chart.y + chart.h - (v / top) * chart.h;

// Smooth curve through the weekly totals (monotone cubic, so it never dips
// below zero or overshoots a peak).
const pts = weeks.map((w, i) => [px(i), py(w.total)]);
const slopes = pts.map((_, i) => {
  if (i === 0 || i === pts.length - 1) return 0;
  const a = (pts[i][1] - pts[i - 1][1]) / (pts[i][0] - pts[i - 1][0]);
  const b = (pts[i + 1][1] - pts[i][1]) / (pts[i + 1][0] - pts[i][0]);
  return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
});
let line = `M${n(pts[0][0])} ${n(pts[0][1])}`;
for (let i = 1; i < pts.length; i++) {
  const dx = (pts[i][0] - pts[i - 1][0]) / 3;
  line += `C${n(pts[i - 1][0] + dx)} ${n(pts[i - 1][1] + slopes[i - 1] * dx)} ${n(pts[i][0] - dx)} ${n(pts[i][1] - slopes[i] * dx)} ${n(pts[i][0])} ${n(pts[i][1])}`;
}
const baseY = chart.y + chart.h;
const area = `${line}L${n(chart.x + chart.w)} ${baseY}L${chart.x} ${baseY}Z`;

const yTicks = [0, 0.5, 1].map((f) => {
  const y = n(py(top * f));
  return `<line x1="${chart.x}" x2="${chart.x + chart.w}" y1="${y}" y2="${y}" class="grid"/><text x="${chart.x + chart.w + 8}" y="${y + 4}" class="axis">${Math.round(top * f)}</text>`;
});

// Label every other month, at the first week that starts in it.
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const xTicks = [];
let lastMonth = -1;
let monthCount = 0;
weeks.forEach((w, i) => {
  const m = w.date.getUTCMonth();
  if (m === lastMonth) return;
  lastMonth = m;
  if (i > 0 && monthCount++ % 2 === 0 && px(i) < chart.x + chart.w - 12) {
    xTicks.push(`<text x="${n(px(i))}" y="${baseY + 18}" class="axis" text-anchor="middle">${MONTHS[m]}</text>`);
  }
});

const rows = facts
  .map((f, i) => `<circle cx="${PAD + 5}" cy="${79 + i * 30}" r="4" fill="#bf91f3"/><text x="${PAD + 20}" y="${84 + i * 30}" class="fact">${esc(f)}</text>`)
  .join("\n  ");

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(u.login)}: ${esc(facts.join(", "))}">
  <style>
    text { font-family: 'Segoe UI', Ubuntu, 'Helvetica Neue', sans-serif; }
    .title { font-size: 24px; fill: #70a5fd; }
    .fact { font-size: 15px; fill: #c9d1f5; }
    .sub { font-size: 12px; fill: #7f88b4; }
    .axis { font-size: 11px; fill: #7f88b4; }
    .grid { stroke: #2a2e42; stroke-width: 1; }
  </style>
  <rect width="${W}" height="${H}" rx="10" fill="#1a1b27"/>
  <text x="${PAD}" y="44" class="title">${esc(u.login)}</text>
  <text x="${chart.x + chart.w}" y="36" class="sub" text-anchor="end">contributions per week, last 12 months</text>
  ${rows}
  ${yTicks.join("\n  ")}
  <path d="${area}" fill="#bf91f3" fill-opacity="0.35"/>
  <path d="${line}" fill="none" stroke="#bf91f3" stroke-width="2" stroke-linejoin="round"/>
  ${xTicks.join("\n  ")}
</svg>
`;

await mkdir("dist", { recursive: true });
await writeFile("dist/profile.svg", svg);
console.log(`${u.login}: ${facts.join(" | ")}; busiest week ${peak}, axis top ${top}`);
