// Generates dist/languages.svg: a bar chart of the most used languages across
// the owner's non-fork public repos, by bytes of code. Every bar carries its
// own name and percentage, so nothing has to be matched to a colour legend.
//
// Usage: node .github/scripts/languages-card.mjs <github-username>
// Uses GITHUB_TOKEN when set (higher rate limit); works without it too.

import { mkdir, writeFile } from "node:fs/promises";

const user = process.argv[2] || process.env.GITHUB_REPOSITORY_OWNER;
if (!user) throw new Error("Pass a GitHub username as the first argument.");

const TOP = 6;
// Notebook byte counts include embedded outputs and images, which swamps real code.
const EXCLUDE = new Set(["Jupyter Notebook"]);
const COLORS = ["#70a5fd", "#38bdae", "#bf91f3", "#ff9e64", "#f7768e", "#e0af68"];

const headers = { "User-Agent": "profile-readme-languages-card", Accept: "application/vnd.github+json" };
if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

async function get(url) {
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  return res.json();
}

const repos = [];
for (let page = 1; ; page++) {
  const batch = await get(`https://api.github.com/users/${user}/repos?per_page=100&type=owner&page=${page}`);
  repos.push(...batch);
  if (batch.length < 100) break;
}

const totals = new Map();
for (const repo of repos.filter((r) => !r.fork)) {
  const langs = await get(repo.languages_url);
  for (const [name, bytes] of Object.entries(langs)) {
    if (!EXCLUDE.has(name)) totals.set(name, (totals.get(name) || 0) + bytes);
  }
}

const sum = [...totals.values()].reduce((a, b) => a + b, 0);
if (!sum) throw new Error(`No language data found for ${user}.`);
const rows = [...totals.entries()]
  .sort((a, b) => b[1] - a[1])
  .slice(0, TOP)
  .map(([name, bytes]) => ({ name, pct: (bytes / sum) * 100 }));

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const W = 840;
const PAD = 28;
const LABEL_W = 130; // language name column
const PCT_W = 64; // percentage column
const ROW_H = 34;
const TOP_H = 64;
const H = TOP_H + rows.length * ROW_H + PAD - 10;
const trackX = PAD + LABEL_W;
const trackW = W - trackX - PCT_W - PAD;
const max = rows[0].pct;

const bars = rows
  .map((r, i) => {
    const y = TOP_H + i * ROW_H;
    const w = Math.max(4, (r.pct / max) * trackW);
    const color = COLORS[i % COLORS.length];
    const pct = r.pct >= 10 ? r.pct.toFixed(0) : r.pct.toFixed(1);
    return `  <g>
    <text x="${PAD}" y="${y + 15}" class="name">${esc(r.name)}</text>
    <rect x="${trackX}" y="${y + 2}" width="${trackW}" height="16" rx="8" fill="#24283b"/>
    <rect x="${trackX}" y="${y + 2}" width="${w.toFixed(1)}" height="16" rx="8" fill="${color}"/>
    <text x="${W - PAD}" y="${y + 15}" class="pct" text-anchor="end">${pct}%</text>
  </g>`;
  })
  .join("\n");

const label = rows.map((r) => `${r.name} ${r.pct.toFixed(1)}%`).join(", ");
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Most used languages: ${esc(label)}">
  <style>
    text { font-family: 'Segoe UI', Ubuntu, 'Helvetica Neue', sans-serif; }
    .title { font-size: 22px; fill: #70a5fd; }
    .sub { font-size: 12px; fill: #7f88b4; }
    .name { font-size: 15px; fill: #c9d1f5; }
    .pct { font-size: 15px; font-weight: 600; fill: #ffffff; }
  </style>
  <rect width="${W}" height="${H}" rx="10" fill="#1a1b27"/>
  <text x="${PAD}" y="36" class="title">Most used languages</text>
  <text x="${W - PAD}" y="36" class="sub" text-anchor="end">share of code across my public repos</text>
${bars}
</svg>
`;

await mkdir("dist", { recursive: true });
await writeFile("dist/languages.svg", svg);
console.log(rows.map((r) => `${r.name.padEnd(14)} ${r.pct.toFixed(1)}%`).join("\n"));
