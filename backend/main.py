import re
import subprocess
import threading
import unicodedata
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, HTTPException, BackgroundTasks
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import db, indexer, ocr, ocr_plugin, rename as rename_mod
from . import config as config_mod
from .config import load_config, PROJECT_ROOT

app = FastAPI(title="Surrealismus-Bibliothek")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

CONFIG = load_config()
CONN = db.get_connection()
db.init_db(CONN)

# OCR jobs are tracked only in memory (JOB_STATE), so a "running" status left
# over from before a restart can never actually finish; reset it so it can be
# retried instead of appearing stuck forever.
CONN.execute("UPDATE documents SET ocr_status = 'needed' WHERE ocr_status = 'running'")
CONN.commit()

JOB_LOCK = threading.Lock()
JOB_STATE = {"scanning": False, "last_scan": None, "ocr_running": set()}

DEFAULT_SETTINGS = {
    "prefix_search": "0",
    "show_all_matches": "0",
    "filename_only": "0",
    "max_matches_per_doc": "30",
}


class TagBody(BaseModel):
    name: str


class ReadStatusBody(BaseModel):
    status: str


class SettingBody(BaseModel):
    key: str
    value: str


class RenameBody(BaseModel):
    filename: str


class FolderBody(BaseModel):
    path: str


def _get_setting(key: str) -> str:
    row = CONN.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
    return row["value"] if row else DEFAULT_SETTINGS.get(key, "")


def _document_tags(doc_id: int) -> list[str]:
    rows = CONN.execute(
        """SELECT t.name FROM tags t
           JOIN document_tags dt ON dt.tag_id = t.id
           WHERE dt.document_id = ? ORDER BY t.name""",
        (doc_id,),
    ).fetchall()
    return [r["name"] for r in rows]


def _fold(s: str) -> str:
    s = unicodedata.normalize("NFKD", s)
    s = "".join(c for c in s if not unicodedata.combining(c))
    return s.lower()


_YEAR_RE = re.compile(r"\((\d{4})")


def _extract_year(title: str) -> Optional[int]:
    """Pulls the year out of the "Autor (Jahr) Titel" naming convention."""
    m = _YEAR_RE.search(title or "")
    return int(m.group(1)) if m else None


_QUOTED_RE = re.compile(r'"([^"]+)"')


def _fts_term(t: str, prefix: bool) -> str:
    t = t.replace('"', '""')
    if prefix and len(t) >= 3:
        return '"' + t + '"*'
    return '"' + t + '"'


def _sanitize_fts_query(q: str, prefix: bool = False) -> str:
    """Builds an FTS5 MATCH expression. A bare word is matched as its own
    token, using "prefix" if that setting is on (e.g. "surreal" also matches
    "surrealistisch"). A "quoted word" is always matched exactly — this is
    the one bit of search syntax exposed to the user, letting them turn
    prefix matching off for a single word (e.g. "mol" excludes "molar")
    without needing to toggle the global setting.
    """
    parts = []
    pos = 0
    for m in _QUOTED_RE.finditer(q):
        for t in q[pos:m.start()].split():
            parts.append(_fts_term(t, prefix))
        for t in m.group(1).split():
            parts.append(_fts_term(t, prefix=False))
        pos = m.end()
    for t in q[pos:].split():
        parts.append(_fts_term(t, prefix))
    return " ".join(parts)


@app.get("/api/folders")
def list_folders():
    return {"folders": [str(f) for f in CONFIG["pdf_folders"]]}


@app.post("/api/folders")
def add_folder(body: FolderBody):
    path = Path(body.path).expanduser().resolve()
    if not path.exists() or not path.is_dir():
        raise HTTPException(400, "Ordner existiert nicht oder ist kein Verzeichnis")
    folders = config_mod.add_pdf_folder(str(path))
    CONFIG["pdf_folders"] = [Path(f).expanduser().resolve() for f in folders]
    return {"folders": [str(f) for f in CONFIG["pdf_folders"]]}


@app.get("/api/status")
def get_status():
    total = CONN.execute("SELECT COUNT(*) c FROM documents").fetchone()["c"]
    needs_ocr = CONN.execute(
        "SELECT COUNT(*) c FROM documents WHERE ocr_status = 'needed'"
    ).fetchone()["c"]
    read_counts = {s: 0 for s in db.READ_STATUSES}
    for row in CONN.execute("SELECT read_status, COUNT(*) c FROM documents GROUP BY read_status"):
        read_counts[row["read_status"]] = row["c"]
    tag_count = CONN.execute("SELECT COUNT(*) c FROM tags").fetchone()["c"]
    ocr_progress = {}
    for doc_id in JOB_STATE["ocr_running"]:
        progress = ocr_plugin.get_progress(doc_id)
        if progress:
            row = CONN.execute("SELECT filename FROM documents WHERE id = ?", (doc_id,)).fetchone()
            ocr_progress[str(doc_id)] = {**progress, "filename": row["filename"] if row else None}
    return {
        "total_documents": total,
        "needs_ocr": needs_ocr,
        "read_counts": read_counts,
        "tag_count": tag_count,
        "scanning": JOB_STATE["scanning"],
        "last_scan": JOB_STATE["last_scan"],
        "ocr_running": list(JOB_STATE["ocr_running"]),
        "ocr_progress": ocr_progress,
        "pdf_folders": [str(f) for f in CONFIG["pdf_folders"]],
    }


def _run_scan():
    with JOB_LOCK:
        if JOB_STATE["scanning"]:
            return
        JOB_STATE["scanning"] = True
    try:
        result = indexer.scan_folder(CONN, CONFIG["pdf_folders"])
        JOB_STATE["last_scan"] = result
    finally:
        JOB_STATE["scanning"] = False


@app.post("/api/scan")
def trigger_scan(background_tasks: BackgroundTasks):
    if JOB_STATE["scanning"]:
        return {"status": "already_running"}
    background_tasks.add_task(_run_scan)
    return {"status": "started"}


@app.get("/api/search")
def search(
    q: str = "",
    tag: Optional[str] = None,
    read_status: Optional[str] = None,
    ocr_status: Optional[str] = None,
    sort: str = "title",
):
    tag_doc_ids: Optional[set] = None
    if tag:
        rows = CONN.execute(
            """SELECT dt.document_id FROM document_tags dt
               JOIN tags t ON t.id = dt.tag_id WHERE t.name = ?""",
            (tag,),
        ).fetchall()
        tag_doc_ids = {r["document_id"] for r in rows}

    results = []
    show_all = _get_setting("show_all_matches") == "1"
    raw_limit = _get_setting("max_matches_per_doc")
    per_doc_limit = int(raw_limit) if raw_limit.isdigit() else 30
    max_matches_per_doc = (per_doc_limit or 100_000) if show_all else 1
    max_documents = 50

    if q.strip() and _get_setting("filename_only") == "1":
        needle_terms = _fold(q).replace('"', '').split()
        for doc in CONN.execute("SELECT * FROM documents ORDER BY title").fetchall():
            if tag_doc_ids is not None and doc["id"] not in tag_doc_ids:
                continue
            if read_status and doc["read_status"] != read_status:
                continue
            if ocr_status and doc["ocr_status"] != ocr_status:
                continue
            haystack = _fold(f"{doc['title'] or ''} {doc['filename']}")
            if not all(t in haystack for t in needle_terms):
                continue
            results.append(
                {
                    "id": doc["id"],
                    "title": doc["title"],
                    "filename": doc["filename"],
                    "ocr_status": doc["ocr_status"],
                    "read_status": doc["read_status"],
                    "tags": _document_tags(doc["id"]),
                    "matches": [],
                }
            )
            if len(results) >= max_documents:
                break
    elif q.strip():
        prefix = _get_setting("prefix_search") == "1"
        fts_query = _sanitize_fts_query(q, prefix=prefix)
        rows = CONN.execute(
            """SELECT document_id, page_number,
                      snippet(pages_fts, 0, '<mark>', '</mark>', '…', 14) AS snippet,
                      bm25(pages_fts) AS rank
               FROM pages_fts WHERE pages_fts MATCH ? ORDER BY rank LIMIT 8000""",
            (fts_query,),
        ).fetchall()
        doc_order: list = []
        doc_groups: dict = {}
        for r in rows:
            doc_id = r["document_id"]
            group = doc_groups.get(doc_id)
            if group is None:
                if len(doc_groups) >= max_documents:
                    continue
                if tag_doc_ids is not None and doc_id not in tag_doc_ids:
                    continue
                doc = CONN.execute("SELECT * FROM documents WHERE id = ?", (doc_id,)).fetchone()
                if not doc:
                    continue
                if read_status and doc["read_status"] != read_status:
                    continue
                if ocr_status and doc["ocr_status"] != ocr_status:
                    continue
                group = {
                    "id": doc_id,
                    "title": doc["title"],
                    "filename": doc["filename"],
                    "ocr_status": doc["ocr_status"],
                    "read_status": doc["read_status"],
                    "tags": _document_tags(doc_id),
                    "matches": [],
                }
                doc_groups[doc_id] = group
                doc_order.append(doc_id)
            if len(group["matches"]) >= max_matches_per_doc:
                continue
            group["matches"].append({"page": r["page_number"], "snippet": r["snippet"]})
        for doc_id in doc_order:
            doc_groups[doc_id]["matches"].sort(key=lambda m: m["page"])
            results.append(doc_groups[doc_id])
    else:
        doc_ids = tag_doc_ids if tag_doc_ids is not None else None
        query = "SELECT * FROM documents"
        clauses = []
        params: list = []
        if doc_ids is not None:
            if not doc_ids:
                return {"results": []}
            placeholders = ",".join("?" * len(doc_ids))
            clauses.append(f"id IN ({placeholders})")
            params.extend(doc_ids)
        if read_status:
            clauses.append("read_status = ?")
            params.append(read_status)
        if ocr_status:
            clauses.append("ocr_status = ?")
            params.append(ocr_status)
        if clauses:
            query += " WHERE " + " AND ".join(clauses)
        # Year sort pulls the year out of the "Autor (Jahr) Titel" filename
        # convention in Python (SQLite has no regex support), so it's sorted
        # here rather than with ORDER BY; everything else stays in SQL.
        query += " ORDER BY id DESC" if sort == "added_desc" else " ORDER BY title"
        query += " LIMIT 200"
        docs = CONN.execute(query, tuple(params)).fetchall()
        if sort in ("year_asc", "year_desc"):
            def _year_sort_key(d):
                year = _extract_year(d["title"])
                if year is None:
                    return (1, 0)  # undated documents always sort last
                return (0, -year if sort == "year_desc" else year)
            docs = sorted(docs, key=_year_sort_key)
        for doc in docs:
            results.append(
                {
                    "id": doc["id"],
                    "title": doc["title"],
                    "filename": doc["filename"],
                    "ocr_status": doc["ocr_status"],
                    "read_status": doc["read_status"],
                    "tags": _document_tags(doc["id"]),
                    "matches": [],
                }
            )

    return {"results": results}


@app.get("/api/documents/{doc_id}/snippet")
def expanded_snippet(doc_id: int, page: int, q: str):
    prefix = _get_setting("prefix_search") == "1"
    fts_query = _sanitize_fts_query(q, prefix=prefix)
    row = CONN.execute(
        """SELECT snippet(pages_fts, 0, '<mark>', '</mark>', '…', 60) AS snippet
           FROM pages_fts WHERE pages_fts MATCH ? AND document_id = ? AND page_number = ?""",
        (fts_query, doc_id, page),
    ).fetchone()
    if not row:
        raise HTTPException(404, "not found")
    return {"snippet": row["snippet"]}


@app.get("/api/tags")
def list_tags():
    rows = CONN.execute(
        """SELECT t.name, COUNT(dt.document_id) AS count FROM tags t
           LEFT JOIN document_tags dt ON dt.tag_id = t.id
           GROUP BY t.id ORDER BY t.name"""
    ).fetchall()
    return {"tags": [{"name": r["name"], "count": r["count"]} for r in rows]}


@app.post("/api/documents/{doc_id}/tags")
def add_tag(doc_id: int, body: TagBody):
    name = body.name.strip().lower()
    if not name:
        raise HTTPException(400, "tag name required")
    CONN.execute("INSERT OR IGNORE INTO tags (name) VALUES (?)", (name,))
    tag_id = CONN.execute("SELECT id FROM tags WHERE name = ?", (name,)).fetchone()["id"]
    CONN.execute(
        "INSERT OR IGNORE INTO document_tags (document_id, tag_id) VALUES (?, ?)",
        (doc_id, tag_id),
    )
    CONN.commit()
    return {"tags": _document_tags(doc_id)}


@app.delete("/api/documents/{doc_id}/tags/{name}")
def remove_tag(doc_id: int, name: str):
    CONN.execute(
        """DELETE FROM document_tags WHERE document_id = ? AND tag_id =
           (SELECT id FROM tags WHERE name = ?)""",
        (doc_id, name.strip().lower()),
    )
    CONN.commit()
    return {"tags": _document_tags(doc_id)}


@app.delete("/api/tags/{name}")
def delete_tag(name: str):
    """Deletes the tag everywhere (not just from one document) — foreign keys
    are on, so document_tags rows referencing it are removed automatically."""
    CONN.execute("DELETE FROM tags WHERE name = ?", (name.strip().lower(),))
    CONN.commit()
    return {"ok": True}


def _run_ocr_job(doc_id: int, path: Path):
    JOB_STATE["ocr_running"].add(doc_id)
    try:
        ocr.run_ocr(path, doc_id=doc_id)
        CONN.execute("UPDATE documents SET ocr_status = 'done' WHERE id = ?", (doc_id,))
        CONN.commit()
        indexer.reindex_document(CONN, doc_id, path)
    except Exception:
        CONN.execute("UPDATE documents SET ocr_status = 'failed' WHERE id = ?", (doc_id,))
        CONN.commit()
    finally:
        JOB_STATE["ocr_running"].discard(doc_id)


@app.post("/api/documents/{doc_id}/ocr")
def trigger_ocr(doc_id: int, background_tasks: BackgroundTasks):
    row = CONN.execute("SELECT path FROM documents WHERE id = ?", (doc_id,)).fetchone()
    if not row:
        raise HTTPException(404, "document not found")
    if doc_id in JOB_STATE["ocr_running"]:
        return {"status": "already_running"}
    CONN.execute("UPDATE documents SET ocr_status = 'running' WHERE id = ?", (doc_id,))
    CONN.commit()
    background_tasks.add_task(_run_ocr_job, doc_id, Path(row["path"]))
    return {"status": "started"}


@app.post("/api/ocr/batch")
def trigger_ocr_batch(background_tasks: BackgroundTasks):
    rows = CONN.execute(
        "SELECT id, path FROM documents WHERE ocr_status IN ('needed', 'failed')"
    ).fetchall()
    triggered = []
    for row in rows:
        doc_id = row["id"]
        if doc_id in JOB_STATE["ocr_running"]:
            continue
        CONN.execute("UPDATE documents SET ocr_status = 'running' WHERE id = ?", (doc_id,))
        triggered.append(doc_id)
        background_tasks.add_task(_run_ocr_job, doc_id, Path(row["path"]))
    CONN.commit()
    return {"triggered": triggered}


@app.patch("/api/documents/{doc_id}/read-status")
def set_read_status(doc_id: int, body: ReadStatusBody):
    if body.status not in db.READ_STATUSES:
        raise HTTPException(400, f"status must be one of {db.READ_STATUSES}")
    row = CONN.execute("SELECT id FROM documents WHERE id = ?", (doc_id,)).fetchone()
    if not row:
        raise HTTPException(404, "document not found")
    CONN.execute("UPDATE documents SET read_status = ? WHERE id = ?", (body.status, doc_id))
    CONN.commit()
    return {"read_status": body.status}


@app.get("/api/settings")
def get_settings():
    rows = {r["key"]: r["value"] for r in CONN.execute("SELECT key, value FROM settings")}
    return {**DEFAULT_SETTINGS, **rows}


@app.post("/api/settings")
def set_setting(body: SettingBody):
    CONN.execute(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (body.key, body.value),
    )
    CONN.commit()
    return get_settings()


@app.get("/api/documents/{doc_id}/rename-suggestion")
def rename_suggestion(doc_id: int):
    row = CONN.execute("SELECT path FROM documents WHERE id = ?", (doc_id,)).fetchone()
    if not row:
        raise HTTPException(404, "document not found")
    path = Path(row["path"])
    try:
        suggestion = rename_mod.suggest_filename(path)
    except Exception:
        suggestion = path.name
    return {"current_filename": path.name, "suggested_filename": suggestion}


@app.post("/api/documents/{doc_id}/rename")
def rename_document(doc_id: int, body: RenameBody):
    row = CONN.execute("SELECT path FROM documents WHERE id = ?", (doc_id,)).fetchone()
    if not row:
        raise HTTPException(404, "document not found")
    old_path = Path(row["path"])
    if not old_path.exists():
        raise HTTPException(404, "file missing on disk")
    new_path = rename_mod.rename_file(old_path, body.filename)
    CONN.execute(
        "UPDATE documents SET path = ?, filename = ? WHERE id = ?",
        (str(new_path), new_path.name, doc_id),
    )
    CONN.commit()
    return {"path": str(new_path), "filename": new_path.name}


@app.post("/api/documents/{doc_id}/open")
def open_document(doc_id: int):
    row = CONN.execute("SELECT path FROM documents WHERE id = ?", (doc_id,)).fetchone()
    if not row:
        raise HTTPException(404, "document not found")
    subprocess.run(["open", row["path"]])
    return {"status": "ok"}


@app.get("/api/documents/{doc_id}/file")
def get_document_file(doc_id: int):
    row = CONN.execute("SELECT path, filename FROM documents WHERE id = ?", (doc_id,)).fetchone()
    if not row:
        raise HTTPException(404, "document not found")
    return FileResponse(row["path"], media_type="application/pdf", filename=row["filename"])


app.mount("/", StaticFiles(directory=str(PROJECT_ROOT / "frontend"), html=True), name="frontend")
