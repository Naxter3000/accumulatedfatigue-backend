// Posts a sent issue to Bluesky. Same post shape as the old Supabase function:
//
//   Today's headlines from the world of #cycling:
//
//   <highlight sentence>
//
//   Catch up on pro cycling in two minutes: accumulatedfatigue.com
//
//   #procycling #<extra>
//
// Each edition is posted at most once (editions.bluesky_uri), unless force is set.

const SITE = "https://accumulatedfatigue.com";
const SIGNUP_URL = `${SITE}/?ref=bluesky`;
const SIGNUP_LABEL = "accumulatedfatigue.com";
const OPENER_TAG = "cycling";
const OPENER = `Today's headlines from the world of #${OPENER_TAG}:`;
const SIGNUP_LEAD = "Catch up on pro cycling in two minutes:";
const END_TAGS = ["procycling"];
const MAX_GRAPHEMES = 300;

// Race tags only fire when the race is in yesterday's results or today's race.
export const RACE_TAGS = [
  [/Tour de France Femmes/i, "TDFF"],
  [/Tour de France/i, "TDF"],
  [/Giro d.Italia|\bGiro\b,?\s+stage/i, "Giro"],
  [/Vuelta a Espa|\bLa Vuelta\b|\bVuelta\b,?\s+stage/i, "LaVuelta"],
  [/Paris.Roubaix/i, "ParisRoubaix"],
  [/Tour of Flanders|Ronde van Vlaanderen/i, "RVV"],
  [/Milan.San ?Remo|Milano.Sanremo/i, "MSR"],
];
export const TOPIC_TAGS = [
  [/cyclo.?cross|Superprestige|X2O|Exact Cross|\bCX\b/i, "cyclocross"],
  [/women.s (WorldTour|race|cycling|peloton|team)|\bFemmes\b|Women.s World ?Tour|\bWWT\b/i, "womenscycling"],
];

export const decode = (s) =>
  s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&rsquo;|&lsquo;/g, "'")
    .replace(/&ldquo;|&rdquo;/g, '"').replace(/&nbsp;|&zwnj;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&rarr;/g, "->").replace(/&middot;/g, "·").replace(/\s+/g, " ").trim();
export const stripTags = (s) => decode(s.replace(/<[^>]+>/g, " "));

export function titleAndHighlight(html) {
  const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const title = h1 ? stripTags(h1[1]) : "";
  let highlight = "";
  if (h1) {
    const after = html.slice((h1.index ?? 0) + h1[0].length);
    const p = after.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    if (p) highlight = stripTags(p[1]);
  }
  return { title, highlight };
}

export function extraTag(html) {
  const all = stripTags(html);
  const starts = [all.search(/Yesterday.s results?/i), all.search(/Today.s races?/i)].filter((i) => i >= 0);
  const start = starts.length ? Math.min(...starts) : -1;
  const ends = [all.search(/While you.re here/i), all.search(/Got feedback/i)].filter((i) => i > start);
  const end = ends.length ? Math.min(...ends) : undefined;
  const races = start >= 0 ? all.slice(start, end) : "";
  const stories = start >= 0 ? all.slice(0, start) : all.slice(0, end);
  for (const [re, tag] of RACE_TAGS) if (re.test(races)) return tag;
  for (const [re, tag] of TOPIC_TAGS) if (re.test(races) || re.test(stories)) return tag;
  return null;
}

const seg = new Intl.Segmenter("en", { granularity: "grapheme" });
const graphemes = (s) => [...seg.segment(s)].length;
const enc = new TextEncoder();
const bytes = (s) => enc.encode(s).length;

function shorten(s, maxG) {
  if (graphemes(s) <= maxG) return s;
  let out = "";
  for (const w of s.split(" ")) {
    const next = out ? out + " " + w : w;
    if (graphemes(next + "…") > maxG) break;
    out = next;
  }
  return out.replace(/[,;:]$/, "") + "…";
}

function buildPost(highlight, extra) {
  const tags = extra ? [...END_TAGS, extra] : [...END_TAGS];
  const make = (h, t) =>
    `${OPENER}\n\n${h}\n\n${SIGNUP_LEAD} ${SIGNUP_LABEL}` + (t.length ? `\n\n${t.map((x) => "#" + x).join(" ")}` : "");
  let text = make(highlight, tags);
  while (graphemes(text) > MAX_GRAPHEMES && tags.length > 0) { tags.pop(); text = make(highlight, tags); }
  if (graphemes(text) > MAX_GRAPHEMES) {
    const room = MAX_GRAPHEMES - (graphemes(text) - graphemes(highlight));
    text = make(shorten(highlight, room), tags);
  }
  const facets = [];
  const tagFacet = (at, t) => {
    const start = bytes(text.slice(0, at));
    facets.push({
      index: { byteStart: start, byteEnd: start + bytes("#" + t) },
      features: [{ $type: "app.bsky.richtext.facet#tag", tag: t }],
    });
  };
  const openerAt = text.indexOf("#" + OPENER_TAG);
  if (openerAt >= 0) tagFacet(openerAt, OPENER_TAG);
  const linkAt = text.lastIndexOf(SIGNUP_LABEL);
  if (linkAt >= 0) {
    const start = bytes(text.slice(0, linkAt));
    facets.push({
      index: { byteStart: start, byteEnd: start + bytes(SIGNUP_LABEL) },
      features: [{ $type: "app.bsky.richtext.facet#link", uri: SIGNUP_URL }],
    });
  }
  if (tags.length) {
    let from = text.lastIndexOf("\n\n#");
    for (const t of tags) {
      const at = text.indexOf("#" + t, from);
      if (at < 0) continue;
      tagFacet(at, t);
      from = at + t.length + 1;
    }
  }
  return { text, facets, tags: [OPENER_TAG, ...tags], graphemes: graphemes(text) };
}

async function xrpc(service, path, body, token) {
  const res = await fetch(`${service}/xrpc/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${path} ${res.status}: ${String(out?.error ?? "")} ${String(out?.message ?? "")}`.trim());
  return out;
}

// Returns a plain object describing what happened; never throws.
export async function postToBluesky(pool, date, { dryRun = false, force = false } = {}) {
  const handle = (process.env.BLUESKY_HANDLE ?? "").trim().replace(/^@/, "");
  const appPassword = (process.env.BLUESKY_APP_PASSWORD ?? "").trim();
  const service = process.env.BLUESKY_SERVICE ?? "https://bsky.social";

  const { rows } = await pool.query(
    "select edition_date::text as edition_date, subject, body_html, bluesky_uri from accumulatedfatigue.editions where edition_date = $1",
    [date],
  );
  const ed = rows[0];
  if (!ed || !ed.body_html) return { status: 404, body: { error: "no_edition", date } };
  if (ed.bluesky_uri && !force && !dryRun) return { status: 200, body: { status: "already_posted", uri: ed.bluesky_uri } };

  const { title, highlight } = titleAndHighlight(ed.body_html);
  const post = buildPost(highlight || ed.subject || "Today's pro cycling news", extraTag(ed.body_html));
  const record = {
    $type: "app.bsky.feed.post",
    text: post.text,
    facets: post.facets,
    langs: ["en"],
    createdAt: new Date().toISOString(),
    embed: {
      $type: "app.bsky.embed.external",
      external: {
        uri: `${SITE}/archive/issue.html?d=${date}&ref=bluesky`,
        title: title || ed.subject || "Accumulated Fatigue",
        description: highlight || "Today's pro cycling briefing.",
      },
    },
  };

  if (dryRun) {
    return { status: 200, body: { status: "dry_run", graphemes: post.graphemes, tags: post.tags, record, configured: !!(handle && appPassword) } };
  }
  if (!handle || !appPassword) return { status: 503, body: { error: "not_configured" } };

  try {
    const session = await xrpc(service, "com.atproto.server.createSession", { identifier: handle, password: appPassword });
    const created = await xrpc(service, "com.atproto.repo.createRecord", {
      repo: session.did, collection: "app.bsky.feed.post", record,
    }, session.accessJwt);
    await pool.query(
      "update accumulatedfatigue.editions set bluesky_uri = $2, bluesky_posted_at = now(), bluesky_error = null where edition_date = $1",
      [date, created.uri],
    );
    const rkey = String(created.uri).split("/").pop();
    return { status: 200, body: { status: "posted", uri: created.uri, url: `https://bsky.app/profile/${session.handle ?? handle}/post/${rkey}` } };
  } catch (e) {
    const msg = String(e?.message ?? e).slice(0, 300);
    await pool.query("update accumulatedfatigue.editions set bluesky_error = $2 where edition_date = $1", [date, msg]).catch(() => {});
    return { status: 502, body: { error: "post_failed", detail: msg } };
  }
}
