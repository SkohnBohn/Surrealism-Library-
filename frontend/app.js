import * as pdfjsLib from "./vendor/pdfjs/pdf.mjs";
pdfjsLib.GlobalWorkerOptions.workerSrc = "./vendor/pdfjs/pdf.worker.mjs";

const queryInput = document.getElementById("query");
const tagFilter = document.getElementById("tagFilter");
const scanBtn = document.getElementById("scanBtn");
const scanBtnHome = document.getElementById("scanBtnHome");
const resultsEl = document.getElementById("results");
const prefixSearchToggle = document.getElementById("prefixSearchToggle");
const filenameOnlyToggle = document.getElementById("filenameOnlyToggle");
const showAllMatchesToggle = document.getElementById("showAllMatchesToggle");
const maxMatchesRow = document.getElementById("maxMatchesRow");
const maxMatchesSelect = document.getElementById("maxMatchesSelect");
const COLLAPSE_THRESHOLD = 5;

let debounceTimer = null;
let statusPollTimer = null;
let readStatusFilter = "";

const READ_LABELS = { unread: "Unread", partial: "Partial", read: "Read" };
const READ_ORDER = ["unread", "partial", "read"];

async function api(path, options) {
  const res = await fetch(path, options);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

function filenameStem(filename) {
  return filename.replace(/\.pdf$/i, "");
}

// Shortens "Autor (Jahr) Titel" to just "Autor (Jahr)" for compact tab labels;
// falls back to the full stem (CSS still ellipsizes) for anything that
// doesn't follow that convention.
function shortTabLabel(stem) {
  const m = stem.match(/^(.*?\(\d{4}[^)]*\))/);
  return m ? m[1] : stem;
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

// ---------- tab system (Übersicht, Suche, Bibliothek/OCR/Settings, PDF-Tabs) + Ctrl+Tab ----------
// Home and Suche are fixed, pinned to the top-left. Every other tab
// (Bibliothek, OCR, Sucheinstellungen, PDF tabs) is opened on demand and
// rendered in a separate, right-anchored group (see .tabs-dynamic in
// style.css), so newly opened tabs build up from the right edge instead of
// growing away from it.
const tabBarFixed = document.getElementById("tabBarFixed");
const tabBarDynamic = document.getElementById("tabBarDynamic");
const pdfViewsContainer = document.getElementById("pdfViewsContainer");
const ocrResultsEl = document.getElementById("ocrResults");
let tabs = [
  { id: "home", icon: "home", title: "Home", closable: false },
  { id: "search", icon: "search", title: "Search", closable: false },
];
let activeTabId = "home";

function tabButtonHtml(t) {
  // Icon-only tabs (Home/Suche) get symmetric padding so the icon sits dead
  // center — the regular asymmetric padding is tuned for a text label plus
  // an optional close "×" and visibly pushed the bare icon off-center.
  const iconOnly = t.icon && !t.closable;
  return `
    <button class="tab ${iconOnly ? "tab-icon-only" : ""} ${t.id === activeTabId ? "active" : ""}" data-tab-id="${t.id}" title="${escapeHtml(t.title || t.label || "")}">
      <span class="tab-label">${t.icon ? `<span class="tab-icon tab-icon-${t.icon}"></span>` : escapeHtml(t.label)}</span>
      ${t.closable ? `<span class="tab-close" data-close-tab="${t.id}">×</span>` : ""}
    </button>
  `;
}

function renderTabBar() {
  tabBarFixed.innerHTML = tabs.filter(t => !t.closable).map(tabButtonHtml).join("");
  tabBarDynamic.innerHTML = tabs.filter(t => t.closable).map(tabButtonHtml).join("");
}

function showView(id) {
  if (!tabs.find(t => t.id === id)) return;
  const appFindBar = document.getElementById("appFindBar");
  if (appFindBar && !appFindBar.hidden) toggleAppFindBar(false);
  activeTabId = id;
  document.querySelectorAll(".view").forEach(v => v.classList.toggle("active", v.id === `view-${id}`));
  renderTabBar();
  tintToggleBtn.hidden = !id.startsWith("pdf-");
  if (id === "home") refreshHome();
  if (id === "search") runSearch();
  if (id === "library") runLibrary();
  if (id === "ocr") runOcrTab();
  if (id === "settings") refreshSettings();
}

// Opens (or focuses, if already open) a tab backed by one of the static view
// sections in index.html (Bibliothek/OCR/Sucheinstellungen) — appended to the
// right of the fixed Home/Suche tabs, like a newly opened browser tab.
function openStaticTab(id, label) {
  if (!tabs.find(t => t.id === id)) {
    tabs.push({ id, label, closable: true });
  }
  showView(id);
}

function closeTab(tabId) {
  const idx = tabs.findIndex(t => t.id === tabId);
  if (idx === -1) return;
  const tab = tabs[idx];
  const wasActive = activeTabId === tabId;
  tabs.splice(idx, 1);
  if (tab.docId !== undefined) {
    document.getElementById(`view-${tabId}`)?.remove();
    const entry = openPdfDocs.get(tab.docId);
    if (entry?.observer) entry.observer.disconnect();
    if (entry?.zoomCommitTimer) clearTimeout(entry.zoomCommitTimer);
    if (entry?.pdf) entry.pdf.destroy();
    openPdfDocs.delete(tab.docId);
  }
  if (wasActive) {
    showView(tabs[Math.max(0, idx - 1)].id);
  } else {
    renderTabBar();
  }
}

function onTabBarClick(e) {
  const closeId = e.target.dataset.closeTab;
  if (closeId) {
    e.stopPropagation();
    closeTab(closeId);
    return;
  }
  const tabEl = e.target.closest("[data-tab-id]");
  if (tabEl) showView(tabEl.dataset.tabId);
}
tabBarFixed.addEventListener("click", onTabBarClick);
tabBarDynamic.addEventListener("click", onTabBarClick);

window.addEventListener("keydown", (e) => {
  if (!e.ctrlKey || e.key !== "Tab") return;
  e.preventDefault();
  const idx = tabs.findIndex(t => t.id === activeTabId);
  const delta = e.shiftKey ? -1 : 1;
  const nextIdx = (idx + delta + tabs.length) % tabs.length;
  showView(tabs[nextIdx].id);
});

// Cmd/Ctrl+F: the in-PDF find bar while a PDF tab is active, the generic
// whole-app find bar (below) everywhere else.
window.addEventListener("keydown", (e) => {
  const isPdf = activeTabId.startsWith("pdf-");
  const docId = isPdf ? activeTabId.slice(4) : null;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
    e.preventDefault();
    if (isPdf) toggleFindBar(docId, true);
    else toggleAppFindBar(true);
  } else if (e.key === "Escape") {
    if (isPdf) {
      const bar = document.getElementById(`pdf-find-${docId}`);
      if (bar && !bar.hidden) toggleFindBar(docId, false);
    } else {
      const bar = document.getElementById("appFindBar");
      if (bar && !bar.hidden) toggleAppFindBar(false);
    }
  }
});

document.body.addEventListener("click", (e) => {
  if (e.target.closest('[data-action="goto-library"]')) {
    openStaticTab("library", "Library");
  } else if (e.target.closest('[data-action="goto-ocr"]')) {
    openStaticTab("ocr", "OCR");
  } else if (e.target.closest('[data-action="goto-settings"]')) {
    openStaticTab("settings", "Settings");
  }
});

function ensureStatusPoll(s) {
  if ((s.scanning || s.ocr_running.length) && !statusPollTimer) {
    statusPollTimer = setInterval(async () => {
      const latest = await api("/api/status");
      if (!latest.scanning && !latest.ocr_running.length) {
        clearInterval(statusPollTimer);
        statusPollTimer = null;
      }
      if (activeTabId === "search") runSearch();
      else if (activeTabId === "library") runLibrary();
      else if (activeTabId === "ocr") runOcrTab();
      else refreshHome();
    }, 1500);
  }
}

// ---------- home ----------
async function refreshHome() {
  const s = await api("/api/status");
  document.getElementById("library-link-sub").textContent = `${s.total_documents} documents`;
  document.getElementById("ocr-link-sub").textContent = `${s.needs_ocr} need OCR`;
  const { folders } = await api("/api/folders");
  document.getElementById("folderList").innerHTML = folders
    .map(f => `<div class="folder-row"><code>${escapeHtml(f)}</code></div>`).join("");
  const info = document.getElementById("scan-info");
  if (s.scanning) {
    info.textContent = "scanning…";
  } else if (s.last_scan) {
    info.textContent = `last scan: +${s.last_scan.added} new, ${s.last_scan.updated} updated, ${s.last_scan.renamed || 0} renamed, ${s.last_scan.removed} removed, ${s.last_scan.errors} errors`;
  } else {
    info.textContent = "";
  }
  ensureStatusPoll(s);
}

// ---------- OCR tab ----------
async function runOcrTab() {
  const s = await api("/api/status");
  document.getElementById("ocr-count").textContent = `${s.needs_ocr} documents need OCR`;
  const ocrInfo = document.getElementById("ocr-info");
  const progressEntries = Object.values(s.ocr_progress || {});
  if (progressEntries.length) {
    ocrInfo.innerHTML = progressEntries.map(p => `
      <div class="ocr-progress-row">
        <span class="ocr-progress-label">${escapeHtml(p.filename || "")} — ${escapeHtml(p.desc || "running")}${p.percent != null ? ` ${p.percent}%` : ""}</span>
        <div class="ocr-progress-bar"><div class="ocr-progress-fill" style="width:${p.percent != null ? p.percent : 0}%"></div></div>
      </div>
    `).join("");
  } else if (s.ocr_running.length) {
    ocrInfo.textContent = `Running OCR for ${s.ocr_running.length} documents…`;
  } else {
    ocrInfo.innerHTML = "";
  }
  ensureStatusPoll(s);

  // Browse mode (no query), filtered down to documents OCR still cares about —
  // needing it, currently running, or failed — so this stays a worklist
  // instead of a full copy of the library.
  const { results } = await api("/api/search?sort=title");
  const relevant = results.filter(r => r.ocr_status && r.ocr_status !== "not_needed" && r.ocr_status !== "done");
  renderResults(ocrResultsEl, relevant);
}

// ---------- settings tab ----------
async function refreshSettings() {
  const settings = await api("/api/settings");
  prefixSearchToggle.checked = settings.prefix_search === "1";
  filenameOnlyToggle.checked = settings.filename_only === "1";
  showAllMatchesToggle.checked = settings.show_all_matches === "1";
  maxMatchesSelect.value = settings.max_matches_per_doc || "30";
  maxMatchesSelect._comboSync?.();
  maxMatchesRow.hidden = !showAllMatchesToggle.checked;
}

function wireSettingToggle(toggle, key) {
  toggle.addEventListener("change", async () => {
    await api("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, value: toggle.checked ? "1" : "0" }),
    });
    if (document.getElementById("view-search").classList.contains("active")) runSearch();
  });
}
wireSettingToggle(prefixSearchToggle, "prefix_search");
wireSettingToggle(filenameOnlyToggle, "filename_only");
wireSettingToggle(showAllMatchesToggle, "show_all_matches");

showAllMatchesToggle.addEventListener("change", () => {
  maxMatchesRow.hidden = !showAllMatchesToggle.checked;
});

maxMatchesSelect.addEventListener("change", async () => {
  await api("/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: "max_matches_per_doc", value: maxMatchesSelect.value }),
  });
  if (document.getElementById("view-search").classList.contains("active")) runSearch();
});

[scanBtn, scanBtnHome].forEach(btn => btn.addEventListener("click", async () => {
  await api("/api/scan", { method: "POST" });
  refreshHome();
}));

async function startOcrBatch() {
  await api("/api/ocr/batch", { method: "POST" });
  refreshHome();
  if (activeTabId === "ocr") runOcrTab();
}
document.getElementById("ocrBatchBtn").addEventListener("click", startOcrBatch);
document.getElementById("ocrBatchBtnHome").addEventListener("click", startOcrBatch);

const addFolderBtn = document.getElementById("addFolderBtn");
const addFolderBox = document.getElementById("addFolderBox");
const newFolderInput = document.getElementById("newFolderInput");

addFolderBtn.addEventListener("click", () => {
  addFolderBox.hidden = false;
  addFolderBtn.hidden = true;
  newFolderInput.focus();
});

addFolderBox.addEventListener("click", async (e) => {
  const action = e.target.dataset.action;
  if (action === "cancel-folder") {
    addFolderBox.hidden = true;
    addFolderBtn.hidden = false;
    newFolderInput.value = "";
  } else if (action === "confirm-folder") {
    const path = newFolderInput.value.trim();
    if (!path) return;
    await api("/api/folders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
    newFolderInput.value = "";
    addFolderBox.hidden = true;
    addFolderBtn.hidden = false;
    refreshHome();
  }
});

newFolderInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") addFolderBox.querySelector('[data-action="confirm-folder"]').click();
  if (e.key === "Escape") addFolderBox.querySelector('[data-action="cancel-folder"]').click();
});

// ---------- search & library (shared result-list rendering) ----------
const libraryResultsEl = document.getElementById("libraryResults");
const libraryTagFilter = document.getElementById("libraryTagFilter");
const librarySortSelect = document.getElementById("librarySortSelect");
let libraryReadStatusFilter = "";

let knownTags = []; // [{name, count}], refreshed from /api/tags — also feeds the tag autocomplete

async function refreshTags() {
  const { tags } = await api("/api/tags");
  // Most-used tags first by default — far more useful than alphabetical when
  // picking a filter or an autocomplete suggestion, since the tags actually
  // worth filtering by tend to be the frequent ones.
  const sorted = [...tags].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  knownTags = sorted;
  const options = '<option value="">Tags</option>' +
    sorted.map(t => `<option value="${escapeHtml(t.name)}">${escapeHtml(t.name)} (${t.count})</option>`).join("");
  for (const sel of [tagFilter, libraryTagFilter]) {
    const current = sel.value;
    sel.innerHTML = options;
    sel.value = current;
    sel._comboSync?.();
  }
}

// ---------- custom dropdown (Obsidian quick-switcher style), wraps a native
// <select> so all existing value/change-event code keeps working unchanged ----------
function enhanceSelect(selectEl, opts = {}) {
  const { deletable = false } = opts;
  const wrap = document.createElement("div");
  wrap.className = "combo";
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "combo-trigger";
  const popup = document.createElement("div");
  popup.className = "combo-popup";
  popup.hidden = true;

  function syncTrigger() {
    trigger.textContent = selectEl.options[selectEl.selectedIndex]?.text || "";
  }

  function closePopup() {
    popup.hidden = true;
    popup.innerHTML = "";
    document.removeEventListener("mousedown", onOutsideClick, true);
    window.removeEventListener("keydown", onPopupKeydown, true);
  }
  function onOutsideClick(e) {
    if (!wrap.contains(e.target)) closePopup();
  }
  function selectOption(opt) {
    selectEl.value = opt.value;
    syncTrigger();
    selectEl.dispatchEvent(new Event("change", { bubbles: true }));
    closePopup();
  }
  function highlightDelta(delta) {
    const items = [...popup.querySelectorAll(".combo-option")];
    if (!items.length) return;
    let idx = items.findIndex(i => i.classList.contains("highlight"));
    items.forEach(i => i.classList.remove("highlight"));
    idx = (idx + delta + items.length) % items.length;
    items[idx].classList.add("highlight");
    items[idx].scrollIntoView({ block: "nearest" });
  }
  function onPopupKeydown(e) {
    if (e.key === "Escape") { closePopup(); return; }
    if (e.key === "ArrowDown") { e.preventDefault(); highlightDelta(1); return; }
    if (e.key === "ArrowUp") { e.preventDefault(); highlightDelta(-1); return; }
    if (e.key === "Enter") {
      e.preventDefault();
      const hi = popup.querySelector(".combo-option.highlight") || popup.querySelector(".combo-option");
      if (hi) selectOption({ value: hi.dataset.value, text: hi.textContent });
    }
  }
  function renderList(filterText) {
    popup.querySelector(".combo-list")?.remove();
    const list = document.createElement("div");
    list.className = "combo-list";
    const needle = foldText(filterText || "");
    // The empty/placeholder option (e.g. the "Tags" entry that clears a tag
    // filter) duplicates the trigger button's own label when shown as a row,
    // so it's left out of the list; a separate "Clear" link covers resetting.
    let first = true;
    for (const opt of selectEl.options) {
      if (opt.value === "") continue;
      if (needle && !foldText(opt.text).includes(needle)) continue;
      const item = document.createElement("div");
      item.className = "combo-option" + (opt.value === selectEl.value ? " selected" : "") + (first ? " highlight" : "");
      item.dataset.value = opt.value;
      const label = document.createElement("span");
      label.className = "combo-option-label";
      label.textContent = opt.text;
      item.appendChild(label);
      item.addEventListener("mousedown", (e) => { e.preventDefault(); selectOption(opt); });
      if (deletable) {
        const del = document.createElement("span");
        del.className = "combo-option-delete";
        del.textContent = "×";
        del.title = `Delete tag "${opt.value}"`;
        del.addEventListener("mousedown", async (e) => {
          e.preventDefault();
          e.stopPropagation();
          await api(`/api/tags/${encodeURIComponent(opt.value)}`, { method: "DELETE" });
          if (selectEl.value === opt.value) {
            selectEl.value = "";
            syncTrigger();
            selectEl.dispatchEvent(new Event("change", { bubbles: true }));
          }
          await refreshTags();
          renderList(filterText);
        });
        item.appendChild(del);
      }
      list.appendChild(item);
      first = false;
    }
    if (!list.children.length) {
      const empty = document.createElement("div");
      empty.className = "combo-empty";
      empty.textContent = "No matches";
      list.appendChild(empty);
    }
    popup.appendChild(list);
  }
  function openPopup() {
    popup.innerHTML = "";
    const emptyOpt = [...selectEl.options].find(o => o.value === "");
    if (emptyOpt && selectEl.value !== "") {
      const clear = document.createElement("div");
      clear.className = "combo-clear";
      clear.textContent = "Clear";
      clear.addEventListener("mousedown", (e) => { e.preventDefault(); selectOption(emptyOpt); });
      popup.appendChild(clear);
    }
    const useSearch = selectEl.options.length > 6;
    if (useSearch) {
      const search = document.createElement("input");
      search.type = "text";
      search.className = "combo-search";
      search.placeholder = "Search…";
      search.autocomplete = "off";
      search.autocapitalize = "off";
      search.setAttribute("autocorrect", "off");
      search.spellcheck = false;
      search.addEventListener("input", () => renderList(search.value));
      // Keydown handling lives solely on the window-capture listener below —
      // adding it here too made every arrow-key press fire onPopupKeydown
      // twice (once in the capture phase, once again at the target), so the
      // highlighted row silently skipped two entries per key press.
      popup.appendChild(search);
      renderList("");
      popup.hidden = false;
      search.focus();
    } else {
      renderList("");
      popup.hidden = false;
    }
    document.addEventListener("mousedown", onOutsideClick, true);
    window.addEventListener("keydown", onPopupKeydown, true);
  }
  trigger.addEventListener("click", () => {
    if (popup.hidden) openPopup(); else closePopup();
  });

  selectEl.style.display = "none";
  selectEl.after(wrap);
  wrap.append(trigger, popup, selectEl);
  syncTrigger();
  selectEl._comboSync = syncTrigger;
}

// The read-status filter is one button that cycles through states on
// repeated clicks (All -> Unread -> Partial -> Read -> All), the same
// mechanic as the per-document read-badge, instead of four separate pills.
const FILTER_ORDER = ["", "unread", "partial", "read"];
const FILTER_LABELS = { "": "All", unread: "Unread", partial: "Partial", read: "Read" };

function wireReadFilterCycle(btnEl, onChange) {
  let current = "";
  btnEl.addEventListener("click", () => {
    current = FILTER_ORDER[(FILTER_ORDER.indexOf(current) + 1) % FILTER_ORDER.length];
    btnEl.textContent = FILTER_LABELS[current];
    btnEl.classList.toggle("active", current !== "");
    onChange(current);
  });
}

wireReadFilterCycle(document.getElementById("readFilterBtn"), (v) => { readStatusFilter = v; runSearch(); });
wireReadFilterCycle(document.getElementById("libraryReadFilterBtn"), (v) => { libraryReadStatusFilter = v; runLibrary(); });

function nextReadStatus(current) {
  const i = READ_ORDER.indexOf(current);
  return READ_ORDER[(i + 1) % READ_ORDER.length];
}

function renderResults(containerEl, results) {
  if (!results.length) {
    containerEl.innerHTML = '<div class="empty">No matches.</div>';
    return;
  }
  containerEl.innerHTML = results.map(r => {
    const collapsible = r.matches.length > 1;
    const collapsed = r.matches.length > COLLAPSE_THRESHOLD;
    return `
    <div class="result" data-id="${r.id}">
      <div class="result-head">
        <div>
          ${collapsible ? `<span class="result-collapse" data-action="toggle-collapse">${collapsed ? "▸" : "▾"}</span>` : ""}
          <span class="result-title filename-text" data-action="open-tab" data-filename="${escapeHtml(r.filename)}" title="Open in tab">${escapeHtml(filenameStem(r.filename))}</span>
          <span class="match-open" data-action="open-external" title="Open externally">○</span>
        </div>
        <span class="read-badge read-${r.read_status}" data-action="cycle-read" title="Click to change">${READ_LABELS[r.read_status]}</span>
      </div>
      <div class="result-meta">
        ${r.matches.length > 1 ? `${r.matches.length} matches · ` : ""}
        <span class="rename-link" data-action="start-rename">Rename</span>
      </div>
      <div class="rename-box" hidden>
        <input class="rename-input" type="text" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false">
        <button data-action="confirm-rename">✓</button>
        <button data-action="cancel-rename">✕</button>
      </div>
      ${r.matches.length ? `<div class="match-list" ${collapsed ? "hidden" : ""}>
        ${r.matches.map(m => `
          <div class="match-row">
            <span class="match-page" data-action="expand-snippet" data-page="${m.page}" data-expanded="0" title="Click for more context">Page ${m.page}</span>
            <span class="match-open" data-action="open-at-page" data-page="${m.page}" data-filename="${escapeHtml(r.filename)}" title="Open at page ${m.page}">○</span>
            <div class="match-snippet">${m.snippet}</div>
          </div>
        `).join("")}
      </div>` : ""}
      <div class="tags">
        ${r.tags.map(t => `<span class="tag">${escapeHtml(t)}<span class="tag-remove" data-action="remove-tag" data-tag="${escapeHtml(t)}">×</span></span>`).join("")}
        <input class="add-tag-input" placeholder="+ tag" title="Tag for the whole document, not this snippet" data-action="add-tag" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false">
        <span class="ocr-badge ocr-${r.ocr_status}" data-action="ocr">
          ${r.ocr_status === "needed" ? "Run OCR" : r.ocr_status === "running" ? "Running OCR…" : r.ocr_status === "failed" ? "OCR failed – retry" : ""}
        </span>
      </div>
    </div>
  `;
  }).join("");
}

async function runSearch() {
  const q = queryInput.value;
  const tag = tagFilter.value;
  const params = new URLSearchParams();
  if (q) params.set("q", q);
  if (tag) params.set("tag", tag);
  if (readStatusFilter) params.set("read_status", readStatusFilter);
  const { results } = await api("/api/search?" + params.toString());
  renderResults(resultsEl, results);
  if (!statusPollTimer) ensureStatusPoll(await api("/api/status"));
}

async function runLibrary() {
  const tag = libraryTagFilter.value;
  const params = new URLSearchParams();
  if (tag) params.set("tag", tag);
  if (libraryReadStatusFilter) params.set("read_status", libraryReadStatusFilter);
  params.set("sort", librarySortSelect.value);
  const { results } = await api("/api/search?" + params.toString());
  renderResults(libraryResultsEl, results);
  if (!statusPollTimer) ensureStatusPoll(await api("/api/status"));
}

queryInput.addEventListener("input", () => {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(runSearch, 250);
});
tagFilter.addEventListener("change", runSearch);
libraryTagFilter.addEventListener("change", runLibrary);
librarySortSelect.addEventListener("change", runLibrary);
document.getElementById("scanBtnLibrary").addEventListener("click", async () => {
  await api("/api/scan", { method: "POST" });
  runLibrary();
});

// Both the search results list and the library list share this exact row markup
// and behaviour (tags, read status, rename, OCR, …) — only the data source and
// the "refresh after a change" callback differ.
function wireResultList(containerEl, refreshFn, getQuery) {
  containerEl.addEventListener("click", async (e) => {
    const actionEl = e.target.closest("[data-action]");
    if (!actionEl) return;
    const action = actionEl.dataset.action;
    const docEl = actionEl.closest(".result");
    const id = docEl.dataset.id;

    if (action === "open-tab") {
      openPdfTab(id, 1, actionEl.dataset.filename);
    } else if (action === "open-external") {
      await api(`/api/documents/${id}/open`, { method: "POST" });
    } else if (action === "toggle-collapse") {
      const matchList = docEl.querySelector(".match-list");
      matchList.hidden = !matchList.hidden;
      actionEl.textContent = matchList.hidden ? "▸" : "▾";
    } else if (action === "cycle-read") {
      const next = nextReadStatus(actionEl.classList.contains("read-unread") ? "unread"
        : actionEl.classList.contains("read-partial") ? "partial" : "read");
      await api(`/api/documents/${id}/read-status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: next }),
      });
      actionEl.className = `read-badge read-${next}`;
      actionEl.textContent = READ_LABELS[next];
    } else if (action === "remove-tag") {
      await api(`/api/documents/${id}/tags/${encodeURIComponent(actionEl.dataset.tag)}`, { method: "DELETE" });
      refreshFn();
      refreshTags();
    } else if (action === "ocr") {
      if (!actionEl.textContent.trim()) return;
      actionEl.className = "ocr-badge ocr-running";
      actionEl.textContent = "Running OCR…";
      try {
        await api(`/api/documents/${id}/ocr`, { method: "POST" });
        ensureStatusPoll(await api("/api/status"));
      } catch (err) {
        actionEl.className = "ocr-badge ocr-failed";
        actionEl.textContent = "OCR failed – retry";
      }
    } else if (action === "expand-snippet") {
      const snippetEl = actionEl.closest(".match-row").querySelector(".match-snippet");
      if (actionEl.dataset.expanded === "1") {
        snippetEl.innerHTML = actionEl.dataset.compact;
        actionEl.dataset.expanded = "0";
        return;
      }
      actionEl.dataset.compact = snippetEl.innerHTML;
      const { snippet } = await api(
        `/api/documents/${id}/snippet?page=${actionEl.dataset.page}&q=${encodeURIComponent(getQuery())}`
      );
      snippetEl.innerHTML = snippet;
      actionEl.dataset.expanded = "1";
    } else if (action === "open-at-page") {
      // Pass along whatever's currently shown for this match — the compact
      // snippet, or the larger context if "Page N" was clicked to expand it
      // first — so the exact same text gets highlighted on the real page.
      const snippetText = actionEl.closest(".match-row")?.querySelector(".match-snippet")?.textContent || "";
      openPdfTab(id, parseInt(actionEl.dataset.page, 10), actionEl.dataset.filename, snippetText);
    } else if (action === "start-rename") {
      const box = docEl.querySelector(".rename-box");
      const input = box.querySelector(".rename-input");
      box.hidden = false;
      actionEl.hidden = true;
      const { suggested_filename } = await api(`/api/documents/${id}/rename-suggestion`);
      input.value = suggested_filename;
      input.focus();
      input.select();
    } else if (action === "cancel-rename") {
      const box = docEl.querySelector(".rename-box");
      box.hidden = true;
      docEl.querySelector(".rename-link").hidden = false;
    } else if (action === "confirm-rename") {
      const input = docEl.querySelector(".rename-input");
      const { filename } = await api(`/api/documents/${id}/rename`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename: input.value }),
      });
      docEl.querySelector(".result-title").textContent = filenameStem(filename);
      docEl.querySelector(".rename-box").hidden = true;
      docEl.querySelector(".rename-link").hidden = false;
    }
  });

  containerEl.addEventListener("keydown", async (e) => {
    if (e.key === "Enter" && e.target.dataset.action === "add-tag") {
      const name = e.target.value.trim();
      if (!name) return;
      const docEl = e.target.closest(".result");
      await api(`/api/documents/${docEl.dataset.id}/tags`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      e.target.value = "";
      closeTagSuggest();
      refreshFn();
      refreshTags();
    }
    if (e.key === "Escape" && e.target.dataset.action === "add-tag") {
      closeTagSuggest();
    }
    if (e.key === "Enter" && e.target.classList.contains("rename-input")) {
      e.target.closest(".result").querySelector('[data-action="confirm-rename"]').click();
    }
  });

  // ---- tag autocomplete: purely a visual hint, click fills the input,
  // Enter still submits whatever was typed (no change to that flow) ----
  let tagSuggestBox = null;
  function closeTagSuggest() {
    tagSuggestBox?.remove();
    tagSuggestBox = null;
  }
  containerEl.addEventListener("input", (e) => {
    if (e.target.dataset.action !== "add-tag") return;
    const input = e.target;
    const value = input.value.trim();
    closeTagSuggest();
    if (!value) return;
    const needle = foldText(value);
    const matches = knownTags
      .filter(t => t.name !== value && foldText(t.name).includes(needle))
      .slice(0, 6);
    if (!matches.length) return;
    tagSuggestBox = document.createElement("div");
    tagSuggestBox.className = "tag-suggest";
    matches.forEach(t => {
      const item = document.createElement("div");
      item.className = "tag-suggest-item";
      item.textContent = t.name;
      item.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        input.value = t.name;
        closeTagSuggest();
        input.focus();
      });
      tagSuggestBox.appendChild(item);
    });
    tagSuggestBox.style.left = `${input.offsetLeft}px`;
    tagSuggestBox.style.top = `${input.offsetTop + input.offsetHeight + 2}px`;
    input.parentElement.appendChild(tagSuggestBox);
  });
  containerEl.addEventListener("focusout", (e) => {
    if (e.target.dataset.action === "add-tag") setTimeout(closeTagSuggest, 150);
  });
}

wireResultList(resultsEl, runSearch, () => queryInput.value);
wireResultList(libraryResultsEl, runLibrary, () => "");
wireResultList(ocrResultsEl, runOcrTab, () => "");

for (const sel of [librarySortSelect, maxMatchesSelect]) {
  enhanceSelect(sel);
}
for (const sel of [tagFilter, libraryTagFilter]) {
  enhanceSelect(sel, { deletable: true });
}

// ---------- PDF tabs ----------
// Pages render lazily (only once scrolled near) via IntersectionObserver.
// Rendering every page upfront caused constant layout shifts in a long
// document, which made text selection unreliable while it was still going.
const openPdfDocs = new Map(); // docId -> { pdf, slots, rendered, observer, zoom, liveZoom, vp1, pagesEl }
const BASE_SCALE = 1.4;
const ZOOM_MIN = 0.4;
const ZOOM_MAX = 4;
const ZOOM_COMMIT_DELAY = 220; // ms of no wheel ticks before a live zoom is re-rendered crisp

// Tints only near-white, near-gray pixels (the paper background) towards the
// app's yellow, leaving saturated/colored pixels (photos, artwork reproductions)
// untouched, and fading the effect out for darker grays so text stays crisp.
const PAGE_TINT = [0xf5, 0xd1, 0x20]; // must match --bg in style.css
const PAGE_TINT_LOW = 215;
const PAGE_TINT_SATURATION_MAX = 18;
let tintEnabled = localStorage.getItem("pdfTintEnabled") !== "false";

const tintToggleBtn = document.getElementById("tintToggle");
tintToggleBtn.classList.toggle("on", tintEnabled);
tintToggleBtn.addEventListener("click", () => {
  tintEnabled = !tintEnabled;
  localStorage.setItem("pdfTintEnabled", String(tintEnabled));
  tintToggleBtn.classList.toggle("on", tintEnabled);
  // Re-render every currently materialized page so the change is visible right away.
  // Snapshot the keys first: renderSlot() re-inserts into entry.rendered right as
  // it starts, and mutating a Map while iterating it live would revisit that same
  // re-inserted key forever.
  for (const [docId, entry] of openPdfDocs) {
    const pageNums = Array.from(entry.rendered.keys());
    for (const pageNum of pageNums) {
      entry.rendered.delete(pageNum);
      entry.renderedZoom.delete(pageNum); // force renderSlot to redraw despite an unchanged zoom
      renderSlot(docId, pageNum);
    }
  }
});

function tintPageBackground(ctx, width, height) {
  const imageData = ctx.getImageData(0, 0, width, height);
  const d = imageData.data;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i], g = d[i + 1], b = d[i + 2];
    const maxC = Math.max(r, g, b), minC = Math.min(r, g, b);
    if (maxC - minC > PAGE_TINT_SATURATION_MAX || maxC < PAGE_TINT_LOW) continue;
    const t = (maxC - PAGE_TINT_LOW) / (255 - PAGE_TINT_LOW);
    d[i] = r + (PAGE_TINT[0] - r) * t;
    d[i + 1] = g + (PAGE_TINT[1] - g) * t;
    d[i + 2] = b + (PAGE_TINT[2] - b) * t;
  }
  ctx.putImageData(imageData, 0, 0);
}

async function renderPdfPage(pdf, pageNum, scale) {
  const page = await pdf.getPage(pageNum);
  const viewport = page.getViewport({ scale });

  const wrapper = document.createElement("div");
  wrapper.className = "pdf-page";
  wrapper.dataset.page = pageNum;
  wrapper.style.width = `${viewport.width}px`;
  wrapper.style.height = `${viewport.height}px`;

  // Canvases hold raw pixels, not vector text, so rendering the backing
  // store at the CSS pixel size looks visibly soft on a Retina display
  // (devicePixelRatio 2) — only the invisible text layer underneath is
  // actually sharp, which is why selected text looks crisper than the
  // picture behind it. Render at the device's pixel ratio (capped at 2 — a
  // third step buys little and multiplies memory/render time for hundreds
  // of pages) and let CSS scale the canvas back down to its logical size.
  const outputScale = Math.min(window.devicePixelRatio || 1, 2);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(viewport.width * outputScale);
  canvas.height = Math.round(viewport.height * outputScale);
  canvas.style.width = `${viewport.width}px`;
  canvas.style.height = `${viewport.height}px`;
  const ctx = canvas.getContext("2d");
  const transform = outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined;
  await page.render({ canvasContext: ctx, viewport, transform }).promise;
  if (tintEnabled) tintPageBackground(ctx, canvas.width, canvas.height);
  wrapper.appendChild(canvas);

  const textLayerDiv = document.createElement("div");
  textLayerDiv.className = "textLayer";
  // pdf.js sizes the text layer via calc(var(--scale-factor) * pageWidth),
  // so without this custom property the layer collapses to 0×0 and nothing
  // is selectable even though the (invisible) text spans do get rendered.
  textLayerDiv.style.setProperty("--scale-factor", viewport.scale);
  wrapper.appendChild(textLayerDiv);
  const textContent = await page.getTextContent();
  pdfjsLib.renderTextLayer({ textContentSource: textContent, container: textLayerDiv, viewport });

  return wrapper;
}

async function renderSlot(docId, pageNum) {
  const entry = openPdfDocs.get(docId);
  if (!entry) return;
  // Already rendered at the zoom level that's current right now — nothing
  // to do (this is what makes the function safe to call again after a zoom
  // change: a page rendered at a now-stale zoom is refreshed, one already
  // current is left alone).
  if (entry.renderedZoom.get(pageNum) === entry.zoom) return;
  const oldSlot = entry.slots[pageNum - 1];
  // A page being re-rendered (not rendered for the first time) necessarily
  // gets new DOM nodes, which would silently drop a selection living in its
  // old text layer — capture the selected text first so it can be restored
  // in the new one below.
  const sel = window.getSelection();
  const selText = (sel && sel.rangeCount && sel.anchorNode && oldSlot?.contains(sel.anchorNode))
    ? sel.toString() : null;
  entry.rendered.set(pageNum, null); // mark in-flight so it isn't rendered twice
  const wrapper = await renderPdfPage(entry.pdf, pageNum, BASE_SCALE * entry.zoom);
  const slot = entry.slots[pageNum - 1];
  entry.observer.unobserve(slot);
  wrapper.style.width = slot.style.width;
  wrapper.style.height = slot.style.height;
  slot.replaceWith(wrapper);
  entry.slots[pageNum - 1] = wrapper;
  entry.rendered.set(pageNum, wrapper);
  entry.renderedZoom.set(pageNum, entry.zoom);
  if (selText) selectMatchOnPage(wrapper, foldText(selText));
}

// ---------- in-PDF find (Cmd+F) ----------
function foldText(s) {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function toggleFindBar(docId, show) {
  const bar = document.getElementById(`pdf-find-${docId}`);
  const input = document.getElementById(`pdf-find-input-${docId}`);
  if (!bar) return;
  bar.hidden = !show;
  if (show) {
    input.focus();
    input.select();
  } else {
    clearFindHighlights(docId);
  }
}

function clearFindHighlights(docId) {
  // A found match is shown by actually selecting that text (see
  // selectMatchOnPage below) rather than a separate highlight overlay, so it
  // never covers the glyphs underneath, and Cmd+C has one unambiguous thing to
  // copy. Clearing the highlight is therefore just clearing the selection —
  // the same selection a manual mouse drag would also replace.
  const sel = window.getSelection();
  if (sel && sel.rangeCount && sel.anchorNode && openPdfDocs.get(docId)?.pagesEl?.contains(sel.anchorNode)) {
    sel.removeAllRanges();
  }
}

// Builds the page's visible text in DOM order (same join rule used when the
// search index was built, so offsets line up), remembering which span each
// character range came from.
function pageSpanMap(slot) {
  const spans = [...slot.querySelectorAll(".textLayer span")];
  let text = "";
  const ranges = [];
  spans.forEach((span, i) => {
    if (i > 0) text += " ";
    const start = text.length;
    text += span.textContent;
    ranges.push({ span, start, end: text.length });
  });
  return { text, ranges };
}

// Selects (via the native browser selection, not a CSS overlay) the first
// occurrence of `needle` on the rendered page, so it reads exactly like
// regular highlighted/selected text and Cmd+C copies precisely that.
function selectMatchOnPage(slot, needle) {
  const { text, ranges } = pageSpanMap(slot);
  // Fold case/accents away character-by-character (keeping a 1:1 index
  // mapping back into the original text) and drop whitespace entirely —
  // justified text (common in these scanned/typeset papers) can have runs
  // of several space characters where the indexed snippet (extracted by a
  // different library) has one, or, where a visual gap between words comes
  // from glyph spacing rather than an actual space character, none at all.
  // Matching on the whitespace-free text sidesteps all of that.
  let folded = "";
  const toOriginal = [];
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i])) continue;
    const f = foldText(text[i]);
    for (const ch of f) { folded += ch; toOriginal.push(i); }
  }
  const strippedNeedle = needle.replace(/\s+/g, "");
  const at = folded.indexOf(strippedNeedle);
  if (at === -1) return false;
  const origStart = toOriginal[at];
  const origEnd = toOriginal[at + strippedNeedle.length - 1] + 1;

  function locate(offset) {
    const r = ranges.find(r => offset >= r.start && offset <= r.end);
    if (!r) return null;
    const node = r.span.firstChild;
    const localOffset = Math.min(offset - r.start, node ? node.length : 0);
    return { node: node || r.span, offset: localOffset };
  }
  const startLoc = locate(origStart);
  const endLoc = locate(origEnd);
  if (!startLoc || !endLoc) return false;

  const range = document.createRange();
  range.setStart(startLoc.node, startLoc.offset);
  range.setEnd(endLoc.node, endLoc.offset);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  startLoc.node.parentElement?.scrollIntoView({ block: "center" });
  return true;
}

// Finds text across the whole document, not just rendered pages, by reading
// each page's text content directly from pdf.js (independent of the canvas
// rendering) the first time it's needed, then folds case/accents away the
// same way the main search does. Navigation is per page, not per occurrence —
// simpler than tracking exact offsets across pdf.js's text runs, and still
// takes you straight to every page that contains a hit.
async function ensureFindIndex(docId) {
  const entry = openPdfDocs.get(docId);
  if (entry.pageTexts) return;
  const countEl = document.getElementById(`pdf-find-count-${docId}`);
  countEl.textContent = "indexing…";
  const texts = await Promise.all(
    Array.from({ length: entry.numPages }, (_, i) =>
      entry.pdf.getPage(i + 1).then(p => p.getTextContent()).then(tc => tc.items.map(it => it.str).join(" ")))
  );
  entry.pageTexts = texts.map((text, i) => ({ page: i + 1, folded: foldText(text) }));
}

async function runFind(docId) {
  const entry = openPdfDocs.get(docId);
  const input = document.getElementById(`pdf-find-input-${docId}`);
  const countEl = document.getElementById(`pdf-find-count-${docId}`);
  const needle = foldText(input.value.trim());
  clearFindHighlights(docId);
  entry.findMatches = [];
  entry.findIndex = -1;
  if (!needle) {
    countEl.textContent = "";
    return;
  }
  await ensureFindIndex(docId);
  entry.findMatches = entry.pageTexts.filter(pt => pt.folded.includes(needle)).map(pt => pt.page);
  if (!entry.findMatches.length) {
    countEl.textContent = "0";
    return;
  }
  entry.findIndex = 0;
  countEl.textContent = `${entry.findIndex + 1} / ${entry.findMatches.length}`;
  await gotoFindMatch(docId);
}

async function gotoFindMatch(docId) {
  const entry = openPdfDocs.get(docId);
  const page = entry.findMatches[entry.findIndex];
  if (!page) return;
  clearFindHighlights(docId);
  await renderSlot(docId, page);
  const needle = foldText(document.getElementById(`pdf-find-input-${docId}`).value.trim());
  if (!selectMatchOnPage(entry.slots[page - 1], needle)) {
    entry.slots[page - 1].scrollIntoView({ block: "center" });
  }
}

async function stepFind(docId, dir) {
  const entry = openPdfDocs.get(docId);
  if (!entry?.findMatches?.length) return;
  entry.findIndex = (entry.findIndex + dir + entry.findMatches.length) % entry.findMatches.length;
  document.getElementById(`pdf-find-count-${docId}`).textContent =
    `${entry.findIndex + 1} / ${entry.findMatches.length}`;
  await gotoFindMatch(docId);
}

function initPdfFind(docId) {
  const bar = document.getElementById(`pdf-find-${docId}`);
  const input = document.getElementById(`pdf-find-input-${docId}`);
  let debounce = null;
  input.addEventListener("input", () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => runFind(docId), 200);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      stepFind(docId, e.shiftKey ? -1 : 1);
    } else if (e.key === "Escape") {
      toggleFindBar(docId, false);
    }
  });
  bar.addEventListener("click", (e) => {
    const action = e.target.closest("[data-action]")?.dataset.action;
    if (action === "find-next") stepFind(docId, 1);
    else if (action === "find-prev") stepFind(docId, -1);
    else if (action === "find-close") toggleFindBar(docId, false);
  });
}

// ---------- generic in-app find (Cmd+F) for every non-PDF view ----------
// Same "select the real text" approach as the in-PDF find above (see
// selectMatchOnPage), generalized to walk arbitrary DOM text nodes instead of
// one page's span layer, so it works on any view (Home, Search, Library,
// OCR, Settings) without each needing its own search logic, and gets the
// same dark ::selection highlight and Cmd+C-copies-the-match behavior.
let appFindMatches = [];
let appFindIndex = -1;

function collectFoldedText(rootEl) {
  const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
      const tag = node.parentElement?.tagName;
      if (tag === "SCRIPT" || tag === "STYLE") return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let folded = "";
  const toOriginal = []; // folded-char index -> {node, offset in that node}
  let node;
  while ((node = walker.nextNode())) {
    const text = node.nodeValue;
    for (let i = 0; i < text.length; i++) {
      const f = foldText(text[i]);
      for (const ch of f) { folded += ch; toOriginal.push({ node, offset: i }); }
    }
  }
  return { folded, toOriginal };
}

function findAllMatches(rootEl, needle) {
  const { folded, toOriginal } = collectFoldedText(rootEl);
  const matches = [];
  let from = 0;
  let at;
  while ((at = folded.indexOf(needle, from)) !== -1) {
    const start = toOriginal[at];
    const end = toOriginal[at + needle.length - 1];
    matches.push({ startNode: start.node, startOffset: start.offset, endNode: end.node, endOffset: end.offset + 1 });
    from = at + needle.length;
  }
  return matches;
}

function selectMatch(m) {
  const range = document.createRange();
  range.setStart(m.startNode, m.startOffset);
  range.setEnd(m.endNode, m.endOffset);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  m.startNode.parentElement?.scrollIntoView({ block: "center" });
}

function toggleAppFindBar(show) {
  const bar = document.getElementById("appFindBar");
  const input = document.getElementById("appFindInput");
  bar.hidden = !show;
  if (show) {
    input.focus();
    input.select();
  } else {
    const root = document.getElementById(`view-${activeTabId}`);
    const sel = window.getSelection();
    if (sel && sel.rangeCount && sel.anchorNode && root?.contains(sel.anchorNode)) sel.removeAllRanges();
    appFindMatches = [];
    appFindIndex = -1;
  }
}

function runAppFind() {
  const input = document.getElementById("appFindInput");
  const countEl = document.getElementById("appFindCount");
  const root = document.getElementById(`view-${activeTabId}`);
  const needle = foldText(input.value.trim());
  const sel = window.getSelection();
  if (sel.rangeCount) sel.removeAllRanges();
  appFindMatches = [];
  appFindIndex = -1;
  if (!needle || !root) {
    countEl.textContent = "";
    return;
  }
  appFindMatches = findAllMatches(root, needle);
  if (!appFindMatches.length) {
    countEl.textContent = "0";
    return;
  }
  appFindIndex = 0;
  countEl.textContent = `${appFindIndex + 1} / ${appFindMatches.length}`;
  selectMatch(appFindMatches[appFindIndex]);
}

function stepAppFind(dir) {
  if (!appFindMatches.length) return;
  appFindIndex = (appFindIndex + dir + appFindMatches.length) % appFindMatches.length;
  document.getElementById("appFindCount").textContent = `${appFindIndex + 1} / ${appFindMatches.length}`;
  selectMatch(appFindMatches[appFindIndex]);
}

(function initAppFind() {
  const bar = document.getElementById("appFindBar");
  const input = document.getElementById("appFindInput");
  let debounce = null;
  input.addEventListener("input", () => {
    clearTimeout(debounce);
    debounce = setTimeout(runAppFind, 200);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      stepAppFind(e.shiftKey ? -1 : 1);
    } else if (e.key === "Escape") {
      toggleAppFindBar(false);
    }
  });
  bar.addEventListener("click", (e) => {
    const action = e.target.closest("[data-action]")?.dataset.action;
    if (action === "app-find-next") stepAppFind(1);
    else if (action === "app-find-prev") stepAppFind(-1);
    else if (action === "app-find-close") toggleAppFindBar(false);
  });
})();

function showPdfLoading(docId) {
  document.getElementById(`pdf-loading-${docId}`)?.removeAttribute("hidden");
}
function hidePdfLoading(docId) {
  document.getElementById(`pdf-loading-${docId}`)?.setAttribute("hidden", "");
}

// Applies a new zoom level to the page list already on screen: every slot
// (rendered page or still-empty placeholder) is just resized in place,
// nothing is ever torn down and rebuilt. That's what makes this safe for an
// active text selection (anywhere except a page that itself needs a crisp
// re-render — and that case restores the same selection, see renderSlot)
// and for the scroll position (a page already rendered keeps showing its
// current pixels, scaled to its new box with a per-page CSS transform, so
// there's nothing to visually snap back to before the freshly rendered
// version is ready — exactly the same idea the live pinch-gesture preview
// below already uses, just kept in place past the gesture instead of
// being torn down at commit time).
function rebuildPdfPagesAtZoom(docId, oldZoom) {
  const entry = openPdfDocs.get(docId);
  if (!entry) return;
  const scrollEl = document.getElementById(`pdf-scroll-${docId}`);
  const k = entry.zoom / oldZoom;
  const oldScrollTop = scrollEl.scrollTop;
  const oldScrollLeft = scrollEl.scrollLeft;
  const width = entry.vp1.width * entry.zoom;
  const height = entry.vp1.height * entry.zoom;

  for (let p = 1; p <= entry.numPages; p++) {
    const el = entry.slots[p - 1];
    if (entry.rendered.get(p)) {
      // Already has real pixels at the old resolution — keep them looking
      // right at the new box size until renderSlot (below, for the pages
      // now visible; lazily via the IntersectionObserver for the rest, once
      // they're scrolled to) replaces it with a freshly rendered one.
      el.style.transformOrigin = "0 0";
      el.style.transform = `scale(${1 / k})`;
    }
    el.style.width = `${width}px`;
    el.style.height = `${height}px`;
  }
  // The whole-list live-gesture preview transform is superseded by the
  // per-page ones just applied above — both at once would compound into a
  // visible jump, so this is cleared in the same synchronous pass.
  entry.pagesEl.style.transform = "";
  entry.pagesEl.style.transformOrigin = "";

  const newScrollTop = Math.max(0, (entry.zoomAnchorDocY != null)
    ? entry.zoomAnchorDocY * k - entry.zoomAnchorViewportY
    : oldScrollTop * k);
  const newScrollLeft = Math.max(0, (entry.zoomAnchorDocX != null)
    ? entry.zoomAnchorDocX * k - entry.zoomAnchorViewportX
    : oldScrollLeft * k);
  scrollEl.scrollTop = newScrollTop;
  scrollEl.scrollLeft = newScrollLeft;

  showPdfLoading(docId);
  const visiblePage = Math.min(entry.numPages, Math.max(1, Math.round(newScrollTop / height) + 1));
  const toRefresh = [visiblePage - 1, visiblePage, visiblePage + 1].filter(p => p >= 1 && p <= entry.numPages);
  Promise.all(toRefresh.map(p => renderSlot(docId, p))).then(() => hidePdfLoading(docId));
}

function setZoom(docId, newZoom) {
  const entry = openPdfDocs.get(docId);
  if (!entry) return;
  newZoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, newZoom));
  entry.liveZoom = newZoom;
  if (Math.abs(newZoom - entry.zoom) < 0.001) {
    // Clamped back to the zoom already on screen (e.g. pinching past
    // ZOOM_MIN/MAX) — no rebuild will run to clear the live gesture's CSS
    // transform, so clear it here instead or the page stays visually
    // scaled off from its real size.
    entry.pagesEl.style.transform = "";
    return;
  }
  const oldZoom = entry.zoom;
  entry.zoom = newZoom;
  rebuildPdfPagesAtZoom(docId, oldZoom);
}

// Trackpad pinch fires a rapid stream of wheel events with ctrlKey set. Rebuilding
// (re-rendering every visible page at the new resolution) on every single tick is
// what made zooming feel laggy/steppy before — instead each tick only applies a
// cheap CSS transform for instant, GPU-smooth visual feedback (like Preview/Safari),
// and the real, crisp re-render is debounced to once the gesture settles.
function wheelZoomHandler(docId) {
  return (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    const entry = openPdfDocs.get(docId);
    if (!entry) return;
    const scrollEl = document.getElementById(`pdf-scroll-${docId}`);
    const rect = scrollEl.getBoundingClientRect();
    // transform-origin is relative to .pagesEl's own box, i.e. document space
    // (scroll position + viewport offset) on both axes — using the viewport
    // offset alone for X was the bug: it only matched Y by coincidence while
    // scrollLeft was 0, so zooming into content that needed horizontal
    // scroll (e.g. a word on the right of a wide page) zoomed around the
    // wrong point and then jumped on commit.
    const viewportX = e.clientX - rect.left;
    const viewportY = e.clientY - rect.top;
    const originX = viewportX + scrollEl.scrollLeft;
    const originY = viewportY + scrollEl.scrollTop;
    entry.zoomAnchorDocX = originX;
    entry.zoomAnchorViewportX = viewportX;
    entry.zoomAnchorDocY = originY;
    entry.zoomAnchorViewportY = viewportY;

    const newLiveZoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, entry.liveZoom * (1 - e.deltaY * 0.01)));
    entry.liveZoom = newLiveZoom;
    entry.pagesEl.style.transformOrigin = `${originX}px ${originY}px`;
    entry.pagesEl.style.transform = `scale(${newLiveZoom / entry.zoom})`;

    clearTimeout(entry.zoomCommitTimer);
    entry.zoomCommitTimer = setTimeout(() => {
      // Leave the live CSS transform in place — rebuildPdfPagesAtZoom (via
      // setZoom) discards this exact element once the crisp re-render is
      // ready, so clearing it here would just show the page snap back to
      // its un-scaled size for a moment first.
      setZoom(docId, entry.liveZoom);
    }, ZOOM_COMMIT_DELAY);
  };
}

// Collapses the whitespace differences between the two text-extraction
// engines involved (PyMuPDF, used for the indexed snippet; pdf.js, used for
// the live page) down to single spaces, and drops the FTS5 ellipsis marker,
// so the snippet can be found as a plain substring of the live page text.
function normalizeSnippetText(raw) {
  return raw.replace(/\u2026/g, " ").replace(/\s+/g, " ").trim();
}

function highlightSnippetOnPage(docId, pageNum, snippetText) {
  const needle = foldText(normalizeSnippetText(snippetText));
  if (!needle) return;
  const attempt = () => {
    const entry = openPdfDocs.get(docId);
    const slot = entry?.slots[pageNum - 1];
    return slot ? selectMatchOnPage(slot, needle) : false;
  };
  // The text layer can finish populating a tick after the canvas render
  // promise resolves, so retry once rather than searching too early.
  requestAnimationFrame(() => { if (!attempt()) setTimeout(attempt, 150); });
}

async function openPdfTab(docId, page, filename, snippetText = "") {
  const tabId = `pdf-${docId}`;
  if (!tabs.find(t => t.id === tabId)) {
    tabs.push({ id: tabId, label: shortTabLabel(filenameStem(filename)), title: filenameStem(filename), closable: true, docId });
    const section = document.createElement("section");
    section.className = "view pdf-view";
    section.id = `view-${tabId}`;
    section.innerHTML = `
      <div class="pdf-scroll" id="pdf-scroll-${docId}">
        <div class="pdf-find-bar" id="pdf-find-${docId}" hidden>
          <input type="text" id="pdf-find-input-${docId}" placeholder="Search…" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false">
          <span class="pdf-find-count" id="pdf-find-count-${docId}"></span>
          <button data-action="find-prev" title="Previous match (⇧⏎)">↑</button>
          <button data-action="find-next" title="Next match (⏎)">↓</button>
          <button data-action="find-close" title="Close (Esc)">✕</button>
        </div>
        <div class="pdf-loading-badge" id="pdf-loading-${docId}" hidden>loading…</div>
        <div class="pdf-pages" id="pdf-pages-${docId}"><div class="pdf-status">Loading…</div></div>
      </div>
    `;
    pdfViewsContainer.appendChild(section);
  }
  showView(tabId);

  let entry = openPdfDocs.get(docId);
  if (!entry) {
    showPdfLoading(docId);
    entry = { rendered: new Map(), renderedZoom: new Map(), slots: [], zoom: 1, liveZoom: 1 };
    openPdfDocs.set(docId, entry);
    const pdf = await pdfjsLib.getDocument(`/api/documents/${docId}/file`).promise;
    entry.pdf = pdf;
    entry.numPages = pdf.numPages;
    // Most documents use one page size throughout; using page 1's size for
    // every placeholder means the scroll position is correct immediately,
    // with no jumping as the real pages render in.
    const firstPage = await pdf.getPage(1);
    entry.vp1 = firstPage.getViewport({ scale: BASE_SCALE });

    const scrollEl = document.getElementById(`pdf-scroll-${docId}`);
    const pagesEl = document.getElementById(`pdf-pages-${docId}`);
    entry.pagesEl = pagesEl;
    pagesEl.innerHTML = "";
    const observer = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (e.isIntersecting) renderSlot(docId, parseInt(e.target.dataset.page, 10));
      }
    }, { root: scrollEl, rootMargin: "1000px 0px" });
    entry.observer = observer;

    for (let p = 1; p <= pdf.numPages; p++) {
      const slot = document.createElement("div");
      slot.className = "pdf-page-slot";
      slot.dataset.page = p;
      slot.style.width = `${entry.vp1.width}px`;
      slot.style.height = `${entry.vp1.height}px`;
      pagesEl.appendChild(slot);
      entry.slots.push(slot);
      observer.observe(slot);
    }

    scrollEl.addEventListener("wheel", wheelZoomHandler(docId), { passive: false });
    initPdfFind(docId);

    const target = Math.min(Math.max(page, 1), entry.slots.length);
    await renderSlot(docId, target);
    entry.slots[target - 1].scrollIntoView({ block: "start" });
    hidePdfLoading(docId);
    if (snippetText) highlightSnippetOnPage(docId, target, snippetText);
    return;
  }

  const target = Math.min(Math.max(page, 1), entry.slots.length);
  await renderSlot(docId, target);
  entry.slots[target - 1].scrollIntoView({ block: "start" });
  if (snippetText) highlightSnippetOnPage(docId, target, snippetText);
}

(async function init() {
  await refreshTags();
  showView("home");
})();
