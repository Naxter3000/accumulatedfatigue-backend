// Posts each sent issue to X automatically, through Buffer's API (Buffer
// pays X for API access, and its free plan includes the API). Same post as
// the admin page's "Post to X" button:
//
//   Today's #cycling headlines: <highlight sentence> <link to the issue> #procycling #<extra>
//
// Each edition is posted at most once (editions.x_post_id), unless force is set.
// Settings: BUFFER_API_KEY (required), BUFFER_CHANNEL_ID (optional, found
// automatically: the first X/Twitter channel on the Buffer account).

import { titleAndHighlight, extraTag } from "./bluesky.js";

const X_LIMIT = 280;
const X_OPENER = "Today's #cycling headlines:";
const END_TAGS = ["procycling"];
const issueUrl = (day) => `https://accumulatedfatigue.com/archive/issue.html?d=${day}&ref=x`;

const chars = (s) => Array.from(s).length;
// X counts any link as 23 characters.
const xLen = (t) => {
  const urls = t.match(/https?:\/\/\S+/g) || [];
  return chars(t.replace(/https?:\/\/\S+/g, "")) + urls.length * 23;
};

function shorten(s, max) {
  if (chars(s) <= max) return s;
  let out = "";
  for (const w of s.split(" ")) {
    const next = out ? out + " " + w : w;
    if (chars(next + "…") > max) break;
    out = next;
  }
  return out.replace(/[,;:]$/, "") + "…";
}

export function buildXText(day, highlight, tag) {
  const tags = tag ? [...END_TAGS, tag] : [...END_TAGS];
  const make = (h, t) => `${X_OPENER} ${h} ${issueUrl(day)}` + (t.length ? " " + t.map((x) => "#" + x).join(" ") : "");
  let text = make(highlight, tags);
  while (xLen(text) > X_LIMIT && tags.length > END_TAGS.length) { tags.pop(); text = make(highlight, tags); }
  if (xLen(text) > X_LIMIT) {
    const room = X_LIMIT - (xLen(text) - chars(highlight));
    text = make(shorten(highlight, room), tags);
  }
  return text;
}

async function buffer(query) {
  const res = await fetch("https://api.buffer.com", {
    method: "POST",
    headers: { Authorization: `Bearer ${(process.env.BUFFER_API_KEY ?? "").trim()}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(20000),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`buffer ${res.status}: ${JSON.stringify(out).slice(0, 200)}`);
  if (out.errors?.length) throw new Error(`buffer: ${out.errors.map((e) => e.message).join("; ").slice(0, 200)}`);
  return out.data ?? {};
}

let cachedChannel = null;
async function xChannelId() {
  const fixed = (process.env.BUFFER_CHANNEL_ID ?? "").trim();
  if (fixed) return fixed;
  if (cachedChannel) return cachedChannel;
  const orgs = (await buffer("query { account { organizations { id name } } }")).account?.organizations ?? [];
  for (const org of orgs) {
    const chans = (await buffer(`query { channels(input: { organizationId: ${JSON.stringify(org.id)} }) { id name service } }`)).channels ?? [];
    const x = chans.find((c) => /^(twitter|x)$/i.test(String(c.service)));
    if (x) { cachedChannel = x.id; return x.id; }
  }
  throw new Error("no X channel connected in Buffer");
}

async function createPost(channelId, text) {
  const fields = `... on PostActionSuccess { post { id dueAt } } ... on MutationError { message }`;
  const attempt = async (modePart) => {
    const data = await buffer(`mutation { createPost(input: { text: ${JSON.stringify(text)}, channelId: ${JSON.stringify(channelId)}, schedulingType: automatic, ${modePart} }) { ${fields} } }`);
    const r = data.createPost ?? {};
    if (r.message) throw new Error(`buffer: ${r.message}`);
    if (!r.post?.id) throw new Error("buffer: no post returned");
    return r.post;
  };
  try {
    return await attempt("mode: shareNow");
  } catch (e) {
    // Fall back to an exact time two minutes from now, which Buffer documents.
    const dueAt = new Date(Date.now() + 2 * 60 * 1000).toISOString();
    try {
      return await attempt(`mode: customScheduled, dueAt: ${JSON.stringify(dueAt)}`);
    } catch (e2) {
      throw new Error(`${e.message} | ${e2.message}`);
    }
  }
}

// Returns { status, body }; never throws.
export async function postToX(pool, date, { dryRun = false, force = false } = {}) {
  const { rows } = await pool.query(
    "select edition_date::text as edition_date, subject, body_html, x_post_id from accumulatedfatigue.editions where edition_date = $1",
    [date],
  );
  const ed = rows[0];
  if (!ed || !ed.body_html) return { status: 404, body: { error: "no_edition", date } };
  if (ed.x_post_id && !force && !dryRun) return { status: 200, body: { status: "already_posted", id: ed.x_post_id } };

  const { highlight } = titleAndHighlight(ed.body_html);
  const text = buildXText(date, highlight || ed.subject || "Today's pro cycling news", extraTag(ed.body_html));
  const configured = !!(process.env.BUFFER_API_KEY ?? "").trim();
  if (dryRun) return { status: 200, body: { status: "dry_run", text, length: xLen(text), configured } };
  if (!configured) return { status: 503, body: { error: "not_configured" } };

  try {
    const post = await createPost(await xChannelId(), text);
    await pool.query(
      "update accumulatedfatigue.editions set x_post_id = $2, x_posted_at = now(), x_error = null where edition_date = $1",
      [date, post.id],
    );
    return { status: 200, body: { status: "posted", id: post.id, due_at: post.dueAt ?? null, text } };
  } catch (e) {
    const msg = String(e?.message ?? e).slice(0, 300);
    await pool.query("update accumulatedfatigue.editions set x_error = $2 where edition_date = $1", [date, msg]).catch(() => {});
    return { status: 502, body: { error: "post_failed", detail: msg } };
  }
}
