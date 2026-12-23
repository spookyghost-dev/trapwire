// TrapWire by Spookyghost — content script for pump.fun + DexScreener (v0.2.1). Read-only; never touches wallets.
// 1) Token pages: collapsible bottom-right floating pill (never covers site headers).
// 2) Feed/list pages: inline TRAP / WARN / CLEAN badges from the cached flags index (0 RPC).
(function () {
  "use strict";
  if (window.__trapwireLoaded) return;
  window.__trapwireLoaded = true;

  var B58 = "[1-9A-HJ-NP-Za-km-z]{32,44}";
  var B58_G = new RegExp(B58, "g");
  var HUB = "https://spookyghost.dev/trapwire";
  var QUOTES = { So11111111111111111111111111111111111111112: 1, EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 1, Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: 1 };
  var IS_DEX = /(^|\.)dexscreener\.com$/.test(location.hostname);
  var IS_PUMP = /(^|\.)pump\.fun$/.test(location.hostname);

  var currentMint = null;
  var reqSeq = 0;
  var pairCache = {};
  var expanded = false;
  var pillState = { mint: null, state: "LOADING", v: null, note: "", hub: HUB, scanning: false };
  var hidden = {}; // mint -> dismissed with ×
  var flags = {};  // mint -> {status, score, symbol, flag}
  var flagsLoaded = false;

  function isAddr(s) { return new RegExp("^" + B58 + "$").test(s || ""); }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function store(area) { try { return chrome.storage && chrome.storage[area]; } catch (e) { return null; } }
  function send(msg) {
    return new Promise(function (resolve) {
      try {
        chrome.runtime.sendMessage(msg, function (resp) {
          if (chrome.runtime.lastError) return resolve({ ok: false, error: chrome.runtime.lastError.message });
          resolve(resp || { ok: false, error: "no response" });
        });
      } catch (e) { resolve({ ok: false, error: String((e && e.message) || e) }); }
    });
  }
  function check(mint, scan) { return send({ type: "trapwire:check", mint: mint, scan: !!scan, force: !!scan }); }
  function label(st) { return st === "CAUTION" ? "WARN" : st; }

  // ---------------- token-page mint detection ----------------
  function dexDomMints() {
    var out = [];
    function push(m) { if (m && isAddr(m) && out.indexOf(m) < 0) out.push(m); }
    var imgs = document.querySelectorAll('img[src*="/tokens/solana/"]');
    for (var i = 0; i < imgs.length; i++) {
      var m = (imgs[i].getAttribute("src") || "").match(new RegExp("/tokens/solana/(" + B58 + ")"));
      if (m) push(m[1]);
    }
    var links = document.querySelectorAll('a[href*="solscan.io/token/"], a[href*="pump.fun/coin/"], a[href*="pump.fun/"]');
    for (var j = 0; j < links.length; j++) {
      var h = links[j].getAttribute("href") || "";
      var mm = h.match(new RegExp("(?:solscan\\.io/token/|pump\\.fun/(?:coin/)?)(" + B58 + ")"));
      if (mm) push(mm[1]);
    }
    return out;
  }

  function mintFromUrl() {
    var path = location.pathname, m;
    if (IS_PUMP) {
      m = path.match(new RegExp("^/coin/(" + B58 + ")"));
      return Promise.resolve(m ? m[1] : null);
    }
    if (IS_DEX) {
      m = path.match(new RegExp("^/solana/(" + B58 + ")/?$", "i"));
      if (!m) return Promise.resolve(null);
      return resolveDex(m[1]);
    }
    return Promise.resolve(null);
  }

  // DexScreener token URLs usually hold the PAIR address. Prefer the mint shown on the page
  // (token icon CDN URL / solscan / pump.fun links); fall back to the public DexScreener API.
  function resolveDex(addr) {
    var dom = dexDomMints();
    if (dom.indexOf(addr) >= 0) return Promise.resolve(addr); // URL already is the mint
    var nonQuote = dom.filter(function (x) { return !QUOTES[x]; });
    if (nonQuote.length) { pairCache[addr] = nonQuote[0]; return Promise.resolve(nonQuote[0]); }
    if (pairCache[addr]) return Promise.resolve(pairCache[addr]);
    return fetch("https://api.dexscreener.com/latest/dex/pairs/solana/" + addr)
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        var p = j && ((j.pairs && j.pairs[0]) || j.pair);
        if (p && p.baseToken && p.baseToken.address) { pairCache[addr] = p.baseToken.address; return p.baseToken.address; }
        pairCache[addr] = addr; // not a known pair: treat the address as the mint
        return addr;
      })
      .catch(function () { return addr; });
  }

  // ---------------- floating pill ----------------
  function pillRoot() {
    var r = document.getElementById("trapwire-pill");
    if (r) return r;
    r = document.createElement("div");
    r.id = "trapwire-pill";
    r.setAttribute("data-trapwire", "pill");
    (document.body || document.documentElement).appendChild(r);
    r.addEventListener("click", onPillClick);
    return r;
  }
  function removePill() { var r = document.getElementById("trapwire-pill"); if (r) r.remove(); }

  function onPillClick(e) {
    var t = e.target && e.target.closest ? e.target.closest("[data-tw]") : null;
    if (!t) return;
    var a = t.getAttribute("data-tw");
    if (a === "radar" || a === "report") return; // normal link navigation
    e.preventDefault(); e.stopPropagation();
    if (a === "toggle") setExpanded(!expanded);
    else if (a === "collapse") setExpanded(false);
    else if (a === "hide") { if (pillState.mint) hidden[pillState.mint] = true; removePill(); }
    else if (a === "scan") { pillState.scanning = true; renderPill(); runCheck(pillState.mint, true); }
  }

  function setExpanded(v) {
    expanded = !!v;
    var s = store("local"); if (s) try { s.set({ pillExpanded: expanded }); } catch (e) {}
    renderPill();
  }

  function renderPill() {
    var mint = pillState.mint;
    if (!mint || hidden[mint]) { removePill(); return; }
    var root = pillRoot();
    var st = pillState.state, v = pillState.v;
    var lab = { TRAP: "TRAP", CAUTION: "WARN", CLEAN: "CLEAN", UNKNOWN: "UNSCANNED", LOADING: "CHECKING", ERROR: "OFFLINE" }[st] || st;
    var score = v && v.trapScore != null ? " " + esc(v.trapScore) : "";
    root.className = "tw-" + st + (expanded ? " tw-open" : "");
    var h = "";
    if (expanded) {
      h += '<div class="tw-card" role="dialog" aria-label="TrapWire verdict">';
      h += '<div class="tw-card-head"><span class="tw-brand">🪤 TrapWire</span><span class="tw-tag">' + lab + score + "</span>" +
        '<span class="tw-spacer"></span><button class="tw-icon" data-tw="collapse" title="Minimize" aria-label="Minimize TrapWire">−</button>' +
        '<button class="tw-icon" data-tw="hide" title="Hide for this token" aria-label="Hide TrapWire for this token">×</button></div>';
      if (v) h += '<div class="tw-sym">$' + esc(v.symbol || "?") + (v.trapScore != null ? ' <span class="tw-dim">· trap score ' + esc(v.trapScore) + "/100</span>" : "") + "</div>";
      h += '<div class="tw-mint" title="' + esc(mint) + '">' + esc(mint.slice(0, 6) + "…" + mint.slice(-6)) + "</div>";
      if (st === "LOADING") h += '<div class="tw-note">Checking TrapWire…</div>';
      else if (!v) h += '<div class="tw-note">' + esc(pillState.note || "TrapWire API unreachable.") + "</div>";
      else {
        var fl = v.flags || [];
        if (fl.length) h += '<ul class="tw-flags">' + fl.slice(0, 5).map(function (f) { return "<li>" + esc(f.text || f.code) + "</li>"; }).join("") + "</ul>";
        else if (st === "CLEAN") h += '<div class="tw-note">No traps flagged by TrapWire.</div>';
        else if (st === "UNKNOWN") h += '<div class="tw-note">Not scanned by TrapWire yet. Run a deep scan for on-chain receipts.</div>';
        var pos = v.positives || [];
        if (st === "CLEAN" && pos.length) h += '<ul class="tw-pos">' + pos.slice(0, 3).map(function (f) { return "<li>✓ " + esc(f.text || f.code) + "</li>"; }).join("") + "</ul>";
        if (v.devWallet || v.devFunder) {
          h += '<div class="tw-trail">';
          if (v.devWallet) h += "<div><span class=\"tw-dim\">Dev</span> " + esc(String(v.devWallet).slice(0, 4) + "…" + String(v.devWallet).slice(-4)) + "</div>";
          if (v.devFunder) h += "<div><span class=\"tw-dim\">Funder</span> " + esc(String(v.devFunder).slice(0, 4) + "…" + String(v.devFunder).slice(-4)) + "</div>";
          h += "</div>";
        }
        var cr = v.communityReports;
        if (cr && cr.total) h += '<div class="tw-note">Community reports: ' + esc(cr.total) + " (" + esc(cr.verified || 0) + " verified)</div>";
      }
      if (pillState.note && v) h += '<div class="tw-note tw-dim">' + esc(pillState.note) + "</div>";
      h += '<div class="tw-actions"><button class="tw-btn" data-tw="scan"' + (pillState.scanning ? " disabled" : "") + ">" + (pillState.scanning ? "Scanning…" : "Run Deep Scan") + "</button>" +
        '<a class="tw-btn tw-ghost" data-tw="radar" target="_blank" rel="noopener" href="' + esc(pillState.hub) + "/?mint=" + encodeURIComponent(mint) + '">Full Radar ↗</a></div>';
      h += "</div>";
    }
    h += '<button class="tw-pill" data-tw="toggle" aria-expanded="' + (expanded ? "true" : "false") + '" title="TrapWire' + (v && v.symbol ? ": $" + esc(v.symbol) : "") + ' — click to ' + (expanded ? "collapse" : "expand") + '">' +
      '<span class="tw-dot"></span><span class="tw-pill-brand">TrapWire</span><span class="tw-pill-verdict">' + lab + score + "</span>" +
      '<span class="tw-caret">' + (expanded ? "▾" : "▴") + "</span></button>";
    root.innerHTML = h;
  }

  function runCheck(mint, scan) {
    var seq = ++reqSeq;
    if (!scan) { pillState = { mint: mint, state: "LOADING", v: null, note: "", hub: HUB, scanning: false }; renderPill(); }
    check(mint, scan).then(function (resp) {
      if (seq !== reqSeq || mint !== currentMint) return;
      pillState.scanning = false;
      pillState.hub = (resp.apiBase || HUB).replace(/\/+$/, "");
      var b = resp.body || {};
      if ((!resp.ok && resp.status !== 429) || !b.status) {
        if (b.verdict && b.verdict.status) { pillState.v = b.verdict; pillState.state = b.verdict.status; pillState.note = b.message || ""; }
        else { pillState.v = null; pillState.state = "ERROR"; pillState.note = b.error || resp.error || "TrapWire API unreachable"; }
        renderPill(); return;
      }
      pillState.v = b; pillState.state = b.status; pillState.note = "";
      if (scan) {
        if (b.note) pillState.note = b.note;
        else if (b.liveScan && b.liveScan.ran) pillState.note = "Live deep scan complete.";
        else if (b.liveScan && b.liveScan.reason) pillState.note = b.liveScan.reason;
      }
      if (resp.status === 429) pillState.note = b.message || "Live-scan limit reached; showing cached verdict.";
      renderPill();
    });
  }

  function onUrlChange() {
    mintFromUrl().then(function (mint) {
      if (mint === currentMint) return;
      currentMint = mint;
      reqSeq++;
      if (!mint) { pillState.mint = null; removePill(); return; }
      runCheck(mint, false);
    });
    // DexScreener renders the token icon after load: if we resolved to the pair address itself, retry from the DOM.
    if (IS_DEX && currentMint) {
      var m = location.pathname.match(new RegExp("^/solana/(" + B58 + ")/?$", "i"));
      if (m && m[1] === currentMint && !pairCache["dom:" + m[1]]) {
        var dom = dexDomMints().filter(function (x) { return !QUOTES[x] && x !== m[1]; });
        if (dom.length) { pairCache["dom:" + m[1]] = 1; currentMint = null; onUrlChange(); }
      }
    }
  }

  // ---------------- inline feed badges ----------------
  function badgeHtml(mint, f) {
    var st = f.status, sc = f.score != null ? " " + f.score : "";
    var txt = st === "CLEAN" ? "✓ CLEAN" : "⚑ " + st + sc;
    var tip = "TrapWire: " + (f.flag || st) + " — click for full scan";
    return { cls: "tw-" + st, txt: txt, tip: tip };
  }

  function makeBadge(mint, f) {
    var b = badgeHtml(mint, f);
    var a = document.createElement("a");
    a.className = "trapwire-badge " + b.cls;
    a.href = HUB + "/?mint=" + encodeURIComponent(mint);
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.title = b.tip;
    a.textContent = b.txt;
    a.setAttribute("data-trapwire-badge", mint);
    var stop = function (e) { e.stopPropagation(); if (e.stopImmediatePropagation) e.stopImmediatePropagation(); };
    a.addEventListener("click", function (e) {
      e.stopPropagation(); e.preventDefault();
      window.open(a.href, "_blank", "noopener,noreferrer");
    });
    ["mousedown", "mouseup", "pointerdown", "pointerup", "touchstart"].forEach(function (ev) { a.addEventListener(ev, stop); });
    return a;
  }

  function rowMint(row) {
    var i, m;
    // 1) DexScreener token icon CDN: .../tokens/solana/<mint>.png
    var imgs = row.querySelectorAll('img[src*="/tokens/solana/"]');
    for (i = 0; i < imgs.length; i++) {
      m = (imgs[i].getAttribute("src") || "").match(new RegExp("/tokens/solana/(" + B58 + ")"));
      if (m && flags[m[1]]) return m[1];
    }
    // 2) links containing a mint: pump.fun/coin/<mint>, solscan token, birdeye, dexscreener token URLs
    var links = row.matches("a[href]") ? [row] : [];
    links = links.concat([].slice.call(row.querySelectorAll("a[href]")));
    for (i = 0; i < links.length; i++) {
      var href = links[i].getAttribute("href") || "";
      var found = href.match(B58_G) || [];
      for (var k = 0; k < found.length; k++) if (flags[found[k]]) return found[k];
    }
    // 3) data-* attributes holding a known mint
    var els = [row].concat([].slice.call(row.querySelectorAll("*"), 0, 60));
    for (i = 0; i < els.length; i++) {
      var attrs = els[i].attributes || [];
      for (var j = 0; j < attrs.length; j++) {
        if (attrs[j].name.indexOf("data-") !== 0 || attrs[j].name.indexOf("data-trapwire") === 0) continue;
        var vals = String(attrs[j].value || "").match(B58_G) || [];
        for (var q = 0; q < vals.length; q++) if (flags[vals[q]]) return vals[q];
      }
    }
    return null;
  }

  function clippedBox(el, stop) {
    // Walk up while the parent is a small icon wrapper (e.g. pump.fun 40px clipped avatar) so the badge
    // is never inserted inside an overflow-hidden image box.
    var cur = el;
    for (var i = 0; i < 4 && cur.parentNode && cur.parentNode !== stop && cur.parentNode.nodeType === 1; i++) {
      var par = cur.parentNode, r = par.getBoundingClientRect();
      var cs = getComputedStyle(par);
      var clipped = cs.overflow !== "visible" || (cs.clipPath && cs.clipPath !== "none");
      if ((r.width && r.width <= 72 && r.height <= 72) || (clipped && r.width && r.width <= 96)) cur = par; else break;
    }
    return cur;
  }

  function placeBadge(row, badge) {
    if (IS_DEX) {
      var sym = row.querySelector(".ds-dex-table-row-base-token-symbol");
      if (sym && sym.parentNode && !sym.closest(".trapwire-badge")) { sym.parentNode.insertBefore(badge, sym.nextSibling); return; }
      var col = row.querySelector(".ds-dex-table-row-col-token");
      if (col) {
        var s2 = col.querySelector("[class*='symbol' i]");
        if (s2 && s2.parentNode && s2 !== col) { s2.parentNode.insertBefore(badge, s2.nextSibling); return; }
        col.appendChild(badge); return;
      }
    }
    var target = row.querySelector(".ds-dex-table-row-base-token-symbol, [class*='token-symbol' i], [class*='symbol' i], [class*='coin-name' i], [class*='token-name' i], [class*='ticker' i]");
    if (target && target.parentNode && !target.closest(".trapwire-badge") && target !== row) {
      var t = clippedBox(target, row);
      t.parentNode.insertBefore(badge, t.nextSibling); return;
    }
    var img = row.querySelector('img[src*="/tokens/solana/"], img[src*="coin-image"], img');
    if (img) {
      var box = clippedBox(img, row);
      if (box.parentNode) { box.parentNode.insertBefore(badge, box.nextSibling); return; }
    }
    row.appendChild(badge);
  }

  function visible(el) {
    if (!el.getClientRects || !el.getClientRects().length) return false;
    var r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    if (r.right < 0 || r.bottom < 0) return false; // parked offscreen (pump.fun dormant chart frames)
    return true;
  }

  function feedRows() {
    var rows = [];
    if (IS_DEX) {
      var as = document.querySelectorAll('a[href^="/solana/"], a[href*="dexscreener.com/solana/"]');
      for (var i = 0; i < as.length; i++) {
        var a = as[i];
        // Only list rows (they contain the token icon / several cells), not tiny text links.
        if (a.querySelector("img") || a.children.length >= 3) rows.push(a);
      }
    }
    if (IS_PUMP) {
      var ps = document.querySelectorAll('a[href*="/coin/"]');
      for (var j = 0; j < ps.length; j++) {
        var p = ps[j];
        if (p.closest('[data-testid*="chart"]')) continue;
        var card = p.closest('[class*="card" i], article, li, tr');
        // A wrapper only counts as the card if it holds this one coin link.
        if (card && card.querySelectorAll('a[href*="/coin/"]').length > 1) card = p;
        card = card || p;
        if (rows.indexOf(card) < 0) rows.push(card);
      }
      // Non-anchor rows that carry the mint (e.g. table rows), but never page-level containers or chart frames.
      var divs = document.querySelectorAll('tr[data-mint], li[data-mint], [role="row"][data-mint]');
      for (var k = 0; k < divs.length; k++) if (rows.indexOf(divs[k]) < 0 && !divs[k].closest("#trapwire-pill") && !divs[k].closest('[data-testid*="chart"]')) rows.push(divs[k]);
    }
    return rows;
  }

  // ---------------- v0.2.1: DexScreener pair -> mint resolution (rows link to the LP pair, not the mint) ----------------
  var dexResolved = {};   // lower(pair) -> mint | null (null = DexScreener doesn't know this pair)
  var dexQueued = {};     // lower(pair) -> pair as it appears in the href
  var dexInflight = {};   // lower(pair) -> 1 while a resolve request is pending
  var dexRetryAt = {};    // lower(pair) -> timestamp before which we don't retry a failed lookup
  var dexTimer = 0;
  var DEX_MAX_ROWS = 60;
  // DexScreener lowercases row hrefs, so an "L" in the pair becomes "l" (not valid base58): accept both.
  var PAIRB58 = "[1-9A-HJ-NP-Za-km-zLl]{32,44}";

  function dexRowAddr(row) {
    var href = row.getAttribute && row.getAttribute("href") || "";
    var m = href.match(new RegExp("^(?:https?://(?:www\\.)?dexscreener\\.com)?/solana/(" + PAIRB58 + ")(?:[/?#]|$)"));
    return m ? m[1] : null;
  }
  function lookupMint(m) {
    if (!m) return null;
    if (flags[m]) return m;
    // case-insensitive fallback, returning the exact key stored in the flags index
    var low = m.toLowerCase();
    for (var k in flags) if (k.toLowerCase() === low) return k;
    return null;
  }
  function clearChecked(row) {
    row.removeAttribute("data-trapwire-checked");
    row.removeAttribute("data-trapwire-checked-addr");
  }
  function queueDexPair(addr) {
    var key = addr.toLowerCase();
    if (key in dexResolved || dexInflight[key]) return;
    if (dexRetryAt[key] && Date.now() < dexRetryAt[key]) return;
    dexQueued[key] = addr;
    if (!dexTimer) dexTimer = setTimeout(flushDexQueue, 250);
  }
  function flushDexQueue() {
    dexTimer = 0;
    var keys = Object.keys(dexQueued).slice(0, 90);
    if (!keys.length) return;
    var pairs = keys.map(function (k) { var a = dexQueued[k]; delete dexQueued[k]; dexInflight[k] = 1; return a; });
    send({ type: "TRAPWIRE_RESOLVE_DEX_PAIRS", pairs: pairs }).then(function (resp) {
      var map = (resp && resp.map) || {};
      var lower = {};
      for (var mk in map) lower[mk.toLowerCase()] = map[mk];
      for (var i = 0; i < pairs.length; i++) {
        var key = pairs[i].toLowerCase();
        delete dexInflight[key];
        if (resp && resp.ok && key in lower) dexResolved[key] = lower[key] || null;
        else dexRetryAt[key] = Date.now() + 60000; // failed lookup: retry later, don't spin
      }
      badgeFeeds();
      if (Object.keys(dexQueued).length && !dexTimer) dexTimer = setTimeout(flushDexQueue, 250);
    });
  }

  function badgeFeeds() {
    if (!flagsLoaded) return;
    var dexBudget = DEX_MAX_ROWS;
    // token pages: don't badge the page's own header; feeds/lists only. (Badging related lists on token pages is harmless, so allowed.)
    var rows = feedRows();
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      if (row.closest("#trapwire-pill")) continue;
      if (!visible(row)) continue;
      var existing = row.getAttribute("data-trapwire-badged");
      var mint = rowMint(row);
      var dexAddr = null;
      if (!mint && IS_DEX) {
        dexAddr = dexRowAddr(row);
        if (dexAddr) {
          var dkey = dexAddr.toLowerCase();
          var checkedAddr = row.getAttribute("data-trapwire-checked-addr");
          if (checkedAddr && checkedAddr !== dexAddr) clearChecked(row); // row recycled for another pair
          if (dkey in dexResolved) {
            mint = lookupMint(dexResolved[dkey]);
            if (!mint) {
              // resolved, but TrapWire has no verdict for this token: remember it so price ticks don't re-query.
              if (row.getAttribute("data-trapwire-checked-addr") !== dexAddr) {
                row.setAttribute("data-trapwire-checked", dexResolved[dkey] || dexAddr);
                row.setAttribute("data-trapwire-checked-addr", dexAddr);
              }
              if (existing) { var ob = row.querySelectorAll(".trapwire-badge"); for (var x = 0; x < ob.length; x++) ob[x].remove(); row.removeAttribute("data-trapwire-badged"); }
              continue;
            }
          } else {
            if (dexBudget > 0) { dexBudget--; queueDexPair(dexAddr); }
            continue;
          }
        }
      }
      if (existing) {
        if (mint === existing && row.querySelector('.trapwire-badge[data-trapwire-badge="' + existing + '"]')) continue;
        // row recycled by virtualized list for a different token, or badge was wiped by a re-render
        var olds = row.querySelectorAll(".trapwire-badge");
        for (var o = 0; o < olds.length; o++) olds[o].remove();
        row.removeAttribute("data-trapwire-badged");
      }
      if (!mint || !flags[mint]) continue;
      if (dexAddr) clearChecked(row);
      // guard against nested rows already badged for the same mint
      if (row.parentNode && row.parentNode.closest && row.parentNode.closest('[data-trapwire-badged="' + mint + '"]')) continue;
      if (row.querySelector('[data-trapwire-badged="' + mint + '"]')) continue;
      if (row.querySelector('.trapwire-badge[data-trapwire-badge="' + mint + '"]')) { row.setAttribute("data-trapwire-badged", mint); continue; }
      row.setAttribute("data-trapwire-badged", mint);
      placeBadge(row, makeBadge(mint, flags[mint]));
    }
  }

  function loadFlags() {
    return send({ type: "trapwire:flags" }).then(function (resp) {
      if (resp && resp.ok && resp.data && resp.data.mints) {
        flags = resp.data.mints; flagsLoaded = true;
        // flags refreshed: re-evaluate rows previously resolved without a verdict (a mint may be newly scanned).
        var ck = document.querySelectorAll("[data-trapwire-checked-addr]");
        for (var c = 0; c < ck.length; c++) clearChecked(ck[c]);
        if (resp.apiBase) HUB = String(resp.apiBase).replace(/\/+$/, "");
        badgeFeeds();
      }
    });
  }

  // ---------------- SPA + live DOM updates ----------------
  var lastHref = location.href;
  function fire() { if (location.href !== lastHref) { lastHref = location.href; onUrlChange(); } }
  ["pushState", "replaceState"].forEach(function (k) {
    var orig = history[k];
    history[k] = function () { var r = orig.apply(this, arguments); setTimeout(fire, 0); return r; };
  });
  window.addEventListener("popstate", function () { setTimeout(fire, 0); });

  var pending = false, domTimer = 0;
  function scheduleDom() {
    if (domTimer) return;
    domTimer = setTimeout(function () {
      domTimer = 0;
      fire();
      onUrlChange.recheck && onUrlChange.recheck();
      badgeFeeds();
    }, 300);
  }
  var mo = new MutationObserver(function (muts) {
    // ignore mutations that are only our own badge/pill inserts
    for (var i = 0; i < muts.length; i++) {
      var t = muts[i].target;
      if (t && t.closest && (t.closest("#trapwire-pill") )) continue;
      scheduleDom(); return;
    }
  });
  mo.observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener("pagehide", function () { mo.disconnect(); });

  // Dex icons can arrive late without changing the URL.
  var recheckTimer = setInterval(function () { if (IS_DEX) onUrlChange(); }, 2000);
  setTimeout(function () { clearInterval(recheckTimer); }, 30000);

  setInterval(loadFlags, 60000);

  var s = store("local");
  var start = s ? s.get({ pillExpanded: false }).then(function (o) { expanded = !!(o && o.pillExpanded); }).catch(function () {}) : Promise.resolve();
  start.then(function () { onUrlChange(); loadFlags(); });
})();
