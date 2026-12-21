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
let ocrStatusFilter = "";

const READ_LABELS = { unread: "ungelesen", partial: "teils gelesen", read: "gelesen" };
const READ_ORDER = ["unread", "partial", "read"];

async function api(path, options) {
  const res = await fetch(path, options);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

function filenameStem(filename) {
  return filename.replace(/\.pdf$/i, "");
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

// ---------- view switching + Cmd+Left/Right history ----------
let viewHistory = ["home"];
let viewHistoryIndex = 0;
let navigatingHistory = false;

function showView(name) {
  document.querySelectorAll(".view").forEach(v => v.classList.toggle("active", v.id === `view-${name}`));
  document.querySelectorAll(".tab").forEach(t => t.classList.toggle("active", t.dataset.view === name));
  if (!navigatingHistory && viewHistory[viewHistoryIndex] !== name) {
    viewHistory = viewHistory.slice(0, viewHistoryIndex + 1);
    viewHistory.push(name);
    viewHistoryIndex = viewHistory.length - 1;
  }
  if (name === "home") refreshHome();
  if (name === "search") runSearch();
}

window.addEventListener("keydown", (e) => {
  if (!e.metaKey || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
  e.preventDefault();
  const delta = e.key === "ArrowLeft" ? -1 : 1;
  const nextIndex = viewHistoryIndex + delta;
  if (nextIndex < 0 || nextIndex >= viewHistory.length) return;
  viewHistoryIndex = nextIndex;
  navigatingHistory = true;
  showView(viewHistory[viewHistoryIndex]);
  navigatingHistory = false;
});

document.querySelectorAll(".tab").forEach(tab => {
  tab.addEventListener("click", () => showView(tab.dataset.view));
});

document.body.addEventListener("click", (e) => {
  const gotoEl = e.target.closest('[data-action="goto-search"]');
  if (!gotoEl) return;
  const filter = gotoEl.dataset.filter || "";
  readStatusFilter = "";
  ocrStatusFilter = "";
  if (filter.startsWith("read_status=")) readStatusFilter = filter.split("=")[1];
  if (filter.startsWith("ocr_status=")) ocrStatusFilter = filter.split("=")[1];
  document.querySelectorAll("#readFilterRow .pill").forEach(p =>
    p.classList.toggle("active", p.dataset.readStatus === readStatusFilter));
  showView("search");
});

function ensureStatusPoll(s) {
  if ((s.scanning || s.ocr_running.length) && !statusPollTimer) {
    statusPollTimer = setInterval(async () => {
      const latest = await api("/api/status");
      if (!latest.scanning && !latest.ocr_running.length) {
        clearInterval(statusPollTimer);
        statusPollTimer = null;
      }
      if (document.getElementById("view-search").classList.contains("active")) {
        runSearch();
      } else {
        refreshHome();
      }
    }, 1500);
  }
}

// ---------- home ----------
async function refreshHome() {
  const s = await api("/api/status");
  document.getElementById("tile-total").textContent = s.total_documents;
  document.getElementById("tile-unread").textContent = s.read_counts.unread;
  document.getElementById("tile-partial").textContent = s.read_counts.partial;
  document.getElementById("tile-read").textContent = s.read_counts.read;
  const { folders } = await api("/api/folders");
  document.getElementById("folderList").innerHTML = folders
    .map(f => `<div class="folder-row"><code>${escapeHtml(f)}</code></div>`).join("");
  document.getElementById("ocr-count").textContent = `${s.needs_ocr} Dokument(e) brauchen OCR`;
  const info = document.getElementById("scan-info");
  if (s.scanning) {
    info.textContent = "scanne…";
  } else if (s.last_scan) {
    info.textContent = `letzter Scan: +${s.last_scan.added} neu, ${s.last_scan.updated} aktualisiert, ${s.last_scan.removed} entfernt, ${s.last_scan.errors} Fehler`;
  } else {
    info.textContent = "";
  }
  const ocrInfo = document.getElementById("ocr-info");
  const progressEntries = Object.values(s.ocr_progress || {});
  if (progressEntries.length) {
    ocrInfo.innerHTML = progressEntries.map(p => `
      <div class="ocr-progress-row">
        <span class="ocr-progress-label">${escapeHtml(p.filename || "")} — ${escapeHtml(p.desc || "läuft")}${p.percent != null ? ` ${p.percent}%` : ""}</span>
        <div class="ocr-progress-bar"><div class="ocr-progress-fill" style="width:${p.percent != null ? p.percent : 0}%"></div></div>
      </div>
    `).join("");
  } else if (s.ocr_running.length) {
    ocrInfo.textContent = `OCR läuft gerade für ${s.ocr_running.length} Dokument(e)…`;
  } else {
    ocrInfo.innerHTML = "";
  }

  ensureStatusPoll(s);

  const settings = await api("/api/settings");
  prefixSearchToggle.checked = settings.prefix_search === "1";
  filenameOnlyToggle.checked = settings.filename_only === "1";
  showAllMatchesToggle.checked = settings.show_all_matches === "1";
  maxMatchesSelect.value = settings.max_matches_per_doc || "30";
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

document.getElementById("ocrBatchBtn").addEventListener("click", async () => {
  await api("/api/ocr/batch", { method: "POST" });
  refreshHome();
});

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

// ---------- search ----------
async function refreshTags() {
  const { tags } = await api("/api/tags");
  const current = tagFilter.value;
  tagFilter.innerHTML = '<option value="">alle Tags</option>' +
    tags.map(t => `<option value="${escapeHtml(t.name)}">${escapeHtml(t.name)} (${t.count})</option>`).join("");
  tagFilter.value = current;
}

document.querySelectorAll("#readFilterRow .pill").forEach(pill => {
  pill.addEventListener("click", () => {
    readStatusFilter = pill.dataset.readStatus;
    document.querySelectorAll("#readFilterRow .pill").forEach(p => p.classList.remove("active"));
    pill.classList.add("active");
    runSearch();
  });
});

function nextReadStatus(current) {
  const i = READ_ORDER.indexOf(current);
  return READ_ORDER[(i + 1) % READ_ORDER.length];
}

function renderResults(results) {
  if (!results.length) {
    resultsEl.innerHTML = '<div class="empty">Keine Treffer.</div>';
    return;
  }
  resultsEl.innerHTML = results.map(r => {
    const collapsible = r.matches.length > 1;
    const collapsed = r.matches.length > COLLAPSE_THRESHOLD;
    return `
    <div class="result" data-id="${r.id}">
      <div class="result-head">
        <div>
          ${collapsible ? `<span class="result-collapse" data-action="toggle-collapse">${collapsed ? "▸" : "▾"}</span>` : ""}
          <span class="result-title filename-text" data-action="open">${escapeHtml(filenameStem(r.filename))}</span>
        </div>
        <span class="read-badge read-${r.read_status}" data-action="cycle-read" title="Klicken zum Ändern">${READ_LABELS[r.read_status]}</span>
      </div>
      <div class="result-meta">
        ${r.matches.length > 1 ? `${r.matches.length} Fundstellen · ` : ""}
        <span class="rename-link" data-action="start-rename">umbenennen</span>
      </div>
      <div class="rename-box" hidden>
        <input class="rename-input" type="text">
        <button data-action="confirm-rename">✓</button>
        <button data-action="cancel-rename">✕</button>
      </div>
      ${r.matches.length ? `<div class="match-list" ${collapsed ? "hidden" : ""}>
        ${r.matches.map(m => `
          <div class="match-row">
            <span class="match-page" data-action="expand-snippet" data-page="${m.page}" data-expanded="0" title="Klicken für mehr Kontext">Seite ${m.page}</span>
            <span class="match-open" data-action="open-at-page" data-page="${m.page}" title="PDF auf Seite ${m.page} öffnen">○</span>
            <div class="match-snippet">${m.snippet}</div>
          </div>
        `).join("")}
      </div>` : ""}
      <div class="tags">
        ${r.tags.map(t => `<span class="tag">${escapeHtml(t)}<span class="tag-remove" data-action="remove-tag" data-tag="${escapeHtml(t)}">×</span></span>`).join("")}
        <input class="add-tag-input" placeholder="+ tag" title="Tag fürs ganze Dokument, nicht für diese Textstelle" data-action="add-tag">
        <span class="ocr-badge ocr-${r.ocr_status}" data-action="ocr">
          ${r.ocr_status === "needed" ? "OCR starten" : r.ocr_status === "running" ? "OCR läuft…" : r.ocr_status === "failed" ? "OCR fehlgeschlagen – erneut" : ""}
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
  if (ocrStatusFilter) params.set("ocr_status", ocrStatusFilter);
  const { results } = await api("/api/search?" + params.toString());
  renderResults(results);
  if (!statusPollTimer) ensureStatusPoll(await api("/api/status"));
}

queryInput.addEventListener("input", () => {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(runSearch, 250);
});
tagFilter.addEventListener("change", runSearch);

resultsEl.addEventListener("click", async (e) => {
  const actionEl = e.target.closest("[data-action]");
  if (!actionEl) return;
  const action = actionEl.dataset.action;
  const docEl = actionEl.closest(".result");
  const id = docEl.dataset.id;

  if (action === "open") {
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
    runSearch();
    refreshTags();
  } else if (action === "ocr") {
    if (!actionEl.textContent.trim()) return;
    actionEl.className = "ocr-badge ocr-running";
    actionEl.textContent = "OCR läuft…";
    try {
      await api(`/api/documents/${id}/ocr`, { method: "POST" });
      ensureStatusPoll(await api("/api/status"));
    } catch (err) {
      actionEl.className = "ocr-badge ocr-failed";
      actionEl.textContent = "OCR fehlgeschlagen – erneut";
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
      `/api/documents/${id}/snippet?page=${actionEl.dataset.page}&q=${encodeURIComponent(queryInput.value)}`
    );
    snippetEl.innerHTML = snippet;
    actionEl.dataset.expanded = "1";
  } else if (action === "open-at-page") {
    await api(`/api/documents/${id}/view-at-page?page=${actionEl.dataset.page}`, { method: "POST" });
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

resultsEl.addEventListener("keydown", async (e) => {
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
    runSearch();
    refreshTags();
  }
  if (e.key === "Enter" && e.target.classList.contains("rename-input")) {
    e.target.closest(".result").querySelector('[data-action="confirm-rename"]').click();
  }
});

(async function init() {
  await refreshTags();
  showView("home");
})();
