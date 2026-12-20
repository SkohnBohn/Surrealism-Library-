import sqlite3
from pathlib import Path
from typing import Iterable, Union

import pymupdf as fitz

OCR_NEEDED_AVG_CHARS = 30  # below this avg chars/page, a document is flagged as scanned


def _extract_pages(path: Path) -> list[str]:
    doc = fitz.open(path)
    try:
        return [page.get_text("text") for page in doc]
    finally:
        doc.close()


def _title_from_metadata(path: Path) -> str:
    doc = fitz.open(path)
    try:
        title = (doc.metadata or {}).get("title", "").strip()
    finally:
        doc.close()
    return title or path.stem


def _iter_pdf_files(folder: Path):
    for path in sorted(folder.rglob("*.pdf")):
        if path.name.startswith("."):
            continue
        yield path


def scan_folder(conn: sqlite3.Connection, pdf_folders: Union[Path, Iterable[Path]]) -> dict:
    if isinstance(pdf_folders, (str, Path)):
        pdf_folders = [pdf_folders]

    added = updated = removed = errors = 0
    seen_paths = set()

    for folder in pdf_folders:
        folder = Path(folder)
        if not folder.exists():
            continue
        for path in _iter_pdf_files(folder):
            seen_paths.add(str(path))
            stat = path.stat()
            row = conn.execute(
                "SELECT id, size, mtime FROM documents WHERE path = ?", (str(path),)
            ).fetchone()

            if row and row["size"] == stat.st_size and row["mtime"] == stat.st_mtime:
                continue  # unchanged, skip re-extraction

            try:
                pages = _extract_pages(path)
                title = _title_from_metadata(path)
            except Exception:
                errors += 1
                continue

            total_chars = sum(len(p.strip()) for p in pages)
            avg_chars = total_chars / max(len(pages), 1)
            ocr_status = "needed" if avg_chars < OCR_NEEDED_AVG_CHARS else "not_needed"

            if row:
                doc_id = row["id"]
                conn.execute(
                    """UPDATE documents SET filename=?, title=?, size=?, mtime=?, page_count=?,
                       ocr_status=?, indexed_at=datetime('now') WHERE id=?""",
                    (path.name, title, stat.st_size, stat.st_mtime, len(pages), ocr_status, doc_id),
                )
                conn.execute("DELETE FROM pages_fts WHERE document_id = ?", (doc_id,))
                updated += 1
            else:
                cur = conn.execute(
                    """INSERT INTO documents (path, filename, title, size, mtime, page_count,
                       ocr_status, indexed_at) VALUES (?,?,?,?,?,?,?,datetime('now'))""",
                    (str(path), path.name, title, stat.st_size, stat.st_mtime, len(pages), ocr_status),
                )
                doc_id = cur.lastrowid
                added += 1

            conn.executemany(
                "INSERT INTO pages_fts (text, document_id, page_number) VALUES (?,?,?)",
                [(text, doc_id, i + 1) for i, text in enumerate(pages)],
            )

    existing_paths = {r["path"] for r in conn.execute("SELECT path FROM documents")}
    for stale_path in existing_paths - seen_paths:
        doc_id_row = conn.execute("SELECT id FROM documents WHERE path = ?", (stale_path,)).fetchone()
        if doc_id_row:
            conn.execute("DELETE FROM pages_fts WHERE document_id = ?", (doc_id_row["id"],))
            conn.execute("DELETE FROM documents WHERE id = ?", (doc_id_row["id"],))
            removed += 1

    conn.commit()
    return {"added": added, "updated": updated, "removed": removed, "errors": errors}


def reindex_document(conn: sqlite3.Connection, doc_id: int, path: Path) -> None:
    pages = _extract_pages(path)
    total_chars = sum(len(p.strip()) for p in pages)
    avg_chars = total_chars / max(len(pages), 1)
    ocr_status = "needed" if avg_chars < OCR_NEEDED_AVG_CHARS else "done"
    stat = path.stat()

    conn.execute("DELETE FROM pages_fts WHERE document_id = ?", (doc_id,))
    conn.executemany(
        "INSERT INTO pages_fts (text, document_id, page_number) VALUES (?,?,?)",
        [(text, doc_id, i + 1) for i, text in enumerate(pages)],
    )
    conn.execute(
        """UPDATE documents SET size=?, mtime=?, page_count=?, ocr_status=?,
           indexed_at=datetime('now') WHERE id=?""",
        (stat.st_size, stat.st_mtime, len(pages), ocr_status, doc_id),
    )
    conn.commit()
