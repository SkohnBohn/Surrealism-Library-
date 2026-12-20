import subprocess
import threading
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, HTTPException, BackgroundTasks
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import db, indexer, ocr
from .config import load_config, PROJECT_ROOT

app = FastAPI(title="Surrealismus-Bibliothek")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

CONFIG = load_config()
CONN = db.get_connection()
db.init_db(CONN)

JOB_LOCK = threading.Lock()
JOB_STATE = {"scanning": False, "last_scan": None, "ocr_running": set()}


class TagBody(BaseModel):
    name: str


def _document_tags(doc_id: int) -> list[str]:
    rows = CONN.execute(
        """SELECT t.name FROM tags t
           JOIN document_tags dt ON dt.tag_id = t.id
           WHERE dt.document_id = ? ORDER BY t.name""",
        (doc_id,),
    ).fetchall()
    return [r["name"] for r in rows]


def _sanitize_fts_query(q: str) -> str:
    terms = q.strip().split()
    escaped = ['"' + t.replace('"', '""') + '"' for t in terms]
    return " ".join(escaped)


@app.get("/api/status")
def get_status():
    total = CONN.execute("SELECT COUNT(*) c FROM documents").fetchone()["c"]
    needs_ocr = CONN.execute(
        "SELECT COUNT(*) c FROM documents WHERE ocr_status = 'needed'"
    ).fetchone()["c"]
    return {
        "total_documents": total,
        "needs_ocr": needs_ocr,
        "scanning": JOB_STATE["scanning"],
        "last_scan": JOB_STATE["last_scan"],
        "ocr_running": list(JOB_STATE["ocr_running"]),
        "pdf_folder": str(CONFIG["pdf_folder"]),
    }


def _run_scan():
    with JOB_LOCK:
        if JOB_STATE["scanning"]:
            return
        JOB_STATE["scanning"] = True
    try:
        result = indexer.scan_folder(CONN, CONFIG["pdf_folder"])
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
def search(q: str = "", tag: Optional[str] = None):
    tag_doc_ids: Optional[set] = None
    if tag:
        rows = CONN.execute(
            """SELECT dt.document_id FROM document_tags dt
               JOIN tags t ON t.id = dt.tag_id WHERE t.name = ?""",
            (tag,),
        ).fetchall()
        tag_doc_ids = {r["document_id"] for r in rows}

    results = []
    seen_docs = set()

    if q.strip():
        fts_query = _sanitize_fts_query(q)
        rows = CONN.execute(
            """SELECT document_id, page_number,
                      snippet(pages_fts, 0, '<mark>', '</mark>', '…', 14) AS snippet,
                      bm25(pages_fts) AS rank
               FROM pages_fts WHERE pages_fts MATCH ? ORDER BY rank LIMIT 400""",
            (fts_query,),
        ).fetchall()
        for r in rows:
            doc_id = r["document_id"]
            if doc_id in seen_docs:
                continue
            if tag_doc_ids is not None and doc_id not in tag_doc_ids:
                continue
            doc = CONN.execute("SELECT * FROM documents WHERE id = ?", (doc_id,)).fetchone()
            if not doc:
                continue
            seen_docs.add(doc_id)
            results.append(
                {
                    "id": doc_id,
                    "title": doc["title"],
                    "filename": doc["filename"],
                    "page": r["page_number"],
                    "snippet": r["snippet"],
                    "ocr_status": doc["ocr_status"],
                    "tags": _document_tags(doc_id),
                }
            )
            if len(results) >= 50:
                break
    else:
        doc_ids = tag_doc_ids if tag_doc_ids is not None else None
        query = "SELECT * FROM documents"
        params: tuple = ()
        if doc_ids is not None:
            if not doc_ids:
                return {"results": []}
            placeholders = ",".join("?" * len(doc_ids))
            query += f" WHERE id IN ({placeholders})"
            params = tuple(doc_ids)
        query += " ORDER BY title LIMIT 200"
        for doc in CONN.execute(query, params).fetchall():
            results.append(
                {
                    "id": doc["id"],
                    "title": doc["title"],
                    "filename": doc["filename"],
                    "page": None,
                    "snippet": None,
                    "ocr_status": doc["ocr_status"],
                    "tags": _document_tags(doc["id"]),
                }
            )

    return {"results": results}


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


def _run_ocr_job(doc_id: int, path: Path):
    JOB_STATE["ocr_running"].add(doc_id)
    try:
        ocr.run_ocr(path)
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


@app.post("/api/documents/{doc_id}/open")
def open_document(doc_id: int):
    row = CONN.execute("SELECT path FROM documents WHERE id = ?", (doc_id,)).fetchone()
    if not row:
        raise HTTPException(404, "document not found")
    subprocess.run(["open", row["path"]])
    return {"status": "ok"}


app.mount("/", StaticFiles(directory=str(PROJECT_ROOT / "frontend"), html=True), name="frontend")
