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

    added = updated = removed = errors = renamed = 0
    seen_paths = set()
    unmatched_files = []  # files on disk with no DB row at their current path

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

            if not row:
                # Might be a file renamed/moved outside the app (e.g. in Finder), not
                # a genuinely new one: try to match it to a missing DB row by content
                # signature (size + mtime) before falling through to "added" below.
                # A plain rename changes neither on APFS/HFS+, only the path does.
                unmatched_files.append((path, stat))
                continue

            try:
                pages = _extract_pages(path)
                title = _title_from_metadata(path)
            except Exception:
                errors += 1
                continue

            total_chars = sum(len(p.strip()) for p in pages)
            avg_chars = total_chars / max(len(pages), 1)
            ocr_status = "needed" if avg_chars < OCR_NEEDED_AVG_CHARS else "not_needed"

            doc_id = row["id"]
            conn.execute(
                """UPDATE documents SET filename=?, title=?, size=?, mtime=?, page_count=?,
                   ocr_status=?, indexed_at=datetime('now') WHERE id=?""",
                (path.name, title, stat.st_size, stat.st_mtime, len(pages), ocr_status, doc_id),
            )
            conn.execute("DELETE FROM pages_fts WHERE document_id = ?", (doc_id,))
            updated += 1

            conn.executemany(
                "INSERT INTO pages_fts (text, document_id, page_number) VALUES (?,?,?)",
                [(text, doc_id, i + 1) for i, text in enumerate(pages)],
            )

    # Rows whose stored path wasn't seen on disk this scan: either genuinely removed,
    # or renamed/moved outside the app (Finder, say). Match those against files that
    # didn't match any existing path by content signature (size + mtime, which a plain
    # rename on APFS/HFS+ changes neither of) before concluding they were deleted —
    # otherwise a Finder rename would wipe out that document's tags and read status
    # and re-add it from scratch under a new id.
    existing_rows = {
        r["path"]: r
        for r in conn.execute("SELECT id, path, size, mtime FROM documents").fetchall()
    }
    missing_paths = set(existing_rows) - seen_paths
    missing_by_signature: dict[tuple, list[str]] = {}
    for p in missing_paths:
        r = existing_rows[p]
        missing_by_signature.setdefault((r["size"], r["mtime"]), []).append(p)

    still_unmatched = []
    for path, stat in unmatched_files:
        candidates = missing_by_signature.get((stat.st_size, stat.st_mtime))
        if not candidates:
            still_unmatched.append((path, stat))
            continue
        old_path = candidates.pop()
        if not candidates:
            del missing_by_signature[(stat.st_size, stat.st_mtime)]
        missing_paths.discard(old_path)
        doc_id = existing_rows[old_path]["id"]
        try:
            title = _title_from_metadata(path)
        except Exception:
            title = path.stem
        conn.execute(
            "UPDATE documents SET path=?, filename=?, title=? WHERE id=?",
            (str(path), path.name, title, doc_id),
        )
        renamed += 1

    for path, stat in still_unmatched:
        try:
            pages = _extract_pages(path)
            title = _title_from_metadata(path)
        except Exception:
            errors += 1
            continue
        total_chars = sum(len(p.strip()) for p in pages)
        avg_chars = total_chars / max(len(pages), 1)
        ocr_status = "needed" if avg_chars < OCR_NEEDED_AVG_CHARS else "not_needed"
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

    for stale_path in missing_paths:
        doc_id = existing_rows[stale_path]["id"]
        conn.execute("DELETE FROM pages_fts WHERE document_id = ?", (doc_id,))
        conn.execute("DELETE FROM documents WHERE id = ?", (doc_id,))
        removed += 1

    conn.commit()
    return {"added": added, "updated": updated, "renamed": renamed, "removed": removed, "errors": errors}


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
