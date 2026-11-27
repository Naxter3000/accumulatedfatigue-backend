// Daily headline digest.
//
// The writer used to search every outlet one by one, which was the biggest
// token cost of the daily run. Now this service reads each outlet's RSS feed
// itself and hands the writer one compact list of the last 24 hours.
//
// Feeds are best guesses that can be corrected without a redeploy: overrides are
// stored in the digest_feeds table (POST /api/digest-feeds), and
// GET /api/digest?debug=1 shows what happened for every outlet and every URL.

import { OUTLET_NAMES } from "./render.js";

const CYCLING = /cicl|cycl|radsport|wieler|wielren|bike|giro\b|tour de|vuelta|pogac|pogačar|evenepoel|vingegaard|van der poel|roglic|roglič|bernal|quintana|egan|kolesar|velo|peloton|uci\b|paris-roubaix|flanders|lombardia|cross\b/i;

// name, candidate URLs (feeds first, then a section page the code can scan for a feed link), optional keyword filter.
export const DEFAULT_FEEDS = [
  ["Cyclingnews", ["https://www.cyclingnews.com/feeds.xml"]],
  ["Cycling Weekly", ["https://www.cyclingweekly.com/feeds.xml", "https://www.cyclingweekly.com/racing"]],
  ["Rouleur", ["https://www.rouleur.cc/blogs/the-rouleur-journal.atom", "https://www.rouleur.cc/blogs/journal.atom", "https://www.rouleur.cc/"]],
  ["The Inner Ring", ["https://inrng.com/feed/"]],
  ["CyclingUpToDate", ["https://cyclinguptodate.com/rss", "https://cyclinguptodate.com/feed", "https://cyclinguptodate.com/cycling"]],
  ["road.cc", ["https://road.cc/rss", "https://road.cc/category/topics/racing"]],
  ["IDLProcycling", ["https://www.idlprocycling.com/feed/", "https://www.idlprocycling.com/cycling-news"]],
  ["The Athletic", ["https://www.nytimes.com/athletic/rss/news/", "https://www.nytimes.com/athletic/cycling/"], true],
  ["Velo", ["https://velo.outsideonline.com/feed/"]],
  ["Escape Collective", ["https://escapecollective.com/feed/"]],
  ["Domestique", ["https://www.domestiquecycling.com/en/feed", "https://www.domestiquecycling.com/feed", "https://www.domestiquecycling.com/en/"]],
  ["L'Équipe", ["https://dwh.lequipe.fr/api/edito/rss?path=/Cyclisme/"]],
  ["Vélo Magazine", ["https://www.velomagazine.com/feed/", "https://www.velomagazine.com/"]],
  ["Marca", ["https://e00-marca.uecdn.es/rss/ciclismo.xml"]],
  ["Diario AS", ["https://as.com/rss/ciclismo/portada.xml", "https://as.com/ciclismo/"]],
  ["Sporza", ["https://sporza.be/nl/categorie/wielrennen.rss/", "https://sporza.be/nl/categorie/wielrennen/"]],
  ["Het Nieuwsblad", ["https://www.nieuwsblad.be/wielrennen"]],
  ["Het Laatste Nieuws", ["https://www.hln.be/wielrennen/rss.xml"]],
  ["WielerFlits", ["https://www.wielerflits.nl/feed/"]],
  ["NOS", ["https://feeds.nos.nl/nossportwielrennen"]],
  ["Feltet.dk", ["https://www.feltet.dk/feed/", "https://feltet.dk/feed/", "https://www.feltet.dk/"]],
  ["La Gazzetta dello Sport", ["https://www.gazzetta.it/rss/ciclismo.xml"]],
  ["Tuttobiciweb", ["https://www.tuttobiciweb.it/feed/", "https://www.tuttobiciweb.it/"]],
  ["RTV SLO", ["https://img.rtvslo.si/feeds/04.xml", "https://www.rtvslo.si/sport/kolesarstvo"], true],
  ["El Tiempo", ["https://www.eltiempo.com/rss/deportes_ciclismo.xml", "https://www.eltiempo.com/rss/deportes.xml"], true],
  ["Radsport-News", ["https://www.radsport-news.com/rss/", "https://www.radsport-news.com/feed/", "https://www.radsport-news.com/"]],
  ["Tour-Magazin", ["https://www.tour-magazin.de/feed/", "https://www.tour-magazin.de/profi-radsport/"]],
];

// Shopping and deal posts are not news. Drop them by address first, then by obvious title words.
const JUNK_URL = /\/(deals?|products?|reviews?|buying-guides?|cycling-kit-accessories|cycling-tech-components|best-[a-z0-9-]+|advice|sponsored|shop)\//i;
const JUNK_TITLE = /black friday|cyber monday|\d+ ?% off|percent off|price drop|on sale\b|discount code|gift guide|buying guide/i;
const isJunk = (i) => JUNK_URL.test(i.url) || JUNK_TITLE.test(i.title);
const clip = (t, n = 130) => (t.length > n ? t.slice(0, n - 1).trimEnd() + "\u2026" : t);

const UA = "Mozilla/5.0 (compatible; AccumulatedFatigueBot/1.0; +https://accumulatedfatigue.com)";

// ---------- parsing ----------

const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', ndash: "-", mdash: "-", hellip: "..." };
function decode(s) {
  return String(s ?? "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] === "#") {
        const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
      }
      return NAMED[e.toLowerCase()] ?? m;
    })
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const tag = (block, name) => {
  const m = block.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, "i"));
  return m ? m[1] : "";
};

function cleanUrl(u) {
  try {
    const url = new URL(decode(u).trim());
    for (const k of [...url.searchParams.keys()]) if (/^(utm_|fbclid|gclid|ref$|cmp$|xtor|at_)/i.test(k)) url.searchParams.delete(k);
    url.hash = "";
    return url.toString();
  } catch {
    return "";
  }
}

export function parseFeed(xml, baseUrl = "") {
  const items = [];
  const blocks = xml.match(/<(item|entry)\b[\s\S]*?<\/\1>/gi) || [];
  for (const b of blocks) {
    const title = decode(tag(b, "title"));
    let link = decode(tag(b, "link"));
    if (!link) {
      const alt = b.match(/<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i)
        || b.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*rel=["']alternate["']/i)
        || b.match(/<link\b[^>]*href=["']([^"']+)["']/i);
      link = alt ? alt[1] : decode(tag(b, "guid"));
    }
    if (link && baseUrl) { try { link = new URL(link, baseUrl).toString(); } catch { /* keep */ } }
    const when = decode(tag(b, "pubDate") || tag(b, "published") || tag(b, "updated") || tag(b, "dc:date"));
    const ts = when ? Date.parse(when) : NaN;
    if (title && link) items.push({ title, url: cleanUrl(link), ts: Number.isNaN(ts) ? null : ts });
  }
  return items;
}

function findFeedLinks(html, baseUrl) {
  const out = [];
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const t = m[0];
    if (!/type=["']application\/(rss|atom)\+xml["']/i.test(t)) continue;
    const href = t.match(/href=["']([^"']+)["']/i);
    if (!href) continue;
    try { out.push(new URL(decode(href[1]), baseUrl).toString()); } catch { /* skip */ }
  }
  return out.slice(0, 3);
}

// ---------- fetching ----------

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[?::1\]?$)/i;
export function isSafeUrl(u) {
  try {
    const url = new URL(u);
    return (url.protocol === "https:" || url.protocol === "http:") && !PRIVATE_HOST.test(url.hostname) && url.hostname.includes(".");
  } catch {
    return false;
  }
}

async function getText(url, deadline, fetchImpl) {
  const left = deadline - Date.now();
  if (left < 500) throw new Error("out of time");
  const r = await fetchImpl(url, {
    redirect: "follow",
    headers: { "User-Agent": UA, Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, text/html;q=0.8, */*;q=0.5", "Accept-Language": "en,nl;q=0.8,fr;q=0.6,es;q=0.6,it;q=0.6,de;q=0.6,da;q=0.6" },
    signal: AbortSignal.timeout(Math.min(9000, left)),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const text = await r.text();
  return text.length > 3_000_000 ? text.slice(0, 3_000_000) : text;
}

// Tries each candidate URL in order. A candidate may be a feed, or a page that links to one.
async function readOutlet(name, urls, useFilter, hours, deadline, fetchImpl, max = 8) {
  const attempts = [];
  const cutoff = Date.now() - hours * 3600 * 1000;
  for (const url of urls) {
    if (!isSafeUrl(url)) { attempts.push({ url, error: "unsafe url" }); continue; }
    if (Date.now() > deadline - 500) { attempts.push({ url, error: "out of time" }); break; }
    const queue = [url];
    let followed = 0;
    while (queue.length) {
      const u = queue.shift();
      try {
        const body = await getText(u, deadline, fetchImpl);
        let items = parseFeed(body, u);
        if (items.length) {
          attempts.push({ url: u, ok: true, parsed: items.length });
          const recent = items.filter((i) => i.ts === null || i.ts >= cutoff);
          const newest = items.reduce((m, i) => (i.ts !== null && i.ts > m ? i.ts : m), 0) || null;
          const kept = (useFilter ? recent.filter((i) => CYCLING.test(i.title) || CYCLING.test(i.url)) : recent)
            .filter((i) => !isJunk(i))
            .sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));
          const seen = new Set();
          const unique = kept.filter((i) => (seen.has(i.url) ? false : seen.add(i.url)));
          return { name, status: "ok", feed: u, parsed: items.length, newest, items: unique.slice(0, max).map((i) => ({ ...i, title: clip(i.title) })), attempts };
        }
        // A real feed with no items right now is a good answer ("nothing new"), not a failure.
        if (/<(rss|feed|rdf:rdf|channel)\b/i.test(body.slice(0, 3000)) && !/<html\b/i.test(body.slice(0, 500))) {
          attempts.push({ url: u, ok: true, parsed: 0 });
          return { name, status: "ok", feed: u, parsed: 0, items: [], attempts };
        }
        const links = followed < 1 ? findFeedLinks(body, u) : [];
        attempts.push({ url: u, error: links.length ? "page, following its feed link" : "no feed items found" });
        if (links.length) { followed += 1; queue.push(...links); }
      } catch (e) {
        attempts.push({ url: u, error: String(e.message || e).slice(0, 80) });
      }
    }
  }
  const last = attempts.filter((a) => a.error).pop();
  return { name, status: "failed", error: last?.error ?? "no urls", items: [], attempts };
}

export async function ensureDigestTables(pool) {
  await pool.query(`
    create table if not exists accumulatedfatigue.digest_feeds (
      outlet_name text primary key,
      urls text[] not null,
      use_filter boolean not null default false,
      updated_at timestamptz not null default now()
    );
    create table if not exists accumulatedfatigue.digest_runs (
      run_day date primary key,
      payload jsonb not null,
      created_at timestamptz not null default now()
    );`);
}

async function loadFeedList(pool) {
  const list = new Map(DEFAULT_FEEDS.map(([name, urls, filter]) => [name, { urls, filter: !!filter }]));
  try {
    const { rows } = await pool.query("select outlet_name, urls, use_filter from accumulatedfatigue.digest_feeds");
    for (const r of rows) list.set(r.outlet_name, { urls: r.urls, filter: r.use_filter });
  } catch { /* table not there yet: defaults only */ }
  return list;
}

export async function runDigest(pool, { hours = 24, max = 8, fetchImpl = fetch, budgetMs = 38000 } = {}) {
  const deadline = Date.now() + budgetMs;
  const list = await loadFeedList(pool);
  const jobs = [...list.entries()]
    .filter(([name]) => OUTLET_NAMES.includes(name))
    .map(([name, v]) => readOutlet(name, v.urls, v.filter, hours, deadline, fetchImpl, max));
  const results = await Promise.all(jobs);
  const order = new Map(OUTLET_NAMES.map((n, i) => [n, i]));
  results.sort((a, b) => order.get(a.name) - order.get(b.name));
  return { generated_at: new Date().toISOString(), hours, results };
}

const hhmm = (ts) => {
  if (ts === null) return "??:??";
  const d = new Date(ts);
  return `${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")} ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
};

export function formatDigest(run, credits = []) {
  const lines = [];
  const ok = run.results.filter((r) => r.status === "ok");
  const failed = run.results.filter((r) => r.status === "failed");
  lines.push(`DIGEST ${run.generated_at.slice(0, 16).replace("T", " ")} UTC. Items published in the last ${run.hours}h, newest first, times are UTC (MM-DD HH:MM).`);
  lines.push(`Feed read OK for ${ok.length} of ${run.results.length} outlets. FAILED (use the fallback search for these): ${failed.length ? failed.map((r) => r.name).join(", ") : "none"}.`);
  lines.push("");
  for (const r of ok) {
    lines.push(`## ${r.name}${r.items.length ? "" : " (nothing in the last " + run.hours + "h)"}`);
    for (const i of r.items) lines.push(`${hhmm(i.ts)} ${i.title} | ${i.url}`);
  }
  if (failed.length) {
    lines.push("");
    lines.push("## FAILED");
    for (const r of failed) lines.push(`${r.name}: ${r.error}`);
  }
  lines.push("");
  const have = new Map(credits.map((c) => [c.outlet_name, c.credits]));
  const board = OUTLET_NAMES.map((n) => [n, have.get(n) ?? 0]).sort((a, b) => a[1] - b[1]);
  lines.push("CREDITS in the last 14 days, fewest first: " + board.map(([n, c]) => `${n} ${c}`).join(", "));
  return lines.join("\n");
}

// What the send step needs later: which outlets were read fine and how many items they had.
export function digestSummary(run) {
  return {
    generated_at: run.generated_at,
    outlets: Object.fromEntries(run.results.map((r) => [r.name, r.status === "ok" ? { ok: true, items: r.items.length } : { ok: false, error: r.error }])),
  };
}

// Looks at one address the way the digest would, so feeds can be found and fixed without a redeploy.
export async function probeUrl(url, fetchImpl = fetch) {
  if (!isSafeUrl(url)) return { ok: false, error: "unsafe or invalid url" };
  const deadline = Date.now() + 12000;
  try {
    const left = deadline - Date.now();
    const r = await fetchImpl(url, { redirect: "follow", headers: { "User-Agent": UA, Accept: "*/*" }, signal: AbortSignal.timeout(left) });
    const body = (await r.text()).slice(0, 2_000_000);
    const items = parseFeed(body, url);
    return {
      ok: r.ok, status: r.status, final_url: r.url, content_type: r.headers.get("content-type"), bytes: body.length,
      feed_items: items.length, sample: items.slice(0, 3).map((i) => ({ ...i, when: i.ts ? new Date(i.ts).toISOString() : null })),
      feed_links: findFeedLinks(body, url),
      rss_like_links: [...new Set([...body.matchAll(/href=["']([^"']*(?:rss|feed|atom|sitemap)[^"']*)["']/gi)].map((m) => { try { return new URL(m[1], url).toString(); } catch { return null; } }).filter(Boolean))].slice(0, 12),
      head: body.slice(0, 300).replace(/\s+/g, " "),
    };
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 120), cause: e.cause ? String(e.cause.code || e.cause.message || e.cause).slice(0, 80) : undefined };
  }
}
