/* Health-PDF Monitor web page. Plain JavaScript, no libraries; hosted on its own address (a Cloudflare Worker).
   Signs in with an API key once (POST session/); the server answers with an HttpOnly cookie, which
   this script never sees, and a CSRF token, kept in memory only and sent on every change.
   Routes: #/                                   the sites
           #/sites/add · #/sites/edit?key=…       add or change a site
           #/site/<key>                         one site: crawl, and every PDF found on it
           #/site/<key>/doc?id=N&v=N&tab=…        one PDF: viewer and extracted data */
"use strict";

const API = "/api/v1/scraper/kantar/";      // forwarded to the backend by worker.js
const view = document.getElementById("view");
let CSRF = "";             // from the sign-in answer; never written to storage
let timer = null;          // polling (crawl or OCR progress)
let SITES = [];
let SITE = "";             // the site of the page shown, taken from the address
let RENDER = 0;            // counts page changes: a slow answer for a page already left is ignored
const left = (n) => n !== RENDER;

// ---------------------------------------------------------------- helpers
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const safeUrl = (u) => (/^https?:\/\//i.test(u || "") ? u : "#");
const num = (n) => (n == null ? "—" : Number(n).toLocaleString("en-IN"));
const link = (u, text) => `<a href="${esc(safeUrl(u))}" target="_blank" rel="noopener noreferrer">${esc(text ?? u)}</a>`;
const enc = encodeURIComponent;
const siteHref = (key = SITE) => `#/site/${enc(key)}`;
const docHref = (id, extra = "") => `${siteHref()}/doc?id=${enc(id)}${extra}`;
const versionPath = (id, n) => `documents/${enc(id)}/versions/${enc(n)}/`;
const fileUrl = (id, n, searchable = false) => `${API}${versionPath(id, n)}file/?copy=${searchable ? "searchable" : "original"}`;

function when(iso, withTime = true) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (isNaN(d)) return esc(iso);
  const o = { day: "2-digit", month: "short", year: "numeric" };
  if (withTime) Object.assign(o, { hour: "2-digit", minute: "2-digit" });
  return d.toLocaleString("en-GB", o);
}

function size(bytes) {
  if (bytes == null) return "—";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const KIND = { text: ["Text", "ok"], no_text_layer: ["Scanned", "warn"], mixed: ["Mixed", "info"], blank: ["Blank", ""] };
const kindBadge = (k) => (k ? `<span class="badge ${KIND[k]?.[1] ?? ""}">${esc(KIND[k]?.[0] ?? k)}</span>`
  : `<span class="badge">Not downloaded</span>`);
const PAGE_KIND = { text: ["Text", "ok"], image: ["Scanned", "warn"], outline: ["Text as outlines", "warn"], blank: ["Blank", ""] };
const pageKindBadge = (k) => `<span class="badge ${PAGE_KIND[k]?.[1] ?? ""}">${esc(PAGE_KIND[k]?.[0] ?? k)}</span>`;
const ENC = {
  none: ["Not protected", "ok"], restricted: ["Restricted (opens without password)", "info"],
  password_required: ["Password required", "bad"], unknown: ["Encrypted (unknown)", "bad"],
};
const encBadge = (e) => (e ? `<span class="badge ${ENC[e]?.[1] ?? ""}">${esc(ENC[e]?.[0] ?? e)}</span>` : "—");
const METHOD = {
  listing: "Listing pages", hub: "Site menu, following each guideline page", sitemap: "XML sitemap",
  wp_media: "WordPress media library", js_bundle: "Site's JavaScript application",
};
const FLAG = { ok: ["Good", "ok"], low_confidence: ["Low confidence", "warn"], unreadable: ["Unreadable", "bad"] };
const EVENT = {
  new_document: ["New document", "ok"], new_version: ["Changed at same address", "info"],
  file_resaved: ["Re-saved, content unchanged", ""], duplicate: ["Duplicate", ""],
  possible_replacement: ["Possible new edition", "warn"], removed_from_listing: ["No longer listed", "bad"],
  title_changed: ["Title changed", ""],
};
const eventBadge = (k) => `<span class="badge ${EVENT[k]?.[1] ?? ""}">${esc(EVENT[k]?.[0] ?? k)}</span>`;
const LANG = { eng: "English", hin: "Hindi", tam: "Tamil", mal: "Malayalam", ben: "Bengali", tel: "Telugu",
  kan: "Kannada", mar: "Marathi", guj: "Gujarati", pan: "Punjabi", ori: "Odia" };

class SignedOut extends Error {}

// Every call goes to this server's API with the session cookie; a change also carries the CSRF token.
async function api(path, { method = "GET", body } = {}) {
  const headers = { Accept: "application/json" };
  if (method !== "GET") headers["X-Kantar-CSRF"] = CSRF;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await fetch(API + path, { method, headers, credentials: "same-origin", cache: "no-store",
    body: body === undefined ? undefined : JSON.stringify(body) });
  const data = r.headers.get("content-type")?.includes("json") ? await r.json() : null;
  if (r.status === 401) { signedOut("Your session has ended. Sign in again."); throw new SignedOut(); }
  if (!r.ok) {
    const e = new Error(data?.error || data?.detail || `${r.status} ${r.statusText}`);
    e.status = r.status;
    e.data = data;
    throw e;
  }
  return data;
}

function stop() { if (timer) { clearTimeout(timer); timer = null; } }
function fail(e) { if (!(e instanceof SignedOut)) view.innerHTML = `<div class="notice bad">${esc(e.message || e)}</div>`; }

function mark(text, term) {
  const t = esc(text);
  if (!term) return t;
  const re = new RegExp(esc(term).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  return t.replace(re, (m) => `<mark>${m}</mark>`);
}

// ---------------------------------------------------------------- signing in
const who = document.getElementById("who");

function signedIn(s) {
  CSRF = s.csrf_token;
  document.getElementById("who-name").textContent = s.client || "";
  who.hidden = false;
}

function signedOut(message = "") {
  stop();
  RENDER++;
  CSRF = "";
  who.hidden = true;
  document.body.classList.remove("wide");
  view.innerHTML = `
    <div class="card form signin">
      <h1>Sign in</h1>
      <p class="muted">Enter the API key you were given. It is sent once; this browser then keeps a session
        for 12 hours. The key itself is not stored.</p>
      ${message ? `<div class="notice warn">${esc(message)}</div>` : ""}
      <form id="signin-form" autocomplete="off">
        <label class="field"><span>API key</span>
          <input type="password" id="key" required maxlength="200" spellcheck="false" autocomplete="off"
            placeholder="gsk_…"></label>
        <div class="actions"><button type="submit" class="btn" id="signin-btn">Sign in</button></div>
      </form>
      <div id="signin-result"></div>
    </div>`;
  const form = document.getElementById("signin-form");
  const input = document.getElementById("key");
  input.focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const btn = document.getElementById("signin-btn");
    btn.disabled = true;
    try {
      const r = await fetch(API + "session/", { method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "Content-Type": "application/json", "X-Kantar-CSRF": "signin", Accept: "application/json" },
        body: JSON.stringify({ key: input.value.trim() }) });
      const data = await r.json().catch(() => ({}));
      input.value = "";
      if (!r.ok) throw new Error(data.error || `${r.status} ${r.statusText}`);
      signedIn(data);
      SITES = [];
      if (!location.hash || location.hash === "#") location.hash = "#/";
      route();
    } catch (err) {
      btn.disabled = false;
      document.getElementById("signin-result").innerHTML = `<div class="notice bad">${esc(err.message)}</div>`;
    }
  };
}

document.getElementById("signout").onclick = async () => {
  try { await fetch(API + "session/", { method: "DELETE", credentials: "same-origin" }); } catch (e) { /* offline */ }
  signedOut("Signed out.");
};

// ---------------------------------------------------------------- router
async function loadSites() { SITES = (await api("sites/")).sites; }
const siteName = () => SITES.find((s) => s.key === SITE)?.name || "Site";

function route() {
  if (!CSRF) return;
  stop();
  RENDER++;
  document.body.classList.remove("wide");
  const h = location.hash || "#/";
  const [path, query] = h.slice(1).split("?");
  const q = new URLSearchParams(query || "");
  const m = path.match(/^\/site\/([^/]+)(\/doc)?$/);
  SITE = m ? decodeURIComponent(m[1]) : "";
  if (path === "/" || path === "") return sitesPage().catch(fail);
  if (path === "/sites/add") return siteForm(null).catch(fail);
  if (path === "/sites/edit") return siteForm(q.get("key")).catch(fail);
  if (m && !m[2]) return sitePage(q).catch(fail);
  if (m) return documentPage(Number(q.get("id")), Number(q.get("v")) || null, q.get("tab") || "extracted").catch(fail);
  view.innerHTML = `<p class="muted">Page not found. <a href="#/">Sites</a></p>`;
}
window.addEventListener("hashchange", route);

// ---------------------------------------------------------------- sites (home)
const STATUS = {
  ok: ["Collected", "ok"], failed: ["Failed", "bad"], not_collected: ["Not collected", "warn"],
  not_crawled: ["Not crawled yet", ""], disabled: ["Turned off", ""],
};
const running = (c) => !!c && (c.status === "pending" || c.status === "running");

async function sitesPage() {
  const me = RENDER;
  await loadSites();
  if (left(me)) return;
  const sum = (k) => SITES.reduce((n, s) => n + (s[k] || 0), 0);
  view.innerHTML = `
    <div class="page-head">
      <div><h1>Sites</h1>
        <p>${num(SITES.filter((s) => s.enabled && s.status !== "not_collected").length)} sites monitored ·
          ${num(sum("listed"))} documents · ${num(sum("new"))} new since the baseline</p></div>
      <a class="btn" href="#/sites/add">+ Add site</a>
    </div>
    <div class="card">
      <div class="table-wrap"><table class="sites">
        <thead><tr><th>Site</th><th class="num">PDFs</th><th class="num">New</th>
          <th>Last activity</th><th>Status</th><th></th></tr></thead>
        <tbody>${SITES.map(siteRow).join("")}</tbody>
      </table></div>
      <div id="sites-msg"></div>
    </div>`;
  view.onclick = async (e) => {
    const a = e.target.closest("[data-crawl]");
    if (a) sessionStorage.setItem("autocrawl", a.dataset.crawl);      // the site page starts the crawl
    const t = e.target.closest("[data-toggle]");
    if (t) {
      e.preventDefault();
      try {
        await api(`sites/${enc(t.dataset.toggle)}/`, { method: "PATCH", body: { enabled: t.dataset.on === "1" } });
        sitesPage().catch(fail);
      } catch (err) { if (!(err instanceof SignedOut)) document.getElementById("sites-msg").innerHTML = `<div class="notice bad">${esc(err.message)}</div>`; }
    }
  };
}

function siteRow(s) {
  const tag = s.builtin ? "" : " <span class=\"badge info\">Added</span>";
  const st = STATUS[s.status] || [s.status, ""];
  const canCrawl = s.status !== "not_collected" && s.enabled;
  const actions = [];
  if (canCrawl) actions.push(`<a href="${siteHref(s.key)}" data-crawl="${esc(s.key)}">Crawl</a>`);
  if (!s.builtin) actions.push(`<a href="#/sites/edit?key=${enc(s.key)}">Edit</a>`);
  else if (s.status !== "not_collected") actions.push(`<a href="#" data-toggle="${esc(s.key)}" data-on="${s.enabled ? 0 : 1}">${s.enabled ? "Turn off" : "Turn on"}</a>`);
  return `<tr class="${s.enabled ? "" : "dim"}">
    <td class="title"><a href="${siteHref(s.key)}">${esc(s.name)}</a>${tag}
      <div class="mono muted">${esc(s.url)}</div></td>
    <td class="num">${num(s.listed)}</td>
    <td class="num">${s.new ? `<strong>${num(s.new)}</strong>` : "0"}</td>
    <td class="nowrap">${when(s.last_activity)}</td>
    <td><span class="badge ${st[1]}" ${s.reason ? `title="${esc(s.reason)}"` : ""}>${esc(st[0])}</span></td>
    <td class="nowrap">${actions.join(" · ")}</td></tr>`;
}

async function siteForm(key) {
  await loadSites();
  const s = key ? SITES.find((x) => x.key === key && !x.builtin) : null;
  if (key && !s) throw new Error("Only sites you added can be edited.");
  view.innerHTML = `
    <a class="back" href="#/">← Sites</a>
    <div class="page-head"><div><h1>${s ? "Edit site" : "Add site"}</h1>
      <p>Give the page that lists the site's PDFs, test it, then save. Lists built by JavaScript or behind a login cannot be added here.</p></div></div>
    <div class="card form">
      <form id="site-form" autocomplete="off">
        <label class="field"><span>Name <em>optional</em></span>
          <input type="text" id="f-name" maxlength="120" value="${esc(s?.name || "")}"></label>
        <label class="field"><span>Listing page <em>one address per line if the list continues over several pages</em></span>
          <textarea id="f-pages" rows="2" required placeholder="https://example.gov.in/guidelines">${esc((s?.pages || []).join("\n"))}</textarea></label>
        ${s ? `<label class="check"><input type="checkbox" id="f-enabled" ${s.enabled ? "checked" : ""}> Include in crawls</label>` : ""}
        <div class="actions">
          <button type="button" class="btn secondary" id="test">Test</button>
          <button type="submit" class="btn" id="save" ${s ? "" : "disabled"}>Save</button>
          ${s ? `<span class="grow"></span><button type="button" class="btn danger" id="delete">Delete site</button>` : ""}
        </div>
      </form>
      <div id="test-result"></div>
    </div>`;
  const $ = (id) => document.getElementById(id);
  const read = () => ({ name: $("f-name").value, pages: $("f-pages").value.split(/\s+/).filter(Boolean),
    within_tag: s?.within_tag || "", within_class: s?.within_class || "" });
  const show = (html) => { $("test-result").innerHTML = html; };
  const oops = (err) => { if (!(err instanceof SignedOut)) show(`<div class="notice bad">${esc(err.message)}</div>`); };
  $("site-form").oninput = (e) => { if (!s && e.target.id !== "f-name") $("save").disabled = true; };
  $("test").onclick = async () => {
    show(`<div class="progress indeterminate"><div></div></div>`);
    try {
      const r = await api("sites/test/", { method: "POST", body: read() });
      show(testHTML(r));
      $("save").disabled = !(r.status === "ok" || r.status === "empty");
    } catch (err) { oops(err); }
  };
  $("site-form").onsubmit = async (e) => {
    e.preventDefault();
    try {
      const r = s ? await api(`sites/${enc(s.key)}/`, { method: "PATCH", body: { ...read(), enabled: $("f-enabled").checked } })
        : await api("sites/", { method: "POST", body: read() });
      location.hash = siteHref(r.key);
    } catch (err) { oops(err); }
  };
  if (s) $("delete").onclick = async () => {
    if (!confirm("Delete this site, with its documents and history?")) return;
    try { await api(`sites/${enc(s.key)}/`, { method: "DELETE" }); location.hash = "#/"; } catch (err) { oops(err); }
  };
}

function testHTML(r) {
  const n = `${num(r.count)} PDF${r.count === 1 ? "" : "s"}`;
  const head = {
    ok: `<div class="notice ok"><strong>${n} found.</strong> Check that these are the site's documents before saving.
      ${r.already_monitored?.length ? " This page is already monitored by another site." : ""}</div>`,
    empty: `<div class="notice warn">No PDF links found on this page. It can still be saved and is checked on every crawl.</div>`,
    robots_disallowed: `<div class="notice bad">The site's robots.txt forbids automated access to this page.</div>`,
  }[r.status] || `<div class="notice bad">The page could not be read. ${esc((r.errors || []).join("; "))}</div>`;
  if (!r.links.length) return head;
  const several = new Set(r.links.map((l) => l.source_page)).size > 1;
  return head + `<div class="table-wrap"><table>
    <thead><tr><th>Title</th><th>PDF</th>${several ? "<th>Found on</th>" : ""}</tr></thead>
    <tbody>${r.links.slice(0, 20).map((l) => `<tr><td class="title">${esc(l.title)}</td>
      <td class="mono">${link(l.url, l.url.split("/").pop() || l.url)}</td>
      ${several ? `<td class="mono muted">${esc(l.source_page)}</td>` : ""}</tr>`).join("")}</tbody></table></div>
    ${r.count > 20 ? `<p class="muted small">First 20 of ${n}.</p>` : ""}`;
}

// ---------------------------------------------------------------- one site: crawl and its PDFs
function detectedLine(e) {
  const d = e.detail || {};
  switch (e.kind) {
    case "new_document": return `Found on ${link(d.source_page, "source page")}`;
    case "new_version": {
      const parts = [`pages ${num(d.old_pages)} → ${num(d.new_pages)}`];
      if (d.pages_added?.length) parts.push(`${d.pages_added.length} added`);
      if (d.pages_changed?.length) parts.push(`${d.pages_changed.length} changed`);
      if (d.pages_removed?.length) parts.push(`${d.pages_removed.length} removed`);
      if (d.sections_added?.length) parts.push(`${d.sections_added.length} new sections`);
      return parts.join(", ");
    }
    case "duplicate": return `${d.match === "same_content" ? "Same pages and text as" : "Identical file to"} ${link(d.same_file_as)}`;
    case "possible_replacement": return `${Math.round((d.page_overlap || 0) * 100)}% of pages match ${link(d.similar_to)}`;
    case "file_resaved": return "Same pages and text; not a revision";
    case "title_changed": return `Previously “${esc(d.old_title)}”`;
    default: return "";
  }
}

const FILTERS = {
  all: "All documents", new: "New since baseline", changed: "Changed (more than one version)",
  duplicate: "Duplicates", scanned: "Scanned or mixed (OCR)", pending: "Not downloaded", unlisted: "No longer listed",
};
const OCR_STATE = {
  done: ["Converted", "ok"], queued: ["Queued", "info"], running: ["Converting", "info"], failed: ["Failed", "bad"],
  locked: ["Password", "warn"],
};

async function sitePage(q) {
  const me = RENDER;
  const s = await api(`sites/${enc(SITE)}/`);
  if (left(me)) return;
  if (!SITES.length) await loadSites().catch(() => {});
  const unsupported = s.methods[0] === "unsupported";
  view.innerHTML = `
    <a class="back" href="#/">← Sites</a>
    <div class="page-head">
      <div>
        <h1>${esc(s.name)} ${s.builtin ? "" : '<span class="badge info">Added</span>'}</h1>
        <p>${link(s.url)}${s.first_seen ? ` · monitored since ${when(s.first_seen, false)}` : ""}</p>
      </div>
      <div class="actions">
        <a class="btn secondary" href="${esc(API + `sites/${enc(s.key)}/documents.csv`)}">Export CSV</a>
        ${s.builtin ? "" : `<a class="btn secondary" href="#/sites/edit?key=${enc(s.key)}">Edit site</a>`}
      </div>
    </div>

    <div class="card">
      <div class="crawl-row">
        <button class="btn" id="crawl-btn" ${unsupported || !s.enabled ? "disabled" : ""}>Crawl now</button>
        <div class="grow">
          <div><strong>${num(s.listed)}</strong> PDFs listed · <strong>${num(s.downloaded)}</strong> downloaded ·
            <strong>${num(s.changed)}</strong> changed</div>
          <div class="muted small">Each crawl downloads every new PDF and re-checks up to 100 downloaded ones by
            fingerprint and page text. Scanned pages are converted by OCR automatically.</div>
        </div>
      </div>
      ${unsupported ? `<div class="notice warn">Not collected: ${esc(s.note)}</div>` : ""}
      ${!s.enabled && !unsupported ? `<div class="notice warn">This site is turned off and not crawled.</div>` : ""}
      <div id="crawl-state"></div>
      <div id="ocr-state"></div>
    </div>

    ${s.detected.length ? `<div class="card">
      <div class="card-head"><h2>New and changed</h2></div>
      <div class="table-wrap"><table>
        <thead><tr><th>Detected</th><th>What</th><th>Document</th><th>Detail</th></tr></thead>
        <tbody>${s.detected.slice(0, 10).map((e) => `<tr>
          <td class="nowrap">${when(e.at)}</td><td>${eventBadge(e.kind)}</td>
          <td class="title">${e.document_id ? `<a href="${docHref(e.document_id)}">${esc(e.title || e.url)}</a>` : esc(e.title || e.url)}</td>
          <td>${detectedLine(e)}</td></tr>`).join("")}</tbody></table></div></div>` : ""}

    <div class="card">
      <div class="toolbar">
        <input type="search" id="q" placeholder="Search title or address" maxlength="200" value="${esc(q.get("q") || "")}">
        <select id="f">${Object.entries(FILTERS).map(([key, label]) =>
          `<option value="${key}" ${q.get("f") === key ? "selected" : ""}>${esc(label)}</option>`).join("")}</select>
        <span class="grow"></span>
        <span class="muted" id="count"></span>
      </div>
      <div class="table-wrap"><table>
        <thead><tr><th>Title</th><th>First detected</th><th class="num">Pages</th><th>Type</th><th>OCR</th><th>Status</th></tr></thead>
        <tbody id="rows"><tr><td colspan="6" class="muted">Loading…</td></tr></tbody>
      </table></div>
    </div>`;

  const qi = document.getElementById("q");
  const fi = document.getElementById("f");
  let typing = null;
  const changed = () => {
    const p = new URLSearchParams();
    if (qi.value.trim()) p.set("q", qi.value.trim());
    if (fi.value !== "all") p.set("f", fi.value);
    history.replaceState(null, "", siteHref() + (p.toString() ? `?${p}` : ""));
    loadDocs(me).catch(() => {});
  };
  qi.oninput = () => { clearTimeout(typing); typing = setTimeout(changed, 300); };
  fi.onchange = changed;
  await loadDocs(me);

  const btn = document.getElementById("crawl-btn");
  btn.onclick = async () => {
    btn.disabled = true;
    try { await api(`sites/${enc(SITE)}/crawls/`, { method: "POST", body: {} }); }
    catch (e) {
      if (e instanceof SignedOut) return;
      if (e.status !== 409 || !e.data?.crawl) {
        document.getElementById("crawl-state").innerHTML = `<div class="notice bad">${esc(e.message)}</div>`;
        btn.disabled = false;
        return;
      }
    }
    watchSite(me, true);
  };
  showStatus(s, false);
  if (sessionStorage.getItem("autocrawl") === SITE && !running(s.crawl) && !btn.disabled) {   // "Crawl" on the Sites page
    sessionStorage.removeItem("autocrawl");
    btn.click();
  } else watchSite(me, false);
}

async function loadDocs(me) {
  const qi = document.getElementById("q");
  const fi = document.getElementById("f");
  if (!qi) return;
  const p = new URLSearchParams({ filter: fi.value, limit: "500" });
  if (qi.value.trim()) p.set("q", qi.value.trim());
  const r = await api(`sites/${enc(SITE)}/documents/?${p}`);
  if (left(me) || !document.getElementById("rows")) return;
  drawDocs(r);
}

function showStatus(s, crawlJustFinished) {
  const box = document.getElementById("crawl-state");
  const btn = document.getElementById("crawl-btn");
  if (!box) return;
  const c = s.crawl;
  const unsupported = s.methods[0] === "unsupported";
  btn.disabled = running(c) || unsupported || !s.enabled;
  btn.textContent = running(c) ? "Crawling…" : "Crawl now";
  if (running(c)) {
    const pct = c.total ? Math.round((100 * c.done) / c.total) : null;
    box.innerHTML = `
      <div class="progress ${pct == null ? "indeterminate bar-35" : ""}"><div ${pct == null ? "" : `style="width:${pct}%"`}></div></div>
      <div><strong>${esc(c.stage || (c.status === "pending" ? "Waiting to start" : "Running"))}</strong>${c.total ? ` — ${num(c.done)} of ${num(c.total)}` : ""}
        ${c.current ? `<span class="muted"> · ${esc(c.current)}</span>` : ""}</div>`;
  } else if (c) {
    box.innerHTML = `<div class="${crawlJustFinished ? `notice ${c.status === "completed" ? "ok" : "bad"}` : "muted small"}">
      Last crawl ${when(c.started_at || c.created_at)}: ${esc(c.message || c.status)}</div>`;
  } else {
    box.innerHTML = `<div class="muted small">Not crawled yet.</div>`;
  }
  const o = s.ocr;
  const busy = (o.waiting || 0) + (o.running || 0);
  document.getElementById("ocr-state").innerHTML =
    busy ? `<div class="muted small">OCR: ${num(busy)} scanned PDF${busy === 1 ? "" : "s"} waiting or being converted</div>`
    : o.converted ? `<div class="muted small">OCR: ${num(o.converted)} scanned or mixed PDF${o.converted === 1 ? "" : "s"} converted${o.failed ? `, ${num(o.failed)} failed` : ""}</div>` : "";
}

// refreshes the status while a crawl or OCR is under way; the list is reloaded as they progress
async function watchSite(me, started) {
  stop();
  let wasCrawling = started;
  let lastDone = -1;
  let ocrTicks = 0;          // OCR alone is watched for 10 minutes at most (it may be switched off)
  const tick = async () => {
    if (left(me)) return;
    try {
      const s = await api(`sites/${enc(SITE)}/`);
      if (left(me)) return;
      const crawling = running(s.crawl);
      const ocrBusy = (s.ocr.waiting || 0) + (s.ocr.running || 0) > 0;
      showStatus(s, wasCrawling && !crawling);
      if ((crawling && s.crawl.done !== lastDone) || (wasCrawling && !crawling)) {
        lastDone = s.crawl?.done ?? -1;
        await loadDocs(me);
      }
      wasCrawling = crawling;
      ocrTicks = crawling ? 0 : ocrTicks + 1;
      if (crawling || (ocrBusy && ocrTicks < 100)) timer = setTimeout(tick, crawling ? 2000 : 6000);
    } catch (e) { /* signed out or the page was left */ }
  };
  await tick();
}

function drawDocs(r) {
  const rows = r.results;
  document.getElementById("count").textContent = r.count > rows.length
    ? `First ${num(rows.length)} of ${num(r.count)}` : `${num(r.count)} document${r.count === 1 ? "" : "s"}`;
  document.getElementById("rows").innerHTML = rows.length ? rows.map((d) => {
    const status = !d.listed ? '<span class="badge">No longer listed</span>'
      : d.last_error && !d.version ? `<span class="badge bad" title="${esc(d.last_error)}">Download failed</span>`
      : !d.version ? '<span class="badge">Not downloaded yet</span>'
      : d.duplicate_of ? '<span class="badge">Duplicate</span>'
      : d.is_replacement ? '<span class="badge warn">Possible new edition</span>'
      : d.versions > 1 ? '<span class="badge info">Changed</span>'
      : d.is_new ? '<span class="badge ok">New</span>'
      : '<span class="badge">Downloaded</span>';
    const o = OCR_STATE[d.ocr];
    return `<tr class="${d.listed ? "" : "dim"}">
      <td class="title"><a href="${docHref(d.id)}">${esc(d.title || "(untitled)")}</a></td>
      <td class="nowrap">${when(d.first_seen, false)}</td>
      <td class="num">${num(d.pages)}</td>
      <td>${kindBadge(d.kind)}</td>
      <td>${o ? `<span class="badge ${o[1]}">${o[0]}</span>` : '<span class="muted">—</span>'}</td>
      <td>${status}</td>
    </tr>`;
  }).join("") + (r.count > rows.length ? `<tr><td colspan="6" class="muted">Search or filter to narrow the list.</td></tr>` : "")
    : `<tr><td colspan="6" class="empty">No documents match.</td></tr>`;
}

// ---------------------------------------------------------------- one document
const D = {};   // the open document: doc, versions, current version, data per tab

function historyLine(h) {
  const d = h.detail || {};
  switch (h.kind) {
    case "new_document": return `Detected as a new document on the site (found on ${link(d.source_page, "source page")}).`;
    case "first_version":
      return `Downloaded (version 1): ${num(d.pages)} pages, ${esc(KIND[d.doc_kind]?.[0]?.toLowerCase() ?? d.doc_kind)}, ${size(d.bytes)}.`;
    case "new_version": {
      const parts = [`New content at the same address (version ${num(d.version)}): pages ${num(d.old_pages)} → ${num(d.new_pages)}.`];
      if (d.pages_changed?.length) parts.push(`Changed pages: ${esc(d.pages_changed.join(", "))}.`);
      if (d.pages_added?.length) parts.push(`Added pages: ${esc(d.pages_added.join(", "))}.`);
      if (d.pages_removed?.length) parts.push(`Removed pages: ${esc(d.pages_removed.join(", "))}.`);
      if (d.sections_added?.length) parts.push(`Sections added: ${d.sections_added.map((s) => `“${esc(s.text)}”`).join(", ")}.`);
      return parts.join(" ");
    }
    case "file_resaved": return `The file was saved again (version ${num(d.version)}): same pages and text, not a revision.`;
    case "title_changed": return `Title changed on the site (previously “${esc(d.old_title)}”).`;
    case "removed_from_listing": return "No longer listed on the site. The downloaded file is kept.";
    case "relisted": return "Listed on the site again.";
    case "duplicate": return `${d.match === "same_content" ? "Same pages and text as" : "Identical file to"} another document: ${link(d.same_file_as)}.`;
    case "possible_replacement":
      return `Possible new edition of ${link(d.similar_to)} (${Math.round((d.page_overlap || 0) * 100)}% of pages match).`;
    case "needs_credentials": return "The PDF requires a password to open. It is recorded and not opened.";
    case "fetch_error": return `Download failed: ${esc(d.error)}`;
    default: return esc(h.kind);
  }
}

async function documentPage(id, v, tab) {
  const me = RENDER;
  if (!SITES.length) await loadSites();
  const r = await api(`documents/${enc(id)}/`);
  if (left(me)) return;
  Object.assign(D, { id, doc: r.document, versions: r.versions, history: r.history, tab,
    v: v || r.versions[0]?.version || null, viewer: "searchable", ver: null, changes: null, term: "" });
  document.body.classList.add("wide");
  const d = r.document;
  if (!r.versions.length) {
    view.innerHTML = `<a class="back" href="${siteHref()}">← ${esc(siteName())}</a><h1>${esc(d.title || "(untitled)")}</h1>
      <p class="mono">${esc(d.url)}</p><div class="card">${detailsHTML()}</div>`;
    return;
  }
  view.innerHTML = `
    <div class="doc-top">
      <div class="doc-title">
        <a class="back" href="${siteHref()}">← ${esc(siteName())}</a>
        <h1>${esc(d.title || "(untitled)")}</h1>
        <div class="mono muted">${esc(d.url)}</div>
      </div>
      <div class="actions">
        <label class="muted" for="ver">Version</label>
        <select id="ver">${r.versions.map((x, i) => `<option value="${x.version}" ${x.version === D.v ? "selected" : ""}>
          v${x.version}${i === 0 ? " (latest)" : ""} · ${when(x.fetched_at, false)}</option>`).join("")}</select>
        <span id="viewer-switch"></span>
        ${link(d.url, "Original address ↗")}
      </div>
    </div>
    <div class="split">
      <div class="pane-data">
        <div class="rtabs">
          <button data-t="extracted">Extracted data</button>
          <button data-t="changes">Changes</button>
          <button data-t="details">Details</button>
        </div>
        <div class="rbody" id="rbody"><p class="muted">Loading…</p></div>
      </div>
      <div class="pane-pdf">
        <div class="viewer-bar" id="viewer-bar"></div>
        <iframe id="pdf" title="PDF"></iframe>
      </div>
    </div>`;
  document.getElementById("ver").onchange = (e) => { location.hash = docHref(D.id, `&v=${enc(e.target.value)}&tab=${enc(D.tab)}`); };
  document.querySelectorAll(".rtabs button").forEach((b) => {
    b.onclick = () => { D.tab = b.dataset.t; history.replaceState(null, "", docHref(D.id, `&v=${D.v}&tab=${D.tab}`)); showTab(); };
  });
  await loadVersion();
}

let OCR_LANGS = null;

async function loadVersion() {
  const me = RENDER;
  if (!OCR_LANGS) { try { OCR_LANGS = (await api("ocr/langs/")).langs; } catch (e) { OCR_LANGS = ["eng", "hin"]; } }
  const ver = await api(versionPath(D.id, D.v));
  if (left(me)) return;
  D.ver = ver;
  D.changes = null;
  showPdf(1);
  showTab();
}

// the PDF on the right: this version (searchable copy when there is one), or another version's page
function showPdf(page, otherVersion = null) {
  const v = D.ver;
  const n = otherVersion || v.version;
  const searchable = !otherVersion && D.viewer === "searchable" && v.searchable;
  const base = fileUrl(D.id, n, searchable);
  const frame = document.getElementById("pdf");
  if (!frame) return;
  const src = `${base}#page=${Number(page) || 1}`;
  if (frame.dataset.base === base) frame.contentWindow?.location.replace(src);
  else { frame.dataset.base = base; frame.src = src; }
  const bar = document.getElementById("viewer-bar");
  bar.innerHTML = otherVersion
    ? `<span class="badge warn">Version ${num(otherVersion)}, page ${num(page)}</span> <a href="#" id="back-cur">Back to version ${num(v.version)}</a>`
    : `Version ${num(v.version)}${searchable ? " · searchable copy (OCR)" : " · as published"} · page ${num(page)}
       <a class="right" href="${esc(base + "&download=1")}">Download</a>`;
  document.getElementById("back-cur")?.addEventListener("click", (e) => { e.preventDefault(); showPdf(page); });
  const sw = document.getElementById("viewer-switch");
  sw.innerHTML = v.searchable ? `<select id="viewer"><option value="original" ${D.viewer === "original" ? "selected" : ""}>As published</option>
      <option value="searchable" ${D.viewer === "searchable" ? "selected" : ""}>Searchable copy (OCR)</option></select>` : "";
  document.getElementById("viewer")?.addEventListener("change", (e) => { D.viewer = e.target.value; showPdf(page); });
}

function showTab() {
  stop();
  document.querySelectorAll(".rtabs button").forEach((b) => b.classList.toggle("active", b.dataset.t === D.tab));
  const body = document.getElementById("rbody");
  if (D.tab === "changes") return changesTab(body).catch((e) => { if (!(e instanceof SignedOut)) body.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; });
  if (D.tab === "details") { body.innerHTML = detailsHTML(); return; }
  extractedTab(body);
}

// ---- extracted data
const ocrBusy = (v) => v.ocr === "queued" || v.ocr === "running" || ["queued", "running"].includes(v.ocr_result?.status);

function ocrBar() {
  const v = D.ver;
  const r = v.ocr_result;
  const pages = `${num(v.needs_ocr)} page${v.needs_ocr === 1 ? "" : "s"}`;
  if (!v.needs_ocr) return `<div class="notice ok">Every page has a text layer: the text below is taken from the PDF as published.</div>`;
  if (v.encryption === "password_required") return `<div class="notice warn">The PDF requires a password and is not processed.</div>`;
  if (ocrBusy(v)) return `<div class="notice info"><div class="progress indeterminate"><div></div></div>
      OCR is converting ${pages} without a text layer…</div>`;
  if (r?.status === "done") {
    const flagged = r.flagged_pages || [];
    return `<div class="notice ${flagged.length ? "warn" : "ok"}">OCR completed on ${pages}
      without a text layer (${esc((r.langs || "").split("+").map((l) => LANG[l] || l).join(", "))}):
      average confidence <strong>${r.mean_conf == null ? "—" : Number(r.mean_conf).toFixed(1)}</strong>.
      ${flagged.length ? `Pages to check: ${flagged.map((p) => `<a href="#" data-goto="${Number(p)}">${Number(p)}</a>`).join(", ")}.` : "No page flagged."}
      ${v.searchable ? "The searchable copy is shown on the right." : ""}</div>${rerunOcr()}`;
  }
  if (r?.status === "failed") return `<div class="notice bad">OCR failed: ${esc(r.error)}</div>${rerunOcr("Try again")}`;
  return `<div class="notice info">${pages} ${v.needs_ocr === 1 ? "has" : "have"} no text layer.</div>${rerunOcr("Convert with OCR")}`;
}

// a different set of languages, when the automatic run (English and Hindi) is not right for the document
function rerunOcr(label = "Convert again in other languages") {
  return `<details class="rerun"><summary>${esc(label)}</summary>
    <div class="actions">
      ${(OCR_LANGS || ["eng", "hin"]).map((l) => `<label class="check"><input type="checkbox" name="vlang" value="${esc(l)}"
        ${l === "eng" || l === "hin" ? "checked" : ""}> ${esc(LANG[l] || l)}</label>`).join("")}
      <button class="btn small" id="run-ocr">Run OCR</button></div></details>`;
}

function pagesHTML() {
  const term = D.term.trim();
  const tl = term.toLowerCase();
  let shown = 0;
  const html = D.ver.page_list.map((p) => {
    const text = p.text?.trim() ? p.text : p.ocr?.text || "";
    if (tl && !text.toLowerCase().includes(tl)) return "";
    shown++;
    const ocr = p.ocr ? `<span class="badge ${FLAG[p.ocr.flag]?.[1] ?? ""}">OCR ${esc(FLAG[p.ocr.flag]?.[0] ?? p.ocr.flag)} · ${Number(p.ocr.mean_conf).toFixed(1)}</span>` : "";
    const body = text.trim() ? `<div class="pg-text">${mark(text.trim(), term)}</div>`
      : p.kind === "blank" ? `<div class="muted">Blank page.</div>`
      : `<div class="muted">No text layer. The text appears here once OCR has converted the page.</div>`;
    return `<section class="pg" id="pg-${p.page}">
      <div class="pg-head"><a href="#" data-goto="${p.page}"><strong>Page ${p.page}</strong></a> ${pageKindBadge(p.kind)} ${ocr}
        <span class="grow"></span>
        ${p.kind === "text" ? `<a href="#" data-tables="${p.page}">Tables</a> · ` : ""}<a href="#" data-goto="${p.page}">View in PDF</a></div>
      ${p.ocr?.doubtful_examples?.length && p.ocr.flag !== "ok" ? `<div class="muted small">Uncertain words: ${esc(p.ocr.doubtful_examples.join(", "))}</div>` : ""}
      ${body}
      <div class="tables" id="tables-${p.page}"></div>
    </section>`;
  }).join("");
  return { html: html || `<p class="empty">No page contains “${esc(term)}”.</p>`, shown };
}

function extractedTab(body) {
  const v = D.ver;
  const scripts = Object.entries(v.scripts || {}).filter(([, n]) => n > 0).map(([s]) => s).join(", ");
  body.innerHTML = `
    <div class="facts">
      <span><strong>${num(v.pages)}</strong> pages</span> ${kindBadge(v.kind)} ${encBadge(v.encryption)}
      <span class="muted">${esc(scripts || "no text")} · ${size(v.bytes)} · downloaded ${when(v.fetched_at)}</span>
    </div>
    <div id="ocr-bar">${ocrBar()}</div>
    <div class="toolbar">
      <input type="search" id="find" placeholder="Search the text of this version" value="${esc(D.term)}">
      <span class="muted" id="found"></span>
    </div>
    <div id="pages"></div>`;
  const drawPages = () => {
    const r = pagesHTML();
    document.getElementById("pages").innerHTML = r.html;
    document.getElementById("found").textContent = D.term.trim() ? `${r.shown} page${r.shown === 1 ? "" : "s"}` : "";
  };
  drawPages();
  document.getElementById("find").oninput = (e) => { D.term = e.target.value; drawPages(); };
  body.onclick = (e) => {
    const g = e.target.closest("[data-goto]");
    if (g) { e.preventDefault(); showPdf(Number(g.dataset.goto)); return; }
    const t = e.target.closest("[data-tables]");
    if (t) { e.preventDefault(); showTables(Number(t.dataset.tables)); return; }
    if (e.target.id === "run-ocr") runOcr(e.target);
  };
  if (ocrBusy(v)) waitForOcr();
}

// OCR queued or running: look again every few seconds until it has finished
function waitForOcr(tries = 0) {
  stop();
  if (tries >= 150) return;            // 10 minutes; reload the page to look again
  const me = RENDER;
  const n = D.v;
  timer = setTimeout(async () => {
    try {
      const v = await api(versionPath(D.id, n));
      if (left(me) || D.v !== n) return;
      if (ocrBusy(v)) { waitForOcr(tries + 1); return; }
      D.ver = v;
      D.changes = null;
      if (D.tab === "extracted") showTab();
      showPdf(1);
    } catch (e) { /* signed out or the page was left */ }
  }, 4000);
}

async function showTables(page) {
  const box = document.getElementById(`tables-${page}`);
  box.innerHTML = `<div class="muted">Reading tables…</div>`;
  try {
    const r = await api(`${versionPath(D.id, D.v)}tables/?page=${enc(page)}`);
    box.innerHTML = r.tables.length ? r.tables.map((t, i) => `
      <div class="muted small">Table ${i + 1} on page ${num(page)}</div>
      <div class="table-wrap"><table class="extracted">${t.map((row, j) =>
        `<tr>${row.map((c) => (j === 0 ? `<th>${esc(c)}</th>` : `<td>${esc(c)}</td>`)).join("")}</tr>`).join("")}</table></div>`).join("")
      : `<div class="muted">No table with ruled cells found on this page.</div>`;
  } catch (e) { if (!(e instanceof SignedOut)) box.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; }
}

async function runOcr(btn) {
  const langs = [...document.querySelectorAll("input[name=vlang]:checked")].map((x) => x.value);
  if (!langs.length) { alert("Choose at least one language."); return; }
  btn.disabled = true;
  try {
    await api(`${versionPath(D.id, D.v)}ocr/`, { method: "POST", body: { langs: langs.join("+") } });
    D.ver.ocr = "queued";
    document.getElementById("ocr-bar").innerHTML = ocrBar();
    waitForOcr();
  } catch (e) { btn.disabled = false; if (!(e instanceof SignedOut)) alert(e.message); }
}

// ---- changes
async function changesTab(body) {
  if (!D.changes) {
    body.innerHTML = `<p class="muted">Comparing versions…</p>`;
    D.changes = await api(`${versionPath(D.id, D.v)}changes/`);
  }
  const c = D.changes;
  const notes = [];
  if (c.duplicate) notes.push(`<div class="notice info">${c.duplicate.match === "same_content" ? "Same pages and text as" : "Identical file to"}
    a document at another address: ${link(c.duplicate.same_file_as)}. This is a copy, not a revision.</div>`);
  if (c.replacement) notes.push(`<div class="notice warn">Possible new edition of ${link(c.replacement.similar_to)}:
    ${Math.round((c.replacement.page_overlap || 0) * 100)}% of this document's pages match it. It was published at a new address.</div>`);
  if (c.previous == null) {
    body.innerHTML = `${notes.join("")}<div class="notice ok">Version ${num(c.version)} is the first version recorded at this address;
      there is no earlier version to compare with. Each later download is compared with it by fingerprint and page text.</div>`;
    return;
  }
  const head = `
    <div class="cmp-head">
      <div><strong>Version ${num(c.version)}</strong> <span class="muted">(${when(c.new_fetched_at)})</span> compared with
        <strong>version ${num(c.previous)}</strong> <span class="muted">(${when(c.old_fetched_at)})</span></div>
      <div class="cmp-stats">
        <span>Pages <strong>${num(c.old_pages)} → ${num(c.new_pages)}</strong></span>
        <span class="chg">${num(c.pages_changed)} changed</span>
        <span class="add">${num(c.pages_added)} added</span>
        <span class="del">${num(c.pages_removed)} removed</span>
      </div>
      ${c.same_content ? `<div class="notice ok">The file was saved again with identical pages and text. This is not a revision.</div>` : ""}
      ${c.sections_added?.length ? `<div class="sections"><strong>Sections added</strong><ul>${c.sections_added.map((s) =>
        `<li><a href="#" data-goto="${Number(s.page)}">p. ${num(s.page)}</a> ${esc(s.text)}</li>`).join("")}</ul></div>` : ""}
      ${c.sections_removed?.length ? `<div class="sections"><strong>Sections removed</strong><ul>${c.sections_removed.map((s) =>
        `<li><a href="#" data-old="${Number(s.page)}">p. ${num(s.page)} (v${num(c.previous)})</a> ${esc(s.text)}</li>`).join("")}</ul></div>` : ""}
    </div>`;
  const items = (c.pages || []).map((p) => {
    if (p.kind === "same") {
      const [a, b] = p.new;
      return `<div class="pg-same">Page${a === b ? "" : "s"} ${num(a)}${a === b ? "" : `–${num(b)}`} unchanged
        ${p.old[0] !== a ? `<span class="muted">(pages ${num(p.old[0])}–${num(p.old[1])} in version ${num(c.previous)})</span>` : ""}</div>`;
    }
    if (p.kind === "changed") {
      const diff = p.text_changed ? `<div class="pg-text diff">${p.diff.map(([t, s], i, all) =>
        t === "=" ? esc(context(s, i === 0, i === all.length - 1)) : t === "-" ? `<del>${esc(s)}</del>` : `<ins>${esc(s)}</ins>`).join(" ")}</div>`
        : `<div class="muted">The page's text is the same; its images or layout changed.</div>`;
      return `<section class="pg changed"><div class="pg-head"><span class="badge info">Changed</span>
        <strong>Page ${num(p.new_page)}</strong>${p.old_page !== p.new_page ? ` <span class="muted">(page ${num(p.old_page)} before)</span>` : ""}
        <span class="grow"></span><a href="#" data-goto="${Number(p.new_page)}">View new</a> · <a href="#" data-old="${Number(p.old_page)}">View previous</a></div>${diff}</section>`;
    }
    if (p.kind === "added") {
      return `<section class="pg added"><div class="pg-head"><span class="badge ok">Added</span> <strong>Page ${num(p.new_page)}</strong>
        <span class="grow"></span><a href="#" data-goto="${Number(p.new_page)}">View</a></div>
        <div class="pg-text"><ins>${esc((p.text || "").trim().slice(0, 4000)) || "(no text layer)"}</ins></div></section>`;
    }
    return `<section class="pg removed"><div class="pg-head"><span class="badge bad">Removed</span> <strong>Page ${num(p.old_page)}</strong>
      <span class="muted">of version ${num(c.previous)}</span><span class="grow"></span><a href="#" data-old="${Number(p.old_page)}">View previous</a></div>
      <div class="pg-text"><del>${esc((p.text || "").trim().slice(0, 4000)) || "(no text layer)"}</del></div></section>`;
  }).join("");
  body.innerHTML = notes.join("") + head + `<div class="legend"><del>removed</del> <ins>added</ins></div>` + items;
  body.onclick = (e) => {
    const g = e.target.closest("[data-goto]");
    if (g) { e.preventDefault(); showPdf(Number(g.dataset.goto)); return; }
    const o = e.target.closest("[data-old]");
    if (o) { e.preventDefault(); showPdf(Number(o.dataset.old), c.previous); }
  };
}

// unchanged text around a change: only the words next to it are shown
function context(s, first, last, keep = 160) {
  if (s.length <= keep * 2 + 20) return s;
  const head = first ? "" : s.slice(0, keep).replace(/\s+\S*$/, "");
  const tail = last ? "" : s.slice(-keep).replace(/^\S*\s+/, "");
  return `${head}${head ? " " : ""}[…]${tail ? " " : ""}${tail}`;
}

// ---- details
function detailsHTML() {
  const d = D.doc;
  const v = D.versions.find((x) => x.version === D.v) || D.versions[0];
  return `
    <h3>Discovery</h3>
    <dl class="kv">
      <dt>PDF address</dt><dd>${link(d.url)}</dd>
      <dt>Found on page</dt><dd>${link(d.source_page)}</dd>
      <dt>Found through</dt><dd>${esc(METHOD[d.found_by] || d.found_by || "—")}</dd>
      <dt>First detected</dt><dd>${when(d.first_seen)}</dd>
      <dt>Last seen on site</dt><dd>${when(d.last_seen)}</dd>
      <dt>Last downloaded</dt><dd>${when(d.last_checked)}</dd>
      <dt>Status</dt><dd>${d.listed ? '<span class="badge ok">Listed</span>' : '<span class="badge">No longer listed</span>'}
        ${d.last_error ? `<div class="notice bad">${esc(d.last_error)}</div>` : ""}</dd>
    </dl>
    ${v ? `<h3>File (version ${num(v.version)})</h3>
    <dl class="kv">
      <dt>Pages</dt><dd>${num(v.pages)}: ${num(v.text_pages)} with text, ${num(v.image_pages)} without a text layer</dd>
      <dt>Type</dt><dd>${kindBadge(v.kind)}</dd>
      <dt>Protection</dt><dd>${encBadge(v.encryption)}</dd>
      <dt>Size</dt><dd>${size(v.bytes)}</dd>
      <dt>Fingerprint (SHA-256)</dt><dd class="mono">${esc(v.sha256)}</dd>
      ${v.duplicate_of ? `<dt>Same document as</dt><dd>${link(v.duplicate_of)}</dd>` : ""}
    </dl>` : ""}
    <h3>Versions</h3>
    ${D.versions.length ? `<div class="table-wrap"><table>
      <thead><tr><th>Version</th><th>Downloaded</th><th class="num">Pages</th><th>Type</th><th class="num">Size</th><th>Fingerprint</th></tr></thead>
      <tbody>${D.versions.map((x) => `<tr class="${x.version === D.v ? "sel" : ""}">
        <td><a href="${docHref(D.id, `&v=${x.version}&tab=extracted`)}">v${num(x.version)}</a></td><td class="nowrap">${when(x.fetched_at)}</td>
        <td class="num">${num(x.pages)}</td><td>${kindBadge(x.kind)}</td><td class="num nowrap">${size(x.bytes)}</td>
        <td class="mono">${esc((x.sha256 || "").slice(0, 16))}…</td></tr>`).join("")}</tbody></table></div>`
    : `<p class="empty">Not downloaded yet.</p>`}
    <h3>History</h3>
    ${D.history.length ? `<ol class="timeline">${D.history.map((h) => `
      <li><div class="when">${when(h.at)}</div><div>${historyLine(h)}</div></li>`).join("")}</ol>`
    : `<p class="muted">Recorded at the first crawl of the site (${when(d.first_seen)}).</p>`}`;
}

// ---------------------------------------------------------------- start: signed in already?
(async () => {
  try {
    const r = await fetch(API + "session/", { credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } });
    if (!r.ok) { signedOut(); return; }
    signedIn(await r.json());
    route();
  } catch (e) {
    view.innerHTML = `<div class="notice bad">The server could not be reached. Reload the page to try again.</div>`;
  }
})();
