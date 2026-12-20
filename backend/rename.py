import re
from pathlib import Path

import pymupdf as fitz

_INVALID_CHARS = re.compile(r"[/\x00]")


def _split_author(author: str) -> str:
    author = author.strip()
    if not author:
        return ""
    if "," in author:
        return author
    parts = author.split()
    if len(parts) < 2:
        return author
    last = parts[-1]
    first = " ".join(parts[:-1])
    return f"{last}, {first}"


def _year_from_metadata(meta: dict) -> str:
    for key in ("creationDate", "modDate"):
        value = (meta.get(key) or "").strip()
        m = re.search(r"D:(\d{4})", value)
        if m:
            return m.group(1)
    return ""


def suggest_filename(path: Path) -> str:
    doc = fitz.open(path)
    try:
        meta = doc.metadata or {}
    finally:
        doc.close()

    author = _split_author(meta.get("author", "") or "")
    title = (meta.get("title", "") or "").strip() or path.stem
    year = _year_from_metadata(meta)

    if author and year:
        name = f"{author} ({year}): {title}"
    elif author:
        name = f"{author}: {title}"
    else:
        name = title

    name = sanitize_filename(name)
    return name + path.suffix


def sanitize_filename(name: str) -> str:
    name = _INVALID_CHARS.sub("-", name).strip()
    return re.sub(r"\s+", " ", name)


def rename_file(old_path: Path, new_filename: str) -> Path:
    new_filename = sanitize_filename(new_filename)
    if not new_filename.lower().endswith(".pdf"):
        new_filename += ".pdf"
    new_path = old_path.parent / new_filename

    counter = 1
    stem, suffix = new_path.stem, new_path.suffix
    while new_path.exists() and new_path != old_path:
        new_path = old_path.parent / f"{stem} ({counter}){suffix}"
        counter += 1

    if new_path != old_path:
        old_path.rename(new_path)
        backup = old_path.with_suffix(old_path.suffix + ".orig")
        if backup.exists():
            backup.rename(new_path.with_suffix(new_path.suffix + ".orig"))
    return new_path
