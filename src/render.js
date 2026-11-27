// Builds the daily email from structured content, using the fixed template.
//
// The daily writer used to hand-write the whole HTML every morning. Now it only
// sends the content (title, highlight, stories, results, today's race) and this
// file produces the same markup every time, so the layout can't drift.
//
// Content shape (all text is plain text, the renderer escapes it):
// {
//   subject:   "Jersey Swap: Visma steps down as sponsor",
//   title:     "Jersey Swap",
//   highlight: "One short hook sentence, 30 words and 200 characters at most.",
//   stories: [
//     { headline: "...", text: "One tight sentence.",
//       quotes:  [["quote text", "Name, role/team"]],          // 0 to 3
//       sources: [["Cyclingnews", "https://..."], ...] }       // at least 1
//   ],
//   yesterday: [ { race: "Race name", top: [["Rider", "TEAM", "6:12:45"], ["Rider", "TEAM", "+0:05"], ["Rider", "TEAM", "+0:09"]] } ],
//   today:     [ { race: "Race name", text: "Prose with **bold** rider names." } ],
//   today_note: "Nothing big today. Next race is ...",         // used only when today is empty
//   checks:    { "Marca": "unreachable", "Sporza": "nothing_new" },   // optional, see server.js
// }

export const OUTLET_NAMES = [
  "Cyclingnews", "Cycling Weekly", "Rouleur", "The Inner Ring", "CyclingUpToDate", "road.cc", "IDLProcycling",
  "The Athletic", "Velo", "Escape Collective", "Domestique", "L'Équipe", "Vélo Magazine", "Marca", "Diario AS",
  "Sporza", "Het Nieuwsblad", "Het Laatste Nieuws", "WielerFlits", "NOS", "Feltet.dk", "La Gazzetta dello Sport",
  "Tuttobiciweb", "RTV SLO", "El Tiempo", "Radsport-News", "Tour-Magazin",
];

// Text comes in as plain text, but a writer may slip in HTML entities like &amp; or &euro;.
// Turn those back into characters first, so they are never escaped twice.
const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", euro: "\u20ac", sup2: "\u00b2", rarr: "\u2192",
  hellip: "\u2026", ndash: "\u2013", rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', eacute: "\u00e9", egrave: "\u00e8" };
const unent = (s) => String(s ?? "").replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (m, e) => {
  if (e[0] === "#") {
    const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
  }
  return NAMED[e.toLowerCase()] ?? m;
});
const esc = (s) => unent(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escAttr = (s) => esc(s).replace(/"/g, "&quot;");
const words = (s) => String(s).trim().split(/\s+/).filter(Boolean).length;

// "**Name**" becomes <b>Name</b>; everything else is escaped.
function prose(s) {
  return String(s ?? "").split("**").map((part, i) => (i % 2 ? `<b>${esc(part)}</b>` : esc(part))).join("");
}

function dateLabel(dateIso) {
  const d = dateIso ? new Date(`${dateIso}T12:00:00Z`) : new Date();
  return new Intl.DateTimeFormat("en-US", {
    weekday: "long", month: "long", day: "numeric", timeZone: dateIso ? "UTC" : "Europe/Paris",
  }).format(d);
}

const PREHEADER_PAD = "&nbsp;&zwnj;".repeat(18);
const MONO = "font-family:'IBM Plex Mono',monospace;";
const LABEL = `<div style="${MONO}font-size:10px;letter-spacing:0.08em;color:#e4572e;text-transform:uppercase;margin-bottom:6px;">`;
const BLOCK = '<div style="padding:16px 0;border-bottom:1px solid #dcd8cf;">';

function storyBlock(s) {
  const out = [BLOCK];
  out.push(`    <h3 style="font-family:Arial,sans-serif;font-weight:700;font-size:18px;line-height:1.2;margin:0 0 6px;color:#1b2024;">${esc(s.headline)}</h3>`);
  out.push(`    <p style="margin:0;color:#5b6470;font-size:15px;line-height:1.5;">${esc(s.text)}</p>`);
  for (const [text, by] of s.quotes) {
    out.push('    <div style="margin:10px 0 0;padding-left:12px;border-left:2px solid #e4572e;">');
    out.push(`      <p style="margin:0;color:#3d4550;font-size:14px;line-height:1.5;font-style:italic;">"${esc(text)}"</p>`);
    out.push(`      <p style="margin:4px 0 0;${MONO}font-size:11px;letter-spacing:0.04em;color:#8891a0;">- ${esc(by)}</p>`);
    out.push("    </div>");
  }
  const links = s.sources.map(([name, url]) => `<a href="${escAttr(url)}" style="color:#8891a0;text-decoration:underline;">${esc(name)}</a>`).join(", ");
  out.push(`    <p style="margin:10px 0 0;${MONO}font-size:11px;letter-spacing:0.04em;color:#8891a0;">Source: ${links}</p>`);
  out.push("  </div>");
  return out.join("\n");
}

function yesterdayBlock(races) {
  const out = [BLOCK];
  out.push(`    ${LABEL}${races.length > 1 ? "Yesterday's results" : "Yesterday's result"}</div>`);
  races.forEach((r, i) => {
    const last = i === races.length - 1;
    out.push(last ? "    <div>" : '    <div style="margin-bottom:8px;">');
    out.push(`      <div style="font-family:Arial,sans-serif;font-weight:700;font-size:15px;line-height:1.3;margin:0 0 4px;color:#1b2024;">${esc(r.race)}</div>`);
    const lines = r.top.map(([rider, team, time], k) => `${k + 1}. ${esc(rider)} (${esc(team)}) ${esc(time)}`).join("<br>");
    out.push(`      <p style="margin:0;color:#5b6470;font-size:14px;line-height:1.7;">${lines}</p>`);
    out.push("    </div>");
  });
  out.push('    <p style="margin:8px 0 0;font-size:13px;"><a href="https://www.procyclingstats.com" style="color:#1b2024;text-decoration:underline;">Full results at ProCyclingStats &rarr;</a></p>');
  out.push("  </div>");
  return out.join("\n");
}

function todayBlock(races, note) {
  const out = [BLOCK];
  out.push(`    ${LABEL}${races.length > 1 ? "Today's races" : "Today's race"}</div>`);
  if (races.length) {
    races.forEach((r, i) => {
      const last = i === races.length - 1;
      out.push(last ? "    <div>" : '    <div style="margin-bottom:8px;">');
      out.push(`      <div style="font-family:Arial,sans-serif;font-weight:700;font-size:15px;line-height:1.3;margin:0 0 2px;color:#1b2024;">${esc(r.race)}</div>`);
      out.push(`      <p style="margin:0;color:#5b6470;font-size:14px;line-height:1.5;">${prose(r.text)}</p>`);
      out.push("    </div>");
    });
  } else {
    out.push(`    <p style="margin:0;color:#5b6470;font-size:14px;line-height:1.5;">${esc(note)}</p>`);
  }
  out.push("  </div>");
  return out.join("\n");
}

const isPair = (a, n) => Array.isArray(a) && a.length >= n && a.slice(0, n).every((x) => typeof x === "string" && x.trim());

// Returns { html, subject, errors, warnings, credited }. html is null when there are errors.
export function renderEmail(content, { date = null } = {}) {
  const errors = [];
  const warnings = [];
  const c = content && typeof content === "object" ? content : {};

  // Em dashes are banned everywhere. Fix them instead of failing the send.
  let dashFixed = false;
  const clean = (v) => {
    if (typeof v === "string") {
      if (v.includes("—")) dashFixed = true;
      return v.replace(/\s*—\s*/g, " - ");
    }
    if (Array.isArray(v)) return v.map(clean);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)]));
    return v;
  };
  const x = clean(c);
  if (dashFixed) warnings.push("em dashes were replaced with hyphens");

  const subject = String(x.subject ?? "").trim();
  const title = String(x.title ?? "").trim();
  const highlight = String(x.highlight ?? "").trim();

  if (!subject) errors.push("subject is required");
  else {
    if (/^accumulated fatigue/i.test(subject)) errors.push("subject must not start with the newsletter's name");
    if (subject.length > 70) warnings.push(`subject is ${subject.length} characters, phones cut it off around 55`);
  }
  if (!title) errors.push("title is required");
  else if (words(title) > 6) warnings.push("title is longer than a few words");
  if (!highlight) errors.push("highlight is required");
  else {
    if (words(highlight) > 30) errors.push(`highlight is ${words(highlight)} words, the limit is 30`);
    if (highlight.length > 200) errors.push(`highlight is ${highlight.length} characters, the limit is 200`);
  }

  const stories = Array.isArray(x.stories) ? x.stories : [];
  const credited = new Set();
  stories.forEach((s, i) => {
    const n = `stories[${i}]`;
    if (!s || typeof s !== "object") return errors.push(`${n} must be an object`);
    if (!String(s.headline ?? "").trim()) errors.push(`${n}.headline is required`);
    if (!String(s.text ?? "").trim()) errors.push(`${n}.text is required`);
    s.quotes = Array.isArray(s.quotes) ? s.quotes : [];
    if (s.quotes.length > 3) errors.push(`${n} has ${s.quotes.length} quotes, the limit is 3`);
    s.quotes.forEach((q, k) => { if (!isPair(q, 2)) errors.push(`${n}.quotes[${k}] must be ["quote text", "Name, role"]`); });
    s.sources = Array.isArray(s.sources) ? s.sources : [];
    if (!s.sources.length) errors.push(`${n}.sources needs at least one [outlet, url]`);
    s.sources.forEach((src, k) => {
      if (!isPair(src, 2)) return errors.push(`${n}.sources[${k}] must be ["Outlet", "https://..."]`);
      if (!OUTLET_NAMES.includes(src[0])) errors.push(`${n}.sources[${k}]: "${src[0]}" is not an allowed outlet name`);
      else credited.add(src[0]);
      if (!/^https?:\/\/[^\s"<>]+$/i.test(src[1])) errors.push(`${n}.sources[${k}]: "${src[1]}" is not a valid http(s) link`);
    });
  });

  const yesterday = Array.isArray(x.yesterday) ? x.yesterday : [];
  yesterday.forEach((r, i) => {
    const n = `yesterday[${i}]`;
    if (!r || !String(r.race ?? "").trim()) errors.push(`${n}.race is required`);
    if (!Array.isArray(r?.top) || r.top.length !== 3) errors.push(`${n}.top needs exactly 3 entries`);
    else r.top.forEach((t, k) => { if (!isPair(t, 3)) errors.push(`${n}.top[${k}] must be ["Rider", "TEAM", "time"]`); });
  });

  const today = Array.isArray(x.today) ? x.today : [];
  today.forEach((r, i) => {
    if (!r || !String(r.race ?? "").trim() || !String(r.text ?? "").trim()) errors.push(`today[${i}] needs race and text`);
    else if ((r.text.match(/\*\*/g) || []).length % 2) errors.push(`today[${i}].text has an unmatched ** marker`);
  });
  const note = String(x.today_note ?? "").trim();
  if (!today.length && !note) errors.push("give either today (races) or today_note (nothing racing today)");

  if (!stories.length) warnings.push("no stories in this issue");
  if (errors.length) return { html: null, subject, errors, warnings, credited: [...credited] };

  const parts = [];
  parts.push('<div style="max-width:600px;margin:0 auto;background:#f1efea;color:#1b2024;font-family:\'IBM Plex Sans\',Arial,sans-serif;padding:28px 20px 48px;">');
  parts.push(`  <div style="display:none;max-height:0;overflow:hidden;font-size:1px;line-height:1px;color:#f1efea;opacity:0;mso-hide:all;">${esc(highlight)}${PREHEADER_PAD}</div>`);
  parts.push(`  <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-bottom:10px;"><tr>
    <td style="width:30px;padding-right:10px;vertical-align:middle;">
      <div style="width:30px;height:30px;border-radius:50%;border:4px solid #e4572e;position:relative;font-size:0;line-height:0;">
        <div style="position:absolute;top:0;left:0;right:0;margin:0 auto;width:4px;height:7px;background:#e4572e;border-radius:0 0 2px 2px;"></div>
      </div>
    </td>
    <td style="vertical-align:middle;">
      <div style="font-family:Arial,sans-serif;font-weight:800;text-transform:uppercase;letter-spacing:0.01em;font-size:20px;color:#1b2024;">Accumulated <span style="color:#e4572e;">Fatigue</span></div>
    </td>
  </tr></table>`);
  parts.push(`  <div style="${MONO}font-size:11px;letter-spacing:0.1em;text-transform:uppercase;color:#8891a0;margin-bottom:6px;">${esc(dateLabel(date))}</div>`);
  parts.push(`  <h1 style="font-family:Arial,sans-serif;font-weight:800;text-transform:uppercase;letter-spacing:0.01em;font-size:26px;line-height:1.05;margin:4px 0 10px;color:#1b2024;">${esc(title)}</h1>`);
  parts.push(`  <p style="margin:0 0 14px;color:#5b6470;font-size:16px;line-height:1.5;">${esc(highlight)}</p>`);
  parts.push('  <div style="height:2px;background:#e4572e;margin:0 0 0;"></div>');
  parts.push("");
  for (const s of stories) { parts.push(storyBlock(s)); parts.push(""); }
  if (yesterday.length) { parts.push(yesterdayBlock(yesterday)); parts.push(""); }
  parts.push(todayBlock(today, note));
  parts.push("");
  parts.push(`  <div style="margin-top:10px;font-size:12px;color:#8891a0;line-height:1.5;">
    Got feedback, a tip, or a source I'm missing? Drop it at <a href="mailto:news@accumulatedfatigue.com" style="color:#8891a0;text-decoration:underline;">news@accumulatedfatigue.com</a>.
  </div>
  <div style="margin-top:10px;font-size:12px;color:#8891a0;line-height:1.5;">
    Accumulated Fatigue is an independent newsletter, not affiliated with the UCI, any professional team or rider, or the media outlets it credits.
  </div>
  <div style="margin-top:14px;font-size:12px;color:#8891a0;">
    <a href="{{UNSUBSCRIBE_URL}}" style="color:#8891a0;text-decoration:underline;">Unsubscribe</a> &middot; <a href="https://accumulatedfatigue.com/privacy.html" style="color:#8891a0;text-decoration:underline;">Privacy</a>
  </div>
</div>`);

  return { html: parts.join("\n"), subject, errors: [], warnings, credited: [...credited] };
}
