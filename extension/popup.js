// TrapWire by Spookyghost — popup: quick CA lookup, API status, editable API base URL.
const DEFAULT_API = "https://spookyghost.dev/trapwire";
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function getBase() {
  const { apiBase } = await chrome.storage.local.get({ apiBase: DEFAULT_API });
  return String(apiBase || DEFAULT_API).replace(/\/+$/, "");
}

async function ensurePermission(base) {
  try {
    const origin = new URL(base).origin + "/*";
    if (await chrome.permissions.contains({ origins: [origin] })) return true;
    return await chrome.permissions.request({ origins: [origin] });
  } catch { return false; }
}

async function ping() {
  const base = await getBase();
  try {
    const r = await fetch(base + "/health", { cache: "no-store" });
    $("dot").className = "dot " + (r.ok ? "ok" : "bad");
    $("dot").title = r.ok ? "API online: " + base : "API error " + r.status;
  } catch { $("dot").className = "dot bad"; $("dot").title = "API unreachable: " + base; }
}

function renderVerdict(v, base) {
  let h = '<div><span class="badge ' + esc(v.status) + '">' + esc(v.status) + "</span> <b>$" + esc(v.symbol || "?") + "</b> · score " + (v.trapScore == null ? "—" : esc(v.trapScore) + "/100") + "</div>";
  h += '<div class="mono">' + esc(v.mint) + "</div>";
  if (v.flags && v.flags.length) h += "<ul>" + v.flags.slice(0, 4).map((f) => "<li>" + esc(f.text || f.code) + "</li>").join("") + "</ul>";
  else if (v.status === "UNKNOWN") h += "<p>Not scanned yet.</p>";
  if (v.communityReports && v.communityReports.total) h += "<div>Community reports: " + v.communityReports.total + " (" + v.communityReports.verified + " verified)</div>";
  h += '<div><a target="_blank" rel="noopener" href="' + esc(base) + "/?mint=" + encodeURIComponent(v.mint) + '">Open in TrapWire hub ↗</a>';
  if (v.status === "UNKNOWN") h += ' · <a href="#" id="scan">Scan now</a>';
  h += "</div>";
  $("out").innerHTML = h;
  const s = $("scan");
  if (s) s.addEventListener("click", (e) => { e.preventDefault(); lookup(v.mint, true); });
}

async function lookup(mint, scan) {
  const base = await getBase();
  $("out").innerHTML = scan ? "Running deep scan…" : "Checking…";
  try {
    const r = await fetch(base + "/api/check/" + encodeURIComponent(mint) + (scan ? "?scan=1" : ""), { cache: "no-store" });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { $("out").innerHTML = '<span class="err">' + esc(j.error || "Error " + r.status) + "</span>"; return; }
    renderVerdict(j, base);
  } catch { $("out").innerHTML = '<span class="err">API unreachable at ' + esc(base) + "</span>"; }
}

$("f").addEventListener("submit", (e) => {
  e.preventDefault();
  const m = ($("mint").value.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/) || [""])[0];
  if (!m) { $("out").innerHTML = '<span class="err">Paste a valid Solana address.</span>'; return; }
  lookup(m, false);
});

$("save").addEventListener("click", async () => {
  let v = $("api").value.trim() || DEFAULT_API;
  try { new URL(v); } catch { $("saved").textContent = "Invalid URL"; return; }
  const ok = await ensurePermission(v);
  if (!ok) { $("saved").textContent = "Permission denied"; return; }
  await chrome.storage.local.set({ apiBase: v.replace(/\/+$/, "") });
  $("saved").textContent = "Saved";
  ping();
});

(async () => { try { $("ver").textContent = "v" + chrome.runtime.getManifest().version; } catch {} $("api").value = await getBase(); ping(); })();
