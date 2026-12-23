// TrapWire by Spookyghost — hub frontend (Tactical Radar UI). Read-only; never connects a wallet.
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function short(w) { return w ? esc(w.slice(0, 4) + "…" + w.slice(-4)) : "?"; }
  function mid(w) { return w ? esc(w.slice(0, 6) + "…" + w.slice(-6)) : "?"; }
  function sym(s) { s = String(s || "?").trim(); return "$" + esc(s.replace(/^\$+/, "")); }
  function ago(t) { if (!t) return ""; var s = Math.max(0, (Date.now() - t) / 1000); if (s < 60) return Math.floor(s) + "s ago"; if (s < 3600) return Math.floor(s / 60) + "m ago"; if (s < 86400) return Math.floor(s / 3600) + "h ago"; return Math.floor(s / 86400) + "d ago"; }
  function extractMint(s) { s = String(s || "").trim(); var m = s.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/); return m ? m[0] : s; }
  function num(n) { return n == null ? "—" : Number(n).toLocaleString("en-US"); }

  function api(path, opts) {
    return fetch(path, opts).then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { status: r.status, body: j }; }); });
  }

  var toastT;
  function toast(msg) { var t = $("toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(toastT); toastT = setTimeout(function () { t.classList.remove("show"); }, 1600); }
  function copyText(text, btn) {
    var done = function () { toast("Copied " + text.slice(0, 4) + "…" + text.slice(-4)); if (btn) { btn.classList.add("done"); setTimeout(function () { btn.classList.remove("done"); }, 1200); } };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, fallback); else fallback();
    function fallback() { var ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta); ta.select(); try { document.execCommand("copy"); done(); } catch (e) {} document.body.removeChild(ta); }
  }

  var COPY_ICON = '<svg class="ic" aria-hidden="true"><use href="#i-copy"/></svg>';
  var EXT_ICON = '<svg class="ic" aria-hidden="true"><use href="#i-ext"/></svg>';
  var SCAN_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/></svg>';

  function label(status) { return status === "CAUTION" ? "WARN" : (status || "UNKNOWN"); }
  function verdictPill(status, text) { var s = status || "UNKNOWN"; return '<span class="verdict ' + esc(s) + '">' + esc(text || label(s)) + "</span>"; }
  function scoreStatus(score) { if (score == null) return "UNKNOWN"; if (score >= 50) return "TRAP"; if (score >= 20) return "CAUTION"; return "CLEAN"; }
  // Mirror the server verdict rules (db.ts) so feed pills agree with the scan result card.
  var HARD = { bundle: 1, shared_funder: 1, linked_wallets: 1, known_funder: 1, repeat_dev: 1, dev_dumped: 1, clone_image: 1 };
  function alertStatus(a) {
    var flags = a.flags || [], score = a.trapScore || 0;
    if (flags.some(function (f) { return HARD[f.code]; }) || score >= 50) return "TRAP";
    if (flags.length || score >= 20) return "CAUTION";
    return "CLEAN";
  }

  var FLAG_LABELS = { bundle: "Block-0 bundle", dev_dumped: "Dev dumped", serial_dev: "Serial dev", repeat_dev: "Repeat dev", concentration: "Concentration", clone_image: "Cloned image", clone_ticker: "Cloned ticker", clone: "Clone", dev_buy: "Big dev buy", funder: "Dirty funder", repeat_funder: "Repeat funder", cabal: "Cabal", insider: "Insiders", migration: "Migration", community_report: "Community report" };
  var UNI_LABELS = { mint_authority: "Mint authority", freeze_authority: "Freeze authority", permanent_delegate: "Permanent delegate", transfer_fee: "Transfer fee", default_frozen: "Frozen by default", transfer_hook: "Transfer hook", non_transferable: "Non-transferable", low_liquidity: "Liquidity",
    ok_authorities: "Authorities", ok_mint_authority: "Mint authority", ok_freeze_authority: "Freeze authority", ok_standard: "Token standard", ok_distribution: "Distribution", info_distribution: "Holders", ok_top_lp: "Top holder", ok_market: "Market", info_market: "Market", ok_deployer: "Deployer", info_deployer: "Deployer" };
  Object.keys(UNI_LABELS).forEach(function (k) { FLAG_LABELS[k] = UNI_LABELS[k]; });
  FLAG_LABELS.known_funder = FLAG_LABELS.known_funder || "Dirty funder";
  function flagLabel(code) { if (!code) return "Signal"; if (FLAG_LABELS[code]) return FLAG_LABELS[code]; var s = String(code).replace(/_/g, " "); return s.charAt(0).toUpperCase() + s.slice(1); }
  function flagTags(flags, max) {
    flags = flags || []; max = max || 3;
    var seen = {}, codes = [];
    flags.forEach(function (f) { var c = typeof f === "string" ? f : (f.code || f.text); if (c && !seen[c]) { seen[c] = 1; codes.push(c); } });
    var h = codes.slice(0, max).map(function (c) { return '<span class="ftag" title="' + esc(flagLabel(c)) + '">' + esc(flagLabel(c)) + "</span>"; }).join("");
    if (codes.length > max) h += '<span class="ftag more">+' + (codes.length - max) + "</span>";
    return h || '<span class="muted" style="font-size:12px">—</span>';
  }


  // ---------- On-chain proof links ----------
  function solAcct(w) { return "https://solscan.io/account/" + encodeURIComponent(w); }
  function solTok(m) { return "https://solscan.io/token/" + encodeURIComponent(m); }
  function solTxUrl(sig) { return "https://solscan.io/tx/" + encodeURIComponent(sig); }
  function twLink(m) { return "./?mint=" + encodeURIComponent(m); }
  var ARR = '<span class="arr" aria-hidden="true">↗</span>';
  function pctOf(x) { return x == null ? "" : (Number(x) * 100).toFixed(1) + "%"; }
  function copyBtn(value, title) { return value ? '<button type="button" class="cp" data-copy="' + esc(value) + '" title="' + esc(title || "Copy") + '" aria-label="' + esc(title || "Copy") + '">' + COPY_ICON + "</button>" : ""; }
  function scanBtn(mint) { return '<button type="button" class="scan-mini" data-scan="' + esc(mint) + '" title="Scan this CA" aria-label="Scan this CA">' + SCAN_ICON + "</button>"; }
  function mintLine(mint, extra) { return '<div class="mint-line"><span class="m" title="' + esc(mint) + '">' + mid(mint) + "</span>" + copyBtn(mint, "Copy mint") + scanBtn(mint) + (extra || "") + "</div>"; }
  function acctLink(w) { return w ? '<a target="_blank" rel="noopener" href="https://solscan.io/account/' + encodeURIComponent(w) + '" title="' + esc(w) + '">' + short(w) + "</a>" : '<span class="muted">unknown</span>'; }
  function scoreCell(score, status) {
    var pct = score == null ? 0 : Math.max(0, Math.min(100, Number(score)));
    return '<div class="score-cell"><div class="bar ' + esc(status) + '"><i style="width:' + pct + '%"></i></div><span class="n">' + (score == null ? "—" : esc(score)) + "</span></div>";
  }


  function venueBadge(v) {
    var parts = [];
    if (v.scanMode === "universal") { if (v.tokenStandard) parts.push(v.tokenStandard); if (v.venue) parts.push(v.venue); else if (!v.isPumpfun) parts.push("Universal scan"); }
    else if (v.scanMode === "pumpfun") parts.push("pump.fun");
    if (!parts.length) return "";
    return '<span class="venue-badge" title="Token standard / venue">' + esc(parts.join(" · ")) + "</span>";
  }
  function fmtUsd(n) { n = Number(n); if (!isFinite(n)) return "—"; return n >= 1e9 ? "$" + (n / 1e9).toFixed(2) + "B" : n >= 1e6 ? "$" + (n / 1e6).toFixed(2) + "M" : n >= 1e3 ? "$" + (n / 1e3).toFixed(1) + "k" : "$" + n.toFixed(0); }
  function pc(x) { return x == null ? "—" : (Number(x) * 100).toFixed(1) + "%"; }
  function universalFacts(u) {
    var h = '<div class="facts">';
    function row(k, val, cls) { h += '<div class="fact"><span class="k">' + esc(k) + '</span><span class="v' + (cls ? " " + cls : "") + '">' + val + "</span></div>"; }
    row("Mint authority", u.mintAuthority ? "ACTIVE · " + short(u.mintAuthority) : "revoked", u.mintAuthority ? "bad" : "good");
    row("Freeze authority", u.freezeAuthority ? "ACTIVE · " + short(u.freezeAuthority) : "revoked", u.freezeAuthority ? "bad" : "good");
    if (u.tokenStandard === "Token-2022") row("T22 extensions", (u.extensions && u.extensions.length) ? esc(u.extensions.map(function (e) { return e.name; }).join(", ")) : "none");
    var hd = u.holders;
    if (hd && hd.top && hd.top.length) row("Top 1 / 5 / 10", pc(hd.top1Pct) + " · " + pc(hd.top5Pct) + " · " + pc(hd.top10Pct) + (hd.lpAccounts ? ' <span class="muted">(LP/pool ' + pc((hd.lpPct || 0) + (hd.burnPct || 0)) + ")</span>" : ""));
    var dx = u.dex || {};
    if (dx.found) row("Market", esc(dx.dex || "DEX") + (dx.totalLiquidityUsd != null ? " · " + fmtUsd(dx.totalLiquidityUsd) + " liq" : "") + (dx.marketCap ? " · " + fmtUsd(dx.marketCap) + " mcap" : ""));
    if (u.deployer && !u.deployer.wallet && u.deployer.status) row("Deployer", esc(u.deployer.status));
    return h + "</div>";
  }

  // ---------- Scan result card ----------
  // On-chain trail row: the address itself is a Solscan link (↗); the copy button stays beside it.
  function copyPill(k, v, href) {
    if (!v) return '<div class="copy-pill none"><span class="k">' + esc(k) + '</span><span class="v">unknown</span></div>';
    var val = href
      ? '<a class="v lnk" target="_blank" rel="noopener" href="' + esc(href) + '" title="' + esc(v) + ' — view on Solscan">' + mid(v) + ARR + "</a>"
      : '<span class="v" title="' + esc(v) + '">' + mid(v) + "</span>";
    return '<div class="copy-pill' + (href ? " has-link" : "") + '"><span class="k">' + esc(k) + "</span>" + val + copyBtn(v, "Copy " + k.toLowerCase()) + "</div>";
  }
  function extLink(href, text) { return '<a class="ext-link" target="_blank" rel="noopener" href="' + esc(href) + '">' + esc(text) + " " + EXT_ICON + "</a>"; }

  function verdictHtml(v) {
    var pf = v.proof || null;
    var st = v.status || "UNKNOWN";
    var score = v.trapScore == null ? null : Number(v.trapScore);
    var pct = score == null ? 0 : Math.max(0, Math.min(100, score));
    var links = v.links || {};
    var h = '<div class="r-head">' + verdictPill(st);
    h += '<div class="r-title">' + sym(v.symbol) + (v.name && String(v.name).toLowerCase() !== String(v.symbol || "").toLowerCase() ? '<span class="name">' + esc(v.name) + "</span>" : "") + venueBadge(v) + "</div>";
    h += '<div class="r-score">Trap score <b>' + (score == null ? "—" : esc(score)) + "</b>/100</div></div>";
    h += '<div class="meter" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + pct + '" aria-label="Trap score"><div class="fill" style="width:' + pct + '%"></div><span class="tick" style="left:20%"></span><span class="tick" style="left:50%"></span></div>';
    h += '<div class="meter-scale"><span>0</span><span>CLEAN &lt; 20 · WARN 20–49 · TRAP ≥ 50</span><span>100</span></div>';

    h += '<div class="r-grid"><div><p class="r-label">Signals</p><div class="reasons">';
    if (v.flags && v.flags.length) {
      h += v.flags.map(function (f) { return '<div class="reason"><span class="rtag">' + esc(flagLabel(f.code)) + "</span><span>" + esc(f.text || f.code) + "</span></div>"; }).join("");
    } else if (st === "CLEAN") h += '<div class="reason clean"><span class="rtag ok">Clean</span><span>No trap signals in the latest TrapWire scan.</span></div>';
    else if (st === "UNKNOWN" && v.liveScan && !v.liveScan.ran && (v.liveScan.error || v.liveScan.reason)) h += '<div class="reason">' + esc(v.liveScan.unsupported ? "No TrapWire verdict: " + (v.liveScan.error || v.liveScan.reason) + "." : "Live deep scan didn't finish (" + (v.liveScan.error || v.liveScan.reason) + "). Try again in a moment.") + '</div>';
    else if (st === "UNKNOWN") h += '<div class="reason">Not deep-scanned yet. Run a live deep scan for on-chain receipts.</div>';
    else h += '<div class="reason">Flagged from TrapWire records.</div>';
    var cr = v.communityReports || { total: 0, verified: 0 };
    (v.positives || []).forEach(function (f) { h += '<div class="reason pos"><span class="rtag ok">' + esc(flagLabel(f.code)) + "</span><span>" + esc(f.text || f.code) + "</span></div>"; });
    if (cr.total) h += '<div class="reason"><span class="rtag">Reports</span><span>Community reports: <b>' + esc(cr.total) + "</b> (" + esc(cr.verified) + " verified on-chain)</span></div>";
    h += "</div></div>";

    h += '<div><p class="r-label">On-chain trail</p><div class="kv">' + copyPill("Mint", v.mint, solTok(v.mint)) + copyPill(v.scanMode === "universal" ? "Deployer" : "Dev wallet", v.devWallet, v.devWallet ? solAcct(v.devWallet) : null) + copyPill(v.scanMode === "universal" ? "Deployer funder" : "Dev funder", v.devFunder, v.devFunder ? solAcct(v.devFunder) : null) + (pf && pf.createTx ? copyPill("Creation tx", pf.createTx.signature, pf.createTx.solscanUrl) : "") + "</div>";
    if (v.scanMode === "universal" && v.universal) h += universalFacts(v.universal);
    h += '<div class="r-meta"><span>Last scan: ' + (v.lastScanAt ? esc(ago(v.lastScanAt)) : "never") + "</span>";
    if (v.liveScan) { var ls = v.liveScan; h += "<span>Live scan: " + esc(liveScanText(ls)) + "</span>"; }
    h += "</div></div></div>";

    h += proofHtml(v, pf);

    h += '<div class="r-actions">' + extLink(links.solscan || ("https://solscan.io/token/" + v.mint), "Solscan") + extLink(links.dexscreener || ("https://dexscreener.com/solana/" + encodeURIComponent(v.mint)), "DexScreener");
    var showPump = !!links.pumpfun || (links.pumpfun === undefined && v.scanMode !== "universal");
    if (showPump) h += extLink(links.pumpfun || ("https://pump.fun/coin/" + v.mint), "pump.fun");
    h += '<span class="spacer"></span><button type="button" class="btn btn-ghost btn-sm" data-deep="' + esc(v.mint) + '">Run Deep Scan</button>';
    h += '<button type="button" class="link-btn" data-report="' + esc(v.mint) + '">Report</button></div>';
    return h;
  }

  // ---------- On-Chain Proof & Receipts ----------
  function proofHtml(v, pf) {
    if (!pf) return "";
    var st = v.status || "UNKNOWN";
    var h = '<section class="proof" aria-label="On-chain proof and receipts"><div class="proof-head"><p class="r-label">On-chain proof &amp; receipts</p><span class="proof-src">Every link opens Solscan · cached TrapWire records, 0 extra RPC</span></div>';
    if (pf.plainSummary) h += '<p class="proof-sum">' + esc(pf.plainSummary) + "</p>";

    var rows = "";
    function prow(k, inner) { rows += '<div class="proof-row"><span class="pk">' + esc(k) + '</span><span class="pv">' + inner + "</span></div>"; }
    prow("Mint", '<a target="_blank" rel="noopener" href="' + esc(pf.mint.solscanUrl) + '" title="' + esc(v.mint) + '">' + mid(v.mint) + ARR + "</a>" + copyBtn(v.mint, "Copy mint"));
    if (pf.createTx) prow("Creation tx", '<a target="_blank" rel="noopener" href="' + esc(pf.createTx.solscanUrl) + '" title="' + esc(pf.createTx.signature) + '">' + esc(pf.createTx.signature.slice(0, 8) + "…" + pf.createTx.signature.slice(-6)) + ARR + "</a>" + (pf.createTx.slot ? '<span class="muted">slot ' + esc(pf.createTx.slot) + "</span>" : "") + copyBtn(pf.createTx.signature, "Copy creation tx"));
    if (pf.devWallet) {
      var dw = pf.devWallet;
      prow(v.scanMode === "universal" ? "Deployer" : "Dev wallet", '<a target="_blank" rel="noopener" href="' + esc(dw.solscanUrl) + '" title="' + esc(dw.address) + '">' + mid(dw.address) + ARR + "</a>" + copyBtn(dw.address, "Copy dev wallet") +
        (dw.flaggedMints && dw.flaggedMints.length > 1 ? '<span class="pbadge">' + esc(dw.flaggedMints.length) + " flagged launches</span>" : dw.flagged ? '<span class="pbadge">on Dirty Dev watchlist</span>' : ""));
    }
    if (pf.devFunder) {
      var df = pf.devFunder;
      prow(v.scanMode === "universal" ? "Deployer funder" : "Dev funder", '<a target="_blank" rel="noopener" href="' + esc(df.solscanUrl) + '" title="' + esc(df.address) + '">' + mid(df.address) + ARR + "</a>" + copyBtn(df.address, "Copy funder wallet") +
        (df.flagged ? '<span class="pbadge">watchlisted funder · ' + esc(df.offenseCount) + " flagged launch" + (df.offenseCount === 1 ? "" : "es") + "</span>" : "") +
        (df.linkedDevCount > 1 ? '<span class="muted">' + esc(df.linkedDevCount) + " linked devs</span>" : ""));
    }
    h += '<div class="proof-rows">' + rows + "</div>";

    if (pf.signals && pf.signals.length) {
      h += '<p class="proof-sub">What the signals mean on-chain</p><ul class="proof-sigs">' + pf.signals.map(function (sg) {
        return '<li><span class="rtag">' + esc(sg.label || flagLabel(sg.code)) + "</span><span>" + esc(sg.text) + "</span></li>";
      }).join("") + "</ul>";
    }

    var bw = pf.bundleWallets || [];
    if (bw.length) {
      var fromBundle = bw[0].source === "bundle";
      h += '<p class="proof-sub">' + (fromBundle ? "Slot 0/+1 buyers" : "Launch-window wallets traced") + (pf.bundle && pf.bundle.nonDevBuyers ? ' <span class="muted">(' + esc(pf.bundle.nonDevBuyers) + " non-dev · " + esc(pctOf(pf.bundle.nonDevPct)) + " of supply)</span>" : "") + "</p>";
      h += '<div class="proof-chips">' + bw.map(function (b) {
        return '<a class="pchip" target="_blank" rel="noopener" href="' + esc(b.solscanUrl) + '" title="' + esc(b.address) + (b.funder ? " · funded by " + esc(b.funder) : "") + '">' + short(b.address) + (b.sharePct != null ? '<b>' + esc(pctOf(b.sharePct)) + "</b>" : "") + ARR + "</a>";
      }).join("") + "</div>";
    }

    var dw2 = pf.devWallet;
    if (dw2 && dw2.flaggedMints && dw2.flaggedMints.length > 1) {
      var list = dw2.flaggedMints;
      h += '<p class="proof-sub">Flagged launches by the same dev <span class="muted">(' + esc(list.length) + ')</span></p><div class="proof-priors">';
      h += list.map(function (p) {
        return '<div class="prior' + (p.current ? " cur" : "") + '"><span class="vdot ' + esc(p.status || scoreStatus(p.trapScore)) + '"></span>' +
          '<a class="psym" href="' + esc(twLink(p.mint)) + '" data-scan="' + esc(p.mint) + '" title="Open ' + esc(p.mint) + ' on TrapWire">' + sym(p.symbol) + "</a>" +
          '<span class="pmint" title="' + esc(p.mint) + '">' + short(p.mint) + "</span>" +
          (p.trapScore != null ? '<span class="pscore">' + esc(p.trapScore) + "/100</span>" : "") +
          (p.current ? '<span class="pcur">this token</span>' : "") +
          '<span class="plinks"><a href="' + esc(twLink(p.mint)) + '" data-scan="' + esc(p.mint) + '">TrapWire</a><a target="_blank" rel="noopener" href="' + esc(p.solscanUrl) + '">Solscan ' + ARR + "</a>" +
          (p.createTxUrl ? '<a target="_blank" rel="noopener" href="' + esc(p.createTxUrl) + '" title="Creation tx">create tx ' + ARR + "</a>" : "") + "</span></div>";
      }).join("");
      h += "</div>";
    }
    return h + "</section>";
  }

  function liveScanText(ls) {
    if (ls.ran) return (ls.rescanned ? "fresh re-scan done in " : "done in ") + (ls.latencyMs / 1000).toFixed(1) + "s" + (ls.partial ? " (partial: some RPC calls were throttled)" : "");
    return ls.reason || ls.error || "not run";
  }
  function cooldownText(sec) { sec = Math.max(0, Math.round(Number(sec) || 0)); var m = Math.floor(sec / 60), s = sec % 60; return m > 0 ? m + "m" + (s ? " " + s + "s" : "") : s + "s"; }
  function liveScanBanner(v, requested) {
    var ls = v.liveScan;
    if (v.cached && Number(v.rescanCooldownSec) > 0) return '<div class="scan-note ok-note">Freshly scanned — cached result shown, next live rescan in ' + esc(cooldownText(v.rescanCooldownSec)) + " (no RPC credits used).</div>";
    if (!requested) return "";
    if (!ls) return '<div class="scan-note warn-note">Live deep scan did not report a result. Showing the latest stored TrapWire verdict.</div>';
    if (ls.ran) return '<div class="scan-note ok-note">Live deep scan ' + esc(liveScanText(ls)) + " - verdict refreshed from Solana.</div>";
    if (ls.cooldown) return '<div class="scan-note ok-note">' + esc(ls.reason) + ". Showing that fresh result.</div>";
    return '<div class="scan-note warn-note">Live deep scan didn\'t complete: ' + esc(ls.error || ls.reason || "unknown error") + ". Showing the latest stored TrapWire verdict.</div>";
  }

  function setResultClass(box, st) { box.className = "result" + (box.id === "reportResult" ? " compact" : "") + (st ? " v-" + st : ""); }

  function showCheck(mint, scan) {
    var box = $("checkResult"), btn = $("scanBtn");
    box.hidden = false; setResultClass(box, null);
    box.setAttribute("aria-busy", "true");
    box.innerHTML = '<div class="loading"><span class="spinner"></span>' + (scan ? "Scanning on-chain… running a fresh live deep scan on Solana (a few seconds)" : "Scanning on-chain receipts…") + "</div>";
    btn.disabled = true;
    Array.prototype.forEach.call(document.querySelectorAll("[data-deep]"), function (b) { b.disabled = true; });
    return api("./api/check/" + encodeURIComponent(mint) + (scan ? "?scan=1&force=1" : "")).then(function (r) {
      btn.disabled = false; box.removeAttribute("aria-busy");
      if (r.status === 429 && r.body && (r.body.error === "rate_limited" || r.body.error === "daily_cap_reached")) {
        var v = r.body.verdict;
        var note = '<div class="scan-note muted-note">' + esc(r.body.message || "Live deep scans are paused for now. Cached lookups remain available.") + (v && v.scanned ? " Showing the latest stored TrapWire verdict." : "") + "</div>";
        if (v && v.mint) { setResultClass(box, v.status || "UNKNOWN"); box.innerHTML = note + verdictHtml(v); }
        else { setResultClass(box, null); box.innerHTML = note; }
        return;
      }
      if (r.status !== 200) { box.innerHTML = '<div class="msg err">' + esc(r.body.error || ("Scan failed: HTTP " + r.status)) + "</div>"; return; }
      setResultClass(box, r.body.status || "UNKNOWN");
      box.innerHTML = liveScanBanner(r.body, scan) + verdictHtml(r.body);
    }).catch(function (e) { btn.disabled = false; box.removeAttribute("aria-busy"); box.innerHTML = '<div class="msg err">Network error: ' + esc(e.message) + "</div>"; });
  }

  function runScan(raw, scan) {
    var mint = extractMint(raw), box = $("checkResult"), form = $("checkForm");
    if (!B58.test(mint)) {
      box.hidden = false; setResultClass(box, null); form.classList.add("invalid");
      box.innerHTML = '<div class="msg err">That doesn\'t look like a Solana address. Paste a base58 contract address (32–44 characters).</div>';
      return;
    }
    form.classList.remove("invalid");
    $("checkMint").value = mint;
    syncAux();
    showCheck(mint, !!scan);
  }

  // Primary "Scan CA" button runs a live deep scan (server guardrails decide whether it hits RPC or serves the 15-min cache).
  $("checkForm").addEventListener("submit", function (e) { e.preventDefault(); runScan($("checkMint").value, true); });

  // Paste / clear toggle
  var aux = $("pasteBtn");
  function syncAux() { aux.textContent = $("checkMint").value ? "Clear" : "Paste"; }
  $("checkMint").addEventListener("input", function () { syncAux(); $("checkForm").classList.remove("invalid"); });
  aux.addEventListener("click", function () {
    if ($("checkMint").value) { $("checkMint").value = ""; syncAux(); $("checkForm").classList.remove("invalid"); $("checkMint").focus(); return; }
    if (navigator.clipboard && navigator.clipboard.readText) {
      navigator.clipboard.readText().then(function (t) { if (t) { $("checkMint").value = t.trim(); syncAux(); } $("checkMint").focus(); }, function () { $("checkMint").focus(); toast("Paste with ⌘/Ctrl+V"); });
    } else { $("checkMint").focus(); toast("Paste with ⌘/Ctrl+V"); }
  });
  syncAux();

  document.addEventListener("click", function (e) {
    var t = e.target && e.target.closest ? e.target.closest("[data-copy],[data-deep],[data-report],[data-scan],[data-example]") : null;
    if (!t) return;
    if (t.dataset.copy) { copyText(t.dataset.copy, t); return; }
    if (t.dataset.deep) { $("checkMint").value = t.dataset.deep; showCheck(t.dataset.deep, true); $("checker").scrollIntoView({ behavior: "smooth", block: "start" }); return; }
    if (t.dataset.scan || t.dataset.example) { if (t.tagName === "A") e.preventDefault(); var m = t.dataset.scan || t.dataset.example; runScan(m, false); try { history.replaceState(null, "", twLink(m)); } catch (e3) {} $("checker").scrollIntoView({ behavior: "smooth", block: "start" }); return; }
    if (t.dataset.report) { $("rMint").value = t.dataset.report; $("report").scrollIntoView({ behavior: "smooth" }); $("rNote").focus({ preventScroll: true }); }
  });

  // ---------- Telemetry + example chips ----------
  function renderStats(s) {
    Array.prototype.forEach.call(document.querySelectorAll("[data-stat]"), function (el) { el.textContent = num(s[el.dataset.stat]); });
  }
  function renderExamples(alerts) {
    var seen = {}, picks = [];
    (alerts || []).slice().sort(function (a, b) { return (b.trapScore || 0) - (a.trapScore || 0); }).forEach(function (a) {
      var key = String(a.symbol || a.mint).toLowerCase();
      if (seen[key] || picks.length >= 3 || !a.mint) return;
      seen[key] = 1; picks.push(a);
    });
    if (!picks.length) return;
    $("exampleChips").innerHTML = picks.map(function (a) {
      return '<button type="button" class="chip" data-example="' + esc(a.mint) + '" title="' + esc(a.mint) + '"><span class="vdot ' + scoreStatus(a.trapScore) + '"></span><b>' + sym(a.symbol) + '</b><span class="chip-s">' + esc(a.trapScore) + "</span></button>";
    }).join("");
    $("examples").hidden = false;
  }

  // ---------- Threat feed ----------
  var tab = "alerts", data = null, filter = "";
  function match(q) { var args = Array.prototype.slice.call(arguments, 1); if (!q) return true; return args.some(function (x) { if (Array.isArray(x)) x = x.map(function (f) { return typeof f === "string" ? f : (f.text || "") + " " + (f.code || ""); }).join(" "); return x != null && String(x).toLowerCase().indexOf(q) !== -1; }); }

  function renderTab() {
    var el = $("tabBody");
    if (!data) return;
    var q = filter.trim().toLowerCase(), h = "", rows;
    if (tab === "alerts") {
      rows = (data.recentAlerts || []).filter(function (a) { return match(q, a.symbol, a.name, a.mint, a.flags, a.trigger); });
      h = rows.map(function (a) {
        var st = alertStatus(a);
        return '<div class="row-item">' + verdictPill(st) +
          '<div class="tok"><div class="tok-sym"><a target="_blank" rel="noopener" href="https://pump.fun/coin/' + encodeURIComponent(a.mint) + '">' + sym(a.symbol) + "</a>" + (a.name && String(a.name).toLowerCase() !== String(a.symbol || "").toLowerCase() ? '<span class="nm">' + esc(a.name) + "</span>" : "") + "</div>" + mintLine(a.mint) + "</div>" +
          scoreCell(a.trapScore, st) + '<div class="flags-cell">' + flagTags(a.flags) + '</div><div class="when">' + esc(ago(a.createdAt)) + "</div></div>";
      }).join("");
    } else if (tab === "devs") {
      rows = (data.flaggedDevs || []).filter(function (dv) { return match(q, dv.wallet, dv.lastMint, dv.lastSymbol, dv.reasons); });
      h = rows.map(function (dv) {
        var n = dv.offenseCount || 0;
        return '<div class="row-item">' + verdictPill("TRAP", n + " BUST" + (n === 1 ? "" : "S")) +
          '<div class="tok"><div class="tok-sym"><a class="mono wlink" target="_blank" rel="noopener" href="' + solAcct(dv.wallet) + '" title="' + esc(dv.wallet) + ' — dev wallet on Solscan">' + mid(dv.wallet) + ARR + "</a></div>" + '<div class="mint-line"><a class="m" style="font-family:var(--mono);font-size:12px;color:var(--mut)" target="_blank" rel="noopener" href="' + solAcct(dv.wallet) + '">dev wallet ↗</a>' + copyBtn(dv.wallet, "Copy dev wallet") + (dv.lastMint ? '<a class="m" style="font-family:var(--mono);font-size:12px;color:var(--mut)" href="' + esc(twLink(dv.lastMint)) + '" data-scan="' + esc(dv.lastMint) + '" title="' + esc(dv.lastMint) + '">last ' + sym(dv.lastSymbol) + " · TrapWire</a>" : "") + "</div></div>" +
          '<div class="score-cell"><div class="bar TRAP"><i style="width:' + Math.min(100, n * 8.34) + '%"></i></div><span class="n">' + esc(n) + "</span></div>" +
          '<div class="flags-cell">' + flagTags(dv.reasons) + (dv.lastMint ? '<span class="ftag v" title="' + esc(dv.lastMint) + '">last ' + sym(dv.lastSymbol) + "</span>" : "") + '</div><div class="when">' + esc(ago(dv.lastSeen)) + "</div></div>";
      }).join("");
    } else if (tab === "funders") {
      rows = (data.repeatFunders || []).filter(function (f) { return match(q, f.wallet, f.lastMint, (f.linkedDevs || []).join(" ")); });
      h = rows.map(function (f) {
        var n = f.offenseCount || 0, devs = f.linkedDevs || [];
        return '<div class="row-item">' + verdictPill(n >= 2 ? "TRAP" : "CAUTION", n + " BUST" + (n === 1 ? "" : "S")) +
          '<div class="tok"><div class="tok-sym"><a class="mono wlink" target="_blank" rel="noopener" href="' + solAcct(f.wallet) + '" title="' + esc(f.wallet) + ' — funder wallet on Solscan">' + mid(f.wallet) + ARR + "</a></div>" + '<div class="mint-line"><a style="font-family:var(--mono);font-size:12px;color:var(--mut)" target="_blank" rel="noopener" href="' + solAcct(f.wallet) + '">funder wallet ↗</a>' + copyBtn(f.wallet, "Copy funder wallet") + (f.lastMint ? '<a style="font-family:var(--mono);font-size:12px;color:var(--mut)" href="' + esc(twLink(f.lastMint)) + '" data-scan="' + esc(f.lastMint) + '" title="' + esc(f.lastMint) + '">last mint · TrapWire</a>' : "") + "</div></div>" +
          '<div class="score-cell"><div class="bar ' + (n >= 2 ? "TRAP" : "CAUTION") + '"><i style="width:' + Math.min(100, n * 20) + '%"></i></div><span class="n">' + esc(n) + "</span></div>" +
          '<div class="flags-cell"><div class="devs-line"><span>' + devs.length + " linked dev" + (devs.length === 1 ? "" : "s") + ":</span>" + (devs.slice(0, 3).map(acctLink).join(", ") || "—") + (devs.length > 3 ? " +" + (devs.length - 3) : "") + "</div></div>" +
          '<div class="when">' + esc(ago(f.lastSeen)) + "</div></div>";
      }).join("");
    } else {
      rows = (data.communityReports || []).filter(function (r) { return match(q, r.mint, r.reason, r.note, r.symbol); });
      h = rows.map(function (r) {
        var st = r.verified ? "TRAP" : "UNKNOWN";
        return '<div class="row-item">' + verdictPill(r.verified ? "CLEAN" : "UNKNOWN", r.verified ? "VERIFIED" : "PENDING") +
          '<div class="tok"><div class="tok-sym"><a target="_blank" rel="noopener" href="https://pump.fun/coin/' + encodeURIComponent(r.mint) + '">' + (r.symbol ? sym(r.symbol) : short(r.mint)) + '</a><span class="nm">' + esc(r.reason || "") + "</span></div>" + mintLine(r.mint) + "</div>" +
          scoreCell(r.trapScore, scoreStatus(r.trapScore)) + '<div class="flags-cell">' + (r.note ? '<span class="ftag" title="' + esc(r.note) + '">' + esc(r.note) + "</span>" : '<span class="muted" style="font-size:12px">—</span>') + '</div><div class="when">' + esc(ago(r.createdAt)) + "</div></div>";
      }).join("");
    }
    if (!h) {
      var emptyMsg = q ? "No matches for “" + esc(filter.trim()) + "”." : (tab === "reports" ? "No community reports yet. Be the first to report a rugger." : "Nothing here yet.");
      h = '<p class="empty">' + emptyMsg + "</p>";
    }
    el.innerHTML = h;
  }

  function renderCounts() {
    var c = { alerts: (data.recentAlerts || []).length, devs: (data.flaggedDevs || []).length, funders: (data.repeatFunders || []).length, reports: (data.communityReports || []).length };
    Array.prototype.forEach.call(document.querySelectorAll("[data-count]"), function (el) { el.textContent = c[el.dataset.count]; });
    if (data.generatedAt) $("feedMeta").textContent = "updated " + ago(data.generatedAt);
  }

  var examplesDone = false;
  function loadWatchlist() {
    return api("./api/watchlist?limit=100").then(function (r) {
      if (r.status !== 200) return;
      data = r.body; renderStats(data.summary || {}); renderCounts(); renderTab();
      if (!examplesDone) { renderExamples(data.recentAlerts); examplesDone = true; }
    }).catch(function () { if (!data) $("tabBody").innerHTML = '<p class="empty">Feed unavailable right now. Retrying…</p>'; });
  }

  Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (b) {
    b.addEventListener("click", function () {
      Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (x) { x.classList.remove("active"); x.setAttribute("aria-selected", "false"); });
      b.classList.add("active"); b.setAttribute("aria-selected", "true"); tab = b.dataset.tab; $("tabBody").scrollTop = 0; renderTab();
    });
  });
  $("feedFilter").addEventListener("input", function (e) { filter = e.target.value; renderTab(); });

  // ---------- Report form ----------
  $("rMint").addEventListener("input", function () { $("rMint").classList.remove("bad"); $("rMintErr").hidden = true; });
  $("reportForm").addEventListener("submit", function (e) {
    e.preventDefault();
    var out = $("reportResult"), btn = e.target.querySelector("button[type=submit]"), err = $("rMintErr");
    var mint = extractMint($("rMint").value);
    if (!B58.test(mint)) {
      $("rMint").classList.add("bad"); err.hidden = false;
      err.textContent = $("rMint").value.trim() ? "That doesn't look like a Solana address (base58, 32–44 characters)." : "Paste the mint address of the token that rugged you.";
      $("rMint").focus(); return;
    }
    var ev = $("rEvidence").value.trim();
    if (ev && !/^https?:\/\/\S+$/i.test(ev)) { out.hidden = false; setResultClass(out, null); out.innerHTML = '<div class="msg err">Proof link must start with http:// or https://.</div>'; $("rEvidence").focus(); return; }
    out.hidden = false; setResultClass(out, null);
    btn.disabled = true; out.innerHTML = '<div class="loading"><span class="spinner"></span>Submitting and verifying on-chain…</div>';
    api("./api/report", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mint: mint, reason: $("rReason").value, note: $("rNote").value || undefined, evidenceUrl: ev || undefined }) })
      .then(function (r) {
        btn.disabled = false;
        if (r.status !== 201) { out.innerHTML = '<div class="msg err">' + esc(r.body.error || ("Error " + r.status)) + "</div>"; return; }
        var rep = r.body.report;
        setResultClass(out, rep.verified ? "CLEAN" : "UNKNOWN");
        out.innerHTML = '<div class="r-head">' + verdictPill(rep.verified ? "CLEAN" : "UNKNOWN", rep.verified ? "VERIFIED" : "UNVERIFIED") + "<b>Report #" + esc(rep.id) + " saved</b></div>" +
          '<div class="muted" style="margin:6px 0 4px;font-size:13.5px">' + esc(r.body.verification) + "</div>" + verdictHtml(r.body.verdict);
        $("rNote").value = ""; $("rEvidence").value = "";
        loadWatchlist();
      }).catch(function (e2) { btn.disabled = false; out.innerHTML = '<div class="msg err">Network error: ' + esc(e2.message) + "</div>"; });
  });

  // Deep-link: /trapwire/?mint=<ca>
  var q = new URLSearchParams(location.search).get("mint");
  if (q) { $("checkMint").value = q; syncAux(); if (B58.test(extractMint(q))) showCheck(extractMint(q), false); }

  loadWatchlist();
  setInterval(loadWatchlist, 30000);
})();
