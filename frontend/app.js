const queryInput = document.getElementById("query");
const tagFilter = document.getElementById("tagFilter");
const scanBtn = document.getElementById("scanBtn");
const resultsEl = document.getElementById("results");
const statusEl = document.getElementById("status");

let debounceTimer = null;
let statusPollTimer = null;

async function api(path, options) {
  const res = await fetch(path, options);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

async function refreshStatus() {
  const s = await api("/api/status");
  statusEl.textContent = `${s.total_documents} Dokumente · ${s.needs_ocr} brauchen OCR` +
    (s.scanning ? " · scanne…" : "");
  if (s.scanning || s.ocr_running.length) {
    if (!statusPollTimer) statusPollTimer = setInterval(async () => {
      const latest = await refreshStatus();
      if (!latest) return;
    }, 1500);
  } else if (statusPollTimer) {
    clearInterval(statusPollTimer);
    statusPollTimer = null;
    runSearch();
  }
  return s;
}

async function refreshTags() {
  const { tags } = await api("/api/tags");
  const current = tagFilter.value;
  tagFilter.innerHTML = '<option value="">alle Tags</option>' +
    tags.map(t => `<option value="${escapeHtml(t.name)}">${escapeHtml(t.name)} (${t.count})</option>`).join("");
  tagFilter.value = current;
}

function renderResults(results) {
  if (!results.length) {
    resultsEl.innerHTML = '<div class="empty">Keine Treffer.</div>';
    return;
  }
  resultsEl.innerHTML = results.map(r => `
    <div class="result" data-id="${r.id}">
      <div class="result-title" data-action="open">${escapeHtml(r.title)}</div>
      <div class="result-meta">${escapeHtml(r.filename)}${r.page ? ` · Seite ${r.page}` : ""}</div>
      ${r.snippet ? `<div class="result-snippet">${r.snippet}</div>` : ""}
      <div class="tags">
        ${r.tags.map(t => `<span class="tag">${escapeHtml(t)}<span class="tag-remove" data-action="remove-tag" data-tag="${escapeHtml(t)}">×</span></span>`).join("")}
        <input class="add-tag-input" placeholder="+ tag" title="Tag fürs ganze Dokument, nicht für diese Textstelle" data-action="add-tag">
        <span class="ocr-badge ocr-${r.ocr_status}" data-action="ocr">
          ${r.ocr_status === "needed" ? "OCR starten" : r.ocr_status === "running" ? "OCR läuft…" : r.ocr_status === "failed" ? "OCR fehlgeschlagen – erneut" : ""}
        </span>
      </div>
    </div>
  `).join("");
}

async function runSearch() {
  const q = queryInput.value;
  const tag = tagFilter.value;
  const params = new URLSearchParams();
  if (q) params.set("q", q);
  if (tag) params.set("tag", tag);
  const { results } = await api("/api/search?" + params.toString());
  renderResults(results);
}

queryInput.addEventListener("input", () => {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(runSearch, 250);
});
tagFilter.addEventListener("change", runSearch);

scanBtn.addEventListener("click", async () => {
  await api("/api/scan", { method: "POST" });
  refreshStatus();
});

resultsEl.addEventListener("click", async (e) => {
  const action = e.target.dataset.action;
  if (!action) return;
  const docEl = e.target.closest(".result");
  const id = docEl.dataset.id;

  if (action === "open") {
    await api(`/api/documents/${id}/open`, { method: "POST" });
  } else if (action === "remove-tag") {
    await api(`/api/documents/${id}/tags/${encodeURIComponent(e.target.dataset.tag)}`, { method: "DELETE" });
    runSearch();
    refreshTags();
  } else if (action === "ocr") {
    if (!e.target.textContent.trim()) return;
    await api(`/api/documents/${id}/ocr`, { method: "POST" });
    refreshStatus();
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
});

(async function init() {
  await refreshStatus();
  await refreshTags();
  await runSearch();
})();
