// Accumulated Fatigue backend (replaces the old Supabase Edge Functions).
//
// The public routes keep the old paths (/functions/v1/<name> and
// /rest/v1/rpc/get_newsletter_stats), so the website only needs its base URL
// changed. Extra routes under /api/ are for the daily writer.
//
// Settings (environment variables, set in Render, never in this code):
//   DATABASE_URL           Neon connection string
//   PUBLIC_BASE_URL        this service's public URL, used in unsubscribe links
//   RESEND_API_KEY         Resend API key
//   SEND_SECRET            shared secret for the daily writer (x-send-secret)
//   ADMIN_API_SECRET       secret for /functions/v1/resend-admin (x-admin-secret)
//   RESEND_WEBHOOK_SECRET  Resend webhook signing secret (whsec_...)
//   TURNSTILE_SECRET       Cloudflare Turnstile secret key
//   ADMIN_PASSWORD         password for the admin page
//   BLUESKY_HANDLE, BLUESKY_APP_PASSWORD
//   IMPORT_TOKEN           one-time token for the data import (remove afterwards)
//   ALERT_EMAIL            where the "issue didn't go out" alert goes
//   BUFFER_API_KEY         Buffer API key, used to post each issue to X

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { postToBluesky, titleAndHighlight, extraTag, decode } from "./bluesky.js";
import { postToX } from "./xpost.js";
import { renderEmail, OUTLET_NAMES } from "./render.js";
import { ensureDigestTables, runDigest, formatDigest, digestSummary, isSafeUrl, probeUrl, DEFAULT_FEEDS } from "./digest.js";

const env = (k, d = "") => (process.env[k] ?? d).trim();
const PORT = Number(process.env.PORT || 10000);
const PUBLIC_BASE_URL = env("PUBLIC_BASE_URL").replace(/\/+$/, "");
const SITE_URL = "https://accumulatedfatigue.com";
const FROM_EMAIL = "Accumulated Fatigue <news@accumulatedfatigue.com>";
const ALLOWED_ORIGINS = new Set(["https://accumulatedfatigue.com", "https://www.accumulatedfatigue.com"]);

// pg returns DATE columns as strings, never shifted by the server's timezone.
pg.types.setTypeParser(1082, (v) => v);

const pool = new pg.Pool({
  connectionString: env("DATABASE_URL"),
  ssl: env("DATABASE_URL").includes("sslmode=disable") ? false : { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
});
pool.on("error", (e) => console.error("pg pool error:", e.message));

const q = (text, params) => pool.query(text, params);

// ---------- helpers ----------

function cors(req, methods = "POST, OPTIONS") {
  const origin = req.headers.origin ?? "";
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.has(origin) ? origin : SITE_URL,
    "Access-Control-Allow-Methods": methods,
    "Access-Control-Allow-Headers": "Content-Type, apikey, Authorization",
    "Vary": "Origin",
  };
}

function send(res, status, body, headers = {}) {
  const isJson = body !== null && body !== undefined && typeof body !== "string";
  res.writeHead(status, {
    ...(isJson ? { "Content-Type": "application/json" } : {}),
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body ?? "");
}

const redirect = (res, url) => { res.writeHead(302, { Location: url }); res.end(); };

function readBody(req, limit = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new Error("too_large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function parseJson(raw) {
  try { return JSON.parse(raw); } catch { return undefined; }
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) { crypto.timingSafeEqual(ba, ba); return false; }
  return crypto.timingSafeEqual(ba, bb);
}

const hasSecret = (req, header, envKey) => {
  const expected = env(envKey);
  const provided = req.headers[header] ?? "";
  return !!expected && !!provided && safeEqual(provided, expected);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const unsubUrl = (token) => `${PUBLIC_BASE_URL}/functions/v1/unsubscribe?token=${token}`;

async function resend(pathname, payload, method = "POST") {
  return fetch(`https://api.resend.com${pathname}`, {
    method,
    headers: { Authorization: `Bearer ${env("RESEND_API_KEY")}`, "Content-Type": "application/json" },
    body: payload === undefined ? undefined : JSON.stringify(payload),
    signal: AbortSignal.timeout(30000),
  });
}

// ---------- signup guard (was a database trigger) ----------
// Returns true if the address should be silently dropped.

const BLOCKED_DOMAINS = new Set([
  "vtext.com", "vzwpix.com", "txt.att.net", "mms.att.net", "tmomail.net",
  "messaging.sprintpcs.com", "pm.sprint.com", "vmobl.com", "mymetropcs.com",
  "sms.myboostmobile.com", "myboostmobile.com", "msg.fi.google.com",
  "text.republicwireless.com", "mailinator.com", "guerrillamail.com",
  "10minutemail.com", "yopmail.com", "tempmail.com", "sharklasers.com", "trashmail.com",
]);
const FREEMAIL = new Set([
  "gmail.com", "googlemail.com", "hotmail.com", "outlook.com", "live.com", "msn.com",
  "yahoo.com", "icloud.com", "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com",
  "gmx.de", "gmx.net", "web.de",
]);

async function shouldDropSignup(email) {
  const [local, domain] = email.split("@");
  if ((local.match(/\./g) || []).length >= 3) return true;
  if (BLOCKED_DOMAINS.has(domain)) return true;
  if (domain === "gmail.com" || domain === "googlemail.com") {
    const norm = local.split("+")[0].replace(/\./g, "");
    const { rows } = await q(
      `select 1 from accumulatedfatigue.subscribers s
       where split_part(s.email, '@', 2) in ('gmail.com', 'googlemail.com')
         and replace(split_part(split_part(lower(s.email), '@', 1), '+', 1), '.', '') = $1
         and lower(s.email) <> $2
       limit 1`,
      [norm, email],
    );
    if (rows.length) return true;
  }
  const hour = await q("select count(*)::int n from accumulatedfatigue.subscribers where created_at > now() - interval '1 hour'");
  if (hour.rows[0].n >= 20) return true;
  if (!FREEMAIL.has(domain)) {
    const day = await q(
      "select count(*)::int n from accumulatedfatigue.subscribers where split_part(email, '@', 2) = $1 and created_at > now() - interval '24 hours'",
      [domain],
    );
    if (day.rows[0].n >= 3) return true;
  }
  return false;
}

// ---------- welcome email (was a database trigger) ----------

async function sendWelcomeEmail(email, unsubscribeToken) {
  if (!env("RESEND_API_KEY")) return;
  const html = '<div style="max-width:600px;margin:0 auto;background:#f1efea;color:#1b2024;font-family:\'IBM Plex Sans\',Arial,sans-serif;padding:28px 20px 40px;">'
    + '<div style="font-family:Arial,sans-serif;font-weight:800;text-transform:uppercase;letter-spacing:0.01em;font-size:20px;color:#1b2024;margin-bottom:18px;">Accumulated <span style="color:#e4572e;">Fatigue</span></div>'
    + '<h1 style="font-family:Arial,sans-serif;font-weight:800;text-transform:uppercase;font-size:26px;line-height:1.05;margin:0 0 12px;">You\'re in</h1>'
    + '<p style="margin:0 0 14px;color:#5b6470;font-size:16px;line-height:1.55;">Thanks for subscribing. Every morning you\'ll get one short email with the day\'s pro cycling news, yesterday\'s results and today\'s race, pulled from 25+ outlets and credited to each of them.</p>'
    + '<p style="margin:0 0 14px;color:#5b6470;font-size:16px;line-height:1.55;">Your first issue arrives with the next morning send, around 9am Central European time.</p>'
    + '<p style="margin:22px 0;"><a href="https://accumulatedfatigue.com/archive/?ref=welcome" style="background:#e4572e;color:#fff8f4;padding:12px 20px;border-radius:999px;text-decoration:none;font-weight:bold;font-family:Arial,sans-serif;">Read recent issues</a></p>'
    + `<p style="margin:28px 0 0;color:#8891a0;font-size:12px;line-height:1.5;">Didn't sign up? Someone may have entered your address by mistake. <a href="${unsubUrl(unsubscribeToken)}" style="color:#8891a0;text-decoration:underline;">Unsubscribe with one click</a> and you won't hear from us again.</p>`
    + "</div>";
  try {
    const r = await resend("/emails", { from: FROM_EMAIL, to: [email], subject: "Welcome to Accumulated Fatigue", html });
    if (!r.ok) console.error("welcome email failed:", r.status, (await r.text()).slice(0, 200));
  } catch (e) {
    console.error("welcome email error:", e.message);
  }
}

// ---------- routes ----------

async function subscribe(req, res) {
  const h = cors(req);
  const reply = (status, body) => send(res, status, body, { "Cache-Control": "no-store", ...h });
  const denied = () => reply(403, { ok: false, error: "verification_failed" });
  if (!env("TURNSTILE_SECRET")) return reply(503, { ok: false, error: "not_configured" });

  const body = parseJson(await readBody(req, 20000));
  if (!body || typeof body !== "object") return reply(400, { ok: false, error: "bad_request" });

  const email = String(body.email ?? "").trim().toLowerCase();
  const honeypot = String(body.website ?? "");
  const elapsed = Number(body.elapsed_ms ?? 0);
  const token = String(body.token ?? "");
  const rawSource = String(body.source ?? "").trim().toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 40);
  const source = rawSource || null;

  if (honeypot.length > 0) return denied();
  if (!Number.isFinite(elapsed) || elapsed < 2500) return denied();
  if (!token || token.length > 2048) return denied();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return reply(400, { ok: false, error: "invalid_email" });
  }
  // Same rules as the old database check constraint.
  if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(email) || email.includes("..")
    || email.startsWith(".") || email.includes(".@")) {
    return reply(400, { ok: false, error: "invalid_email" });
  }

  const ip = req.headers["cf-connecting-ip"] ?? String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() ?? null;
  const form = new URLSearchParams({ secret: env("TURNSTILE_SECRET"), response: token });
  if (ip) form.set("remoteip", ip);
  let verified = false;
  try {
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form,
      signal: AbortSignal.timeout(10000),
    });
    const out = r.ok ? await r.json() : {};
    verified = out?.success === true && out?.action === "signup" && ALLOWED_ORIGINS.has(`https://${out?.hostname ?? ""}`);
  } catch { verified = false; }
  if (!verified) return denied();

  const existing = await q("select status, unsubscribe_token from accumulatedfatigue.subscribers where email = $1", [email]);
  if (existing.rows.length) {
    const row = existing.rows[0];
    if (row.status === "active") return reply(409, { ok: false, error: "duplicate" });
    await q(
      "update accumulatedfatigue.subscribers set status = 'active', confirmed_at = now(), unsubscribed_at = null where email = $1",
      [email],
    );
    await sendWelcomeEmail(email, row.unsubscribe_token);
    return reply(201, { ok: true, resubscribed: true });
  }

  // Silently dropped addresses still get a success answer, on purpose.
  if (await shouldDropSignup(email)) return reply(201, { ok: true });

  try {
    const ins = await q(
      `insert into accumulatedfatigue.subscribers (email, status, confirmed_at, source)
       values ($1, 'active', now(), $2) returning unsubscribe_token`,
      [email, source],
    );
    await sendWelcomeEmail(email, ins.rows[0].unsubscribe_token);
    return reply(201, { ok: true });
  } catch (e) {
    if (e.code === "23505") return reply(409, { ok: false, error: "duplicate" });
    if (e.code === "23514") return reply(400, { ok: false, error: "invalid_email" });
    console.error("subscribe insert failed:", e.code, e.message);
    return reply(500, { ok: false, error: "save_failed" });
  }
}

async function unsubscribe(req, res, url) {
  const token = url.searchParams.get("token");
  const to = (s) => redirect(res, `${SITE_URL}/unsubscribed.html?status=${s}`);
  if (!token) return to("missing");
  if (!/^[0-9a-f-]{36}$/i.test(token)) return to("already");
  try {
    const { rowCount } = await q(
      "update accumulatedfatigue.subscribers set status = 'unsubscribed', unsubscribed_at = now() where unsubscribe_token = $1 and status = 'active'",
      [token],
    );
    return to(rowCount ? "success" : "already");
  } catch {
    return to("error");
  }
}

async function confirmToken(token) {
  if (!/^[0-9a-f-]{36}$/i.test(token)) return "already";
  try {
    const { rowCount } = await q(
      "update accumulatedfatigue.subscribers set status = 'active', confirmed_at = now() where confirm_token = $1 and status = 'pending'",
      [token],
    );
    return rowCount ? "success" : "already";
  } catch { return "error"; }
}

// Old double opt-in links: the link lands on confirm.html, and the button there POSTs back here.
async function confirmSubscription(req, res, url) {
  const h = { "Access-Control-Allow-Origin": SITE_URL, "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Vary": "Origin" };
  if (req.method === "POST") {
    const token = parseJson(await readBody(req, 5000))?.token;
    if (!token || typeof token !== "string") return send(res, 400, { status: "missing" }, h);
    const status = await confirmToken(token);
    return send(res, status === "error" ? 500 : 200, { status }, h);
  }
  const token = url.searchParams.get("token");
  return redirect(res, token ? `${SITE_URL}/confirm.html?token=${encodeURIComponent(token)}` : `${SITE_URL}/confirm.html`);
}

async function adminSubscribers(req, res) {
  const h = { "Cache-Control": "no-store", ...cors(req) };
  if (!env("ADMIN_PASSWORD")) return send(res, 503, { error: "not_configured" }, h);
  const password = String(parseJson(await readBody(req, 5000))?.password ?? "");
  if (!safeEqual(password, env("ADMIN_PASSWORD"))) {
    await sleep(1000);
    return send(res, 401, { error: "wrong_password" }, h);
  }
  const subs = await q(
    "select email, status, source, created_at, confirmed_at, unsubscribed_at from accumulatedfatigue.subscribers order by created_at desc",
  );
  const known = new Set((await q("select edition_date from accumulatedfatigue.editions")).rows.map((r) => String(r.edition_date)));
  const events = await q(
    `select recipient, event_type, edition_date, link_url, occurred_at from accumulatedfatigue.email_events
     where edition_date is not null and event_type in ('sent', 'delivered', 'opened', 'clicked') order by id`,
  );

  const sent = new Map(), opened = new Map(), clickedByEd = new Map(), lastOpen = new Map();
  const add = (m, who, ed) => { if (!m.has(who)) m.set(who, new Set()); m.get(who).add(ed); };
  for (const ev of events.rows) {
    if (!ev.recipient) continue;
    const who = String(ev.recipient).trim().toLowerCase();
    const ed = String(ev.edition_date);
    if (!known.has(ed)) continue;
    if (ev.event_type === "opened") {
      add(opened, who, ed);
      const at = ev.occurred_at ? new Date(ev.occurred_at).toISOString() : ed + "T06:30:00Z";
      const prev = lastOpen.get(who);
      if (!prev || Date.parse(at) > Date.parse(prev)) lastOpen.set(who, at);
    } else if (ev.event_type === "clicked") {
      if (ev.link_url && String(ev.link_url).includes("/functions/v1/")) continue;
      if (!clickedByEd.has(who)) clickedByEd.set(who, new Map());
      const m = clickedByEd.get(who);
      m.set(ed, (m.get(ed) ?? 0) + 1);
    } else {
      add(sent, who, ed);
    }
  }
  const subscribers = subs.rows.map((s) => {
    const key = String(s.email).trim().toLowerCase();
    const sentEds = sent.get(key) ?? new Set();
    const openedEds = [...(opened.get(key) ?? [])].filter((ed) => sentEds.has(ed));
    const clickEntries = [...(clickedByEd.get(key) ?? new Map()).entries()].filter(([ed]) => sentEds.has(ed));
    return {
      ...s,
      sent_count: sentEds.size,
      opened_count: openedEds.length,
      clicked_count: clickEntries.length,
      click_count: clickEntries.reduce((sum, [, n]) => sum + n, 0),
      last_opened_at: lastOpen.get(key) ?? null,
    };
  });
  return send(res, 200, { subscribers }, h);
}

function verifySvix(secret, id, ts, rawBody, sigHeader) {
  if (!secret || !id || !ts || !sigHeader) return false;
  const age = Math.abs(Date.now() / 1000 - Number(ts));
  if (!Number.isFinite(age) || age > 60 * 60 * 24) return false;
  const key = Buffer.from(secret.startsWith("whsec_") ? secret.slice(6) : secret, "base64");
  const expected = crypto.createHmac("sha256", key).update(`${id}.${ts}.${rawBody}`).digest("base64");
  return sigHeader.split(" ").map((p) => p.split(",")[1]).filter(Boolean).some((c) => safeEqual(c, expected));
}

async function resendWebhook(req, res) {
  const raw = await readBody(req);
  const ok = verifySvix(env("RESEND_WEBHOOK_SECRET"), req.headers["svix-id"] ?? "", req.headers["svix-timestamp"] ?? "", raw, req.headers["svix-signature"] ?? "");
  if (!ok) return send(res, 401, { error: "Invalid signature" });
  const payload = parseJson(raw);
  if (!payload) return send(res, 400, { error: "Invalid JSON" });
  const type = String(payload.type ?? "");
  const eventType = type.startsWith("email.") ? type.slice(6) : type;
  const d = payload.data ?? {};
  const recipient = Array.isArray(d.to) ? d.to[0] : (d.to ?? null);
  let editionDate = null;
  if (Array.isArray(d.tags)) editionDate = d.tags.find((t) => t?.name === "edition_date")?.value ?? null;
  else if (d.tags && typeof d.tags === "object") editionDate = d.tags.edition_date ?? null;
  if (editionDate && !/^\d{4}-\d{2}-\d{2}$/.test(editionDate)) editionDate = null;
  try {
    await q(
      `insert into accumulatedfatigue.email_events (resend_email_id, event_type, recipient, link_url, edition_date, occurred_at, raw)
       values ($1, $2, $3, $4, $5, coalesce($6::timestamptz, now()), $7)`,
      [d.email_id ?? null, eventType, recipient, d.click?.link ?? null, editionDate, payload.created_at ?? null, payload],
    );
  } catch (e) {
    return send(res, 500, { error: e.message });
  }
  return send(res, 200, { ok: true });
}

async function resendAdmin(req, res) {
  if (!hasSecret(req, "x-admin-secret", "ADMIN_API_SECRET")) return send(res, 401, { error: "Unauthorized" });
  const p = parseJson(await readBody(req));
  const allowed = ["GET", "POST", "PATCH", "DELETE", "PUT"];
  if (!p?.method || !p?.path || !String(p.path).startsWith("/") || !allowed.includes(p.method)) {
    return send(res, 400, { error: "method and path (starting with /) are required" });
  }
  const r = await resend(p.path, p.body, p.method);
  const text = await r.text();
  return send(res, 200, { status: r.status, data: parseJson(text) ?? text });
}

function cleanArchiveHtml(html) {
  let s = html;
  s = s.replace(/<(script|style|iframe|object|embed|form|link|meta)\b[\s\S]*?<\/\1\s*>/gi, "");
  s = s.replace(/<(script|iframe|object|embed|form|link|meta|base)\b[^>]*>/gi, "");
  s = s.replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  s = s.replace(/(href|src)\s*=\s*(["'])\s*(javascript|vbscript|data):[^"']*\2/gi, '$1="#"');
  s = s.replace(/<div[^>]*display:none[^>]*>[\s\S]*?<\/div>/i, "");
  s = s.replace(/<a[^>]*\{\{UNSUBSCRIBE_URL\}\}[^>]*>[\s\S]*?<\/a>\s*(&middot;|·)?\s*/gi, "");
  s = s.replace(/\{\{UNSUBSCRIBE_URL\}\}/g, "#");
  return s;
}

async function archive(req, res, url) {
  const h = { ...cors(req, "GET, OPTIONS") };
  const date = url.searchParams.get("date");
  if (date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return send(res, 400, { error: "bad_date" }, { ...h, "Cache-Control": "no-store" });
    const { rows } = await q("select edition_date, subject, body_html from accumulatedfatigue.editions where edition_date = $1", [date]);
    const ed = rows[0];
    if (!ed || !ed.body_html) return send(res, 404, { error: "not_found" }, { ...h, "Cache-Control": "no-store" });
    const { title, highlight } = titleAndHighlight(ed.body_html);
    const dates = (await q("select edition_date from accumulatedfatigue.editions where body_html is not null order by edition_date"))
      .rows.map((r) => String(r.edition_date));
    const i = dates.indexOf(String(ed.edition_date));
    return send(res, 200, {
      edition_date: ed.edition_date,
      subject: ed.subject,
      title: title || ed.subject,
      highlight,
      tag: extraTag(ed.body_html),
      html: cleanArchiveHtml(ed.body_html),
      prev: i > 0 ? dates[i - 1] : null,
      next: i >= 0 && i < dates.length - 1 ? dates[i + 1] : null,
    }, { ...h, "Cache-Control": "public, max-age=300" });
  }
  const { rows } = await q(
    "select edition_date, subject, body_html from accumulatedfatigue.editions where body_html is not null order by edition_date desc limit 400",
  );
  const issues = rows.map((e) => {
    const { title, highlight } = titleAndHighlight(e.body_html ?? "");
    return { edition_date: e.edition_date, subject: e.subject, title: title || e.subject, highlight, tag: extraTag(e.body_html ?? "") };
  });
  return send(res, 200, { issues }, { ...h, "Cache-Control": "public, max-age=300" });
}

const BOT_UA = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|cardyb|headless|lighthouse|pingdom|uptime|monitor|curl|wget|python|httpclient/i;

async function track(req, res) {
  const origin = req.headers.origin ?? "";
  const done = () => send(res, 204, null, cors(req));
  if (req.method !== "POST" || !ALLOWED_ORIGINS.has(origin) || BOT_UA.test(req.headers["user-agent"] ?? "")) return done();
  const body = parseJson(await readBody(req, 4000).catch(() => ""));
  if (!body) return done();
  const clean = (v, max, re) => { const s = String(v ?? "").trim().toLowerCase().replace(re, "").slice(0, max); return s.length ? s : null; };
  try {
    await q("insert into accumulatedfatigue.visits (path, source, is_entry) values ($1, $2, $3)", [
      clean(body.p, 200, /[^a-z0-9/._-]/g) ?? "/",
      clean(body.s, 40, /[^a-z0-9._-]/g),
      body.e === true,
    ]);
  } catch { /* never bother the visitor */ }
  return done();
}

function isSendableEmail(email) {
  const e = email.trim();
  if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(e)) return false;
  if (e.includes("..")) return false;
  const local = e.split("@")[0];
  if (local.startsWith(".") || local.endsWith(".")) return false;
  if ((local.match(/\./g) || []).length >= 3) return false;
  return true;
}

function extractOutletCredits(html) {
  const credits = [];
  const blockRe = /Source:\s*([\s\S]*?)<\/p>/g;
  let b;
  while ((b = blockRe.exec(html)) !== null) {
    const anchorRe = /<a\s+href="([^"]+)"[^>]*>([^<]+)<\/a>/g;
    let a;
    while ((a = anchorRe.exec(b[1])) !== null) {
      const linkUrl = a[1].trim();
      const outletName = decode(a[2]).trim();
      if (linkUrl && outletName) credits.push({ outletName, linkUrl });
    }
  }
  return credits;
}

async function sendNewsletter(req, res) {
  if (!hasSecret(req, "x-send-secret", "SEND_SECRET")) return send(res, 401, { error: "Unauthorized" });
  const body = parseJson(await readBody(req));
  if (body === undefined) return send(res, 400, { error: "invalid_json", hint: "the request body is not valid JSON (check quotes inside text are escaped)" });
  let subject = body?.subject;
  let html = body?.html;
  let content = null;
  // New way: the writer sends structured content and the backend builds the email.
  // Old way (subject + html) still works as a fallback.
  if (body?.content) {
    const r = renderEmail(body.content);
    if (r.errors.length) return send(res, 422, { error: "content_invalid", errors: r.errors, warnings: r.warnings });
    subject = r.subject;
    html = r.html;
    content = { checks: body.content.checks, credited: r.credited };
    if (body.dry_run) return send(res, 200, { dry_run: true, ok: true, subject, html_length: html.length, warnings: r.warnings, credited: r.credited, ...(body.include_html ? { html } : {}) });
  }
  if (!subject || !html || !String(html).includes("{{UNSUBSCRIBE_URL}}")) {
    return send(res, 400, { error: "subject and html (with a {{UNSUBSCRIBE_URL}} placeholder) are required" });
  }
  if (!env("RESEND_API_KEY")) return send(res, 500, { error: "Resend API key not configured" });
  if (!PUBLIC_BASE_URL) return send(res, 500, { error: "PUBLIC_BASE_URL not configured" });

  const editionDate = new Date().toISOString().slice(0, 10);
  const already = await q("select recipient_count from accumulatedfatigue.editions where edition_date = $1 and sent_at is not null", [editionDate]);
  if (already.rows.length && !body.force) {
    return send(res, 409, { error: "already_sent_today", edition_date: editionDate, sent: already.rows[0].recipient_count });
  }

  const subs = (await q("select email, unsubscribe_token from accumulatedfatigue.subscribers where status = 'active'")).rows;
  if (!subs.length) return send(res, 200, { sent: 0, message: "No active subscribers" });
  const valid = subs.filter((s) => isSendableEmail(s.email));
  const skippedInvalid = subs.filter((s) => !isSendableEmail(s.email)).map((s) => s.email);

  const emails = valid.map((s) => ({
    from: FROM_EMAIL,
    to: [s.email.trim()],
    subject,
    html: html.replaceAll("{{UNSUBSCRIBE_URL}}", unsubUrl(s.unsubscribe_token)),
    headers: { "List-Unsubscribe": `<${unsubUrl(s.unsubscribe_token)}>` },
    tags: [{ name: "edition_date", value: editionDate }],
  }));

  let sentCount = 0;
  const failures = [];
  for (let i = 0; i < emails.length; i += 100) {
    const chunk = emails.slice(i, i + 100);
    const r = await resend("/emails/batch", chunk);
    if (r.ok) { sentCount += chunk.length; continue; }
    console.error("Batch rejected, falling back to single sends:", (await r.text()).slice(0, 300));
    for (const email of chunk) {
      await sleep(600);
      let single = await resend("/emails", email);
      if (single.status === 429) { await sleep(2000); single = await resend("/emails", email); }
      if (single.ok) sentCount += 1;
      else failures.push({ email: email.to[0], error: (await single.text()).slice(0, 300) });
    }
  }

  try {
    await q(
      `insert into accumulatedfatigue.editions (edition_date, subject, title, recipient_count, sent_at, body_html)
       values ($1, $2, $2, $3, now(), $4)
       on conflict (edition_date) do update set subject = excluded.subject, title = excluded.title,
         recipient_count = excluded.recipient_count, sent_at = excluded.sent_at, body_html = excluded.body_html`,
      [editionDate, subject, sentCount, html],
    );
    const credits = extractOutletCredits(html);
    for (const c of credits) {
      await q("insert into accumulatedfatigue.link_credits (edition_date, outlet_name, link_url) values ($1, $2, $3)", [editionDate, c.outletName, c.linkUrl]);
    }
  } catch (e) {
    console.error("logging edition failed:", e.message);
  }
  if (content) autoOutletChecks(editionDate, content).catch((e) => console.error("outlet checks failed:", e.message));

  // Bluesky post runs in the background so it never affects the send.
  postToBluesky(pool, editionDate).then((r) => console.log("bluesky:", JSON.stringify(r.body))).catch((e) => console.error("bluesky:", e.message));
  postToX(pool, editionDate).then((r) => console.log("x:", JSON.stringify(r.body))).catch((e) => console.error("x:", e.message));

  return send(res, 200, { sent: sentCount, total: subs.length, edition_date: editionDate, skipped_invalid: skippedInvalid, failures });
}

// Fills the "which outlets were checked" log without the writer listing all 27 outlets.
// Credited comes from the Source lines, the rest from today's digest run, with
// optional corrections from the writer for outlets whose feed failed:
// content.checks = { "Marca": "unreachable", "Sporza": "nothing_new" }.
async function autoOutletChecks(editionDate, content) {
  const credited = new Set(content.credited || []);
  const over = content.checks && typeof content.checks === "object" ? content.checks : {};
  let digest = {};
  try {
    const r = await q("select payload from accumulatedfatigue.digest_runs where run_day = $1", [editionDate]);
    digest = r.rows[0]?.payload?.outlets ?? {};
  } catch { /* no digest saved: every outlet falls back to "no check reported" */ }
  for (const name of OUTLET_NAMES) {
    let status;
    let note;
    const o = over[name];
    const oStatus = typeof o === "string" ? o : o?.status;
    if (credited.has(name)) { status = "credited"; note = "credited in today's email"; }
    else if (oStatus === "nothing_new") { status = "nothing_new"; note = (typeof o === "object" && o.note) || "feed failed, search found nothing new"; }
    else if (oStatus === "unreachable") { status = "unreachable"; note = (typeof o === "object" && o.note) || "feed, search and page all failed"; }
    else if (digest[name]?.ok) { status = "nothing_new"; note = digest[name].items ? "feed had items, none used" : "nothing in the last 24 hours (feed)"; }
    else { status = "unreachable"; note = digest[name] ? `feed failed (${digest[name].error}), no other check reported` : "no check reported"; }
    await q("insert into accumulatedfatigue.outlet_checks (edition_date, outlet_name, status, note) values ($1, $2, $3, $4)", [editionDate, name, status, note.slice(0, 300)]);
  }
}

async function digestRoute(req, res, url) {
  if (!hasSecret(req, "x-send-secret", "SEND_SECRET")) return send(res, 401, { error: "unauthorized" });
  const hours = Math.min(72, Math.max(1, Number(url.searchParams.get("hours")) || 24));
  const max = Math.min(30, Math.max(1, Number(url.searchParams.get("max")) || 8));
  const run = await runDigest(pool, { hours, max });
  const day = new Date().toISOString().slice(0, 10);
  try {
    await q(
      `insert into accumulatedfatigue.digest_runs (run_day, payload) values ($1, $2)
       on conflict (run_day) do update set payload = excluded.payload, created_at = now()`,
      [day, JSON.stringify(digestSummary(run))],
    );
  } catch (e) {
    console.error("saving digest failed:", e.message);
  }
  const { rows: credits } = await q(
    "select outlet_name, count(*)::int as credits from accumulatedfatigue.link_credits where edition_date >= current_date - 14 group by 1 order by 2 asc",
  );
  if (url.searchParams.get("debug") === "1") {
    return send(res, 200, {
      generated_at: run.generated_at,
      outlets: run.results.map((r) => ({ name: r.name, status: r.status, feed: r.feed, parsed: r.parsed, items_in_window: r.items.length, newest: r.newest ? new Date(r.newest).toISOString() : null, error: r.error, attempts: r.attempts })),
    });
  }
  if (url.searchParams.get("format") === "json") return send(res, 200, { ...run, credits });
  return send(res, 200, formatDigest(run, credits), { "Content-Type": "text/plain; charset=utf-8" });
}

// View or correct the feed list without redeploying.
// POST {"outlet": "Sporza", "urls": ["https://..."], "use_filter": false} or {"outlet": "Sporza", "reset": true}
async function digestFeedsRoute(req, res) {
  if (!hasSecret(req, "x-send-secret", "SEND_SECRET")) return send(res, 401, { error: "unauthorized" });
  if (req.method === "GET") {
    const { rows } = await q("select outlet_name, urls, use_filter from accumulatedfatigue.digest_feeds");
    const over = new Map(rows.map((r) => [r.outlet_name, r]));
    return send(res, 200, DEFAULT_FEEDS.map(([name, urls, filter]) => {
      const o = over.get(name);
      return { outlet: name, source: o ? "override" : "default", urls: o ? o.urls : urls, use_filter: o ? o.use_filter : !!filter };
    }));
  }
  const b = parseJson(await readBody(req));
  if (!b || !OUTLET_NAMES.includes(b.outlet)) return send(res, 400, { error: "outlet must be one of the allowed outlet names" });
  if (b.reset) {
    await q("delete from accumulatedfatigue.digest_feeds where outlet_name = $1", [b.outlet]);
    return send(res, 200, { ok: true, reset: b.outlet });
  }
  const urls = Array.isArray(b.urls) ? b.urls.map(String) : [];
  if (!urls.length || urls.length > 8 || !urls.every(isSafeUrl)) return send(res, 400, { error: "urls must be 1 to 8 public http(s) addresses" });
  await q(
    `insert into accumulatedfatigue.digest_feeds (outlet_name, urls, use_filter) values ($1, $2, $3)
     on conflict (outlet_name) do update set urls = excluded.urls, use_filter = excluded.use_filter, updated_at = now()`,
    [b.outlet, urls, !!b.use_filter],
  );
  return send(res, 200, { ok: true, outlet: b.outlet, urls });
}

// Fetches one address and reports what is there (feed items, feed links), for fixing the feed list.
async function digestProbeRoute(req, res, url) {
  if (!hasSecret(req, "x-send-secret", "SEND_SECRET")) return send(res, 401, { error: "unauthorized" });
  return send(res, 200, await probeUrl(url.searchParams.get("url") ?? ""));
}

// Preview: builds the email from content without sending anything.
async function renderEmailRoute(req, res) {
  if (!hasSecret(req, "x-send-secret", "SEND_SECRET")) return send(res, 401, { error: "unauthorized" });
  const b = parseJson(await readBody(req));
  if (b === undefined) return send(res, 400, { error: "invalid_json" });
  const r = renderEmail(b?.content ?? b, { date: b?.date ?? null });
  return send(res, r.errors.length ? 422 : 200, { ok: !r.errors.length, errors: r.errors, warnings: r.warnings, subject: r.subject, ...(b?.include_html ? { html: r.html } : {}) });
}

async function postBlueskyRoute(req, res) {
  if (!hasSecret(req, "x-send-secret", "SEND_SECRET")) return send(res, 401, { error: "unauthorized" });
  const body = parseJson(await readBody(req)) ?? {};
  const date = body.date ?? new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return send(res, 400, { error: "bad_date" });
  const r = await postToBluesky(pool, date, { dryRun: !!body.dry_run, force: !!body.force });
  return send(res, r.status, r.body);
}

async function postXRoute(req, res) {
  if (!hasSecret(req, "x-send-secret", "SEND_SECRET")) return send(res, 401, { error: "unauthorized" });
  const body = parseJson(await readBody(req)) ?? {};
  const date = body.date ?? new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return send(res, 400, { error: "bad_date" });
  const r = await postToX(pool, date, { dryRun: !!body.dry_run, force: !!body.force });
  return send(res, r.status, r.body);
}

async function stats(req, res) {
  const { rows } = await q("select accumulatedfatigue.get_newsletter_stats() as s");
  return send(res, 200, rows[0].s, { "Cache-Control": "no-store", ...cors(req) });
}

// ---------- writer routes (x-send-secret) ----------

async function creditBalance(req, res) {
  if (!hasSecret(req, "x-send-secret", "SEND_SECRET")) return send(res, 401, { error: "unauthorized" });
  const { rows } = await q(
    "select outlet_name, count(*)::int as credits from accumulatedfatigue.link_credits where edition_date >= current_date - 14 group by 1 order by 2 asc",
  );
  return send(res, 200, rows);
}

async function outletChecks(req, res) {
  if (!hasSecret(req, "x-send-secret", "SEND_SECRET")) return send(res, 401, { error: "unauthorized" });
  const body = parseJson(await readBody(req));
  const list = Array.isArray(body) ? body : body?.checks;
  if (!Array.isArray(list) || !list.length) return send(res, 400, { error: "send a JSON array of {outlet_name, status, note}" });
  const date = (!Array.isArray(body) && body?.edition_date) || new Date().toISOString().slice(0, 10);
  const client = await pool.connect();
  try {
    await client.query("begin");
    for (const c of list) {
      await client.query(
        "insert into accumulatedfatigue.outlet_checks (edition_date, outlet_name, status, note) values ($1, $2, $3, $4)",
        [date, String(c.outlet_name ?? ""), String(c.status ?? ""), c.note == null ? null : String(c.note).slice(0, 300)],
      );
    }
    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => {});
    return send(res, 400, { error: e.message });
  } finally {
    client.release();
  }
  return send(res, 200, { ok: true, inserted: list.length, edition_date: date });
}

async function xScoop(req, res) {
  if (!hasSecret(req, "x-send-secret", "SEND_SECRET")) return send(res, 401, { error: "unauthorized" });
  const b = parseJson(await readBody(req));
  if (!b?.post_text) return send(res, 400, { error: "post_text is required" });
  try {
    const { rows } = await q(
      `insert into accumulatedfatigue.x_scoops (edition_date, kind, post_text, outlet, original_headline, article_url, published_at, why)
       values (coalesce($1::date, current_date), coalesce($2, 'scoop'), $3, $4, $5, $6, $7, $8) returning id`,
      [b.edition_date ?? null, b.kind ?? null, b.post_text, b.outlet ?? null, b.original_headline ?? null, b.article_url ?? null, b.published_at || null, b.why ?? null],
    );
    return send(res, 200, { ok: true, id: rows[0].id });
  } catch (e) {
    return send(res, 400, { error: e.message });
  }
}

async function sendStatus(req, res) {
  if (!hasSecret(req, "x-send-secret", "SEND_SECRET")) return send(res, 401, { error: "unauthorized" });
  const { rows } = await q(
    "select edition_date, subject, recipient_count, sent_at, bluesky_uri, bluesky_error, x_post_id, x_posted_at, x_error from accumulatedfatigue.editions order by edition_date desc limit 3",
  );
  return send(res, 200, rows);
}

// Alert if today's issue is missing. Called by an outside scheduler.
async function watchdog(req, res, url) {
  if (!hasSecret(req, "x-send-secret", "SEND_SECRET")) return send(res, 401, { error: "unauthorized" });
  const today = (await q("select (now() at time zone 'Europe/Paris')::date::text d")).rows[0].d;
  const test = url.searchParams.get("test") === "1";
  const exists = (await q("select 1 from accumulatedfatigue.editions where edition_date = $1", [today])).rows.length > 0;
  if (exists && !test) return send(res, 200, { status: "ok" });
  const to = env("ALERT_EMAIL");
  if (!to) return send(res, 200, { status: "missing_but_no_alert_email" });
  const html = '<div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#1b2024;">'
    + "<h1 style=\"font-size:20px;margin:0 0 12px;\">Today's issue didn't go out</h1>"
    + `<p>There is no Accumulated Fatigue edition for <b>${today}</b> yet.</p>`
    + "<p>Open Claude, go to your scheduled tasks, open <i>Accumulated Fatigue Daily Send</i> and run it now.</p>"
    + "</div>";
  const r = await resend("/emails", { from: FROM_EMAIL, to: [to], subject: test ? "TEST: Accumulated Fatigue watchdog" : "Today's Accumulated Fatigue didn't go out", html });
  return send(res, 200, { status: r.ok ? "alert_sent" : "alert_failed" });
}

// ---------- one-time data import ----------

const IMPORT_TABLES = {
  subscribers: ["id", "email", "status", "unsubscribe_token", "created_at", "unsubscribed_at", "confirm_token", "confirmed_at", "source"],
  editions: ["id", "edition_date", "subject", "title", "recipient_count", "sent_at", "created_at", "body_html", "bluesky_uri", "bluesky_posted_at", "bluesky_error"],
  email_events: ["id", "resend_email_id", "event_type", "recipient", "link_url", "edition_date", "occurred_at", "raw"],
  link_credits: ["id", "edition_date", "outlet_name", "link_url", "created_at"],
  outlet_checks: ["id", "edition_date", "outlet_name", "status", "note", "created_at"],
  visits: ["id", "created_at", "path", "source", "is_entry"],
  x_scoops: ["id", "edition_date", "post_text", "outlet", "original_headline", "article_url", "published_at", "why", "created_at", "kind"],
};

async function importData(req, res) {
  if (!env("IMPORT_TOKEN") || !hasSecret(req, "x-import-token", "IMPORT_TOKEN")) return send(res, 401, { error: "unauthorized" });
  const body = parseJson(await readBody(req, 20 * 1024 * 1024));
  if (!body || typeof body !== "object") return send(res, 400, { error: "bad_json" });
  const result = {};
  const client = await pool.connect();
  try {
    await client.query("begin");
    for (const [table, cols] of Object.entries(IMPORT_TABLES)) {
      const rows = body[table];
      if (!Array.isArray(rows)) continue;
      let n = 0;
      for (const r of rows) {
        const vals = cols.map((c) => (c === "raw" && r[c] != null ? JSON.stringify(r[c]) : r[c] ?? null));
        const ph = cols.map((_, i) => `$${i + 1}`).join(", ");
        const override = table === "subscribers" ? "" : " overriding system value";
        const out = await client.query(
          `insert into accumulatedfatigue.${table} (${cols.join(", ")})${override} values (${ph}) on conflict do nothing`,
          vals,
        );
        n += out.rowCount;
      }
      if (table !== "subscribers") {
        await client.query(
          `select setval(pg_get_serial_sequence('accumulatedfatigue.${table}', 'id'), greatest((select coalesce(max(id), 0) from accumulatedfatigue.${table}), 1))`,
        );
      }
      result[table] = { received: rows.length, inserted: n };
    }
    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => {});
    return send(res, 500, { error: e.message, partial: result });
  } finally {
    client.release();
  }
  const counts = {};
  for (const t of Object.keys(IMPORT_TABLES)) counts[t] = (await q(`select count(*)::int n from accumulatedfatigue.${t}`)).rows[0].n;
  return send(res, 200, { ok: true, result, counts });
}

// ---------- router ----------

const routes = {
  "/functions/v1/subscribe": { POST: subscribe },
  "/functions/v1/unsubscribe": { GET: unsubscribe, POST: unsubscribe },
  "/functions/v1/confirm-subscription": { GET: confirmSubscription, POST: confirmSubscription },
  "/functions/v1/admin-subscribers": { POST: adminSubscribers },
  "/functions/v1/resend-webhook": { POST: resendWebhook },
  "/functions/v1/resend-admin": { POST: resendAdmin },
  "/functions/v1/archive": { GET: archive },
  "/functions/v1/post-bluesky": { POST: postBlueskyRoute },
  "/functions/v1/post-x": { POST: postXRoute },
  "/functions/v1/track": { POST: track },
  "/functions/v1/send-newsletter": { POST: sendNewsletter },
  "/rest/v1/rpc/get_newsletter_stats": { POST: stats, GET: stats },
  "/api/credit-balance": { GET: creditBalance },
  "/api/digest": { GET: digestRoute },
  "/api/digest-probe": { GET: digestProbeRoute },
  "/api/digest-feeds": { GET: digestFeedsRoute, POST: digestFeedsRoute },
  "/api/render-email": { POST: renderEmailRoute },
  "/api/outlet-checks": { POST: outletChecks },
  "/api/x-scoops": { POST: xScoop },
  "/api/send-status": { GET: sendStatus },
  "/api/watchdog": { GET: watchdog, POST: watchdog },
  "/admin/import": { POST: importData },
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname.replace(/\/+$/, "") || "/";
  try {
    if (p === "/" || p === "/healthz") {
      await q("select 1");
      return send(res, 200, { ok: true });
    }
    const route = routes[p];
    if (!route) return send(res, 404, { error: "not_found" });
    if (req.method === "OPTIONS") return send(res, 204, null, cors(req, "GET, POST, OPTIONS"));
    const handler = route[req.method];
    if (!handler) return send(res, 405, { error: "method_not_allowed" }, cors(req));
    await handler(req, res, url);
  } catch (e) {
    console.error(`${req.method} ${p} failed:`, e.message);
    if (!res.headersSent) send(res, 500, { error: "server_error" }, cors(req));
  }
});

async function migrate() {
  const sql = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "schema.sql"), "utf8");
  await pool.query(sql);
  await ensureDigestTables(pool);
  console.log("schema ready");
}

export { server, pool, migrate };

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  migrate()
    .catch((e) => console.error("schema setup failed:", e.message))
    .finally(() => server.listen(PORT, () => console.log(`listening on ${PORT}`)));
}
