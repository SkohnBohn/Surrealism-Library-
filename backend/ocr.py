import shutil
import tempfile
from pathlib import Path

import ocrmypdf

from . import ocr_plugin


class OcrError(RuntimeError):
    pass


def run_ocr(path: Path, doc_id: int | None = None) -> None:
    """Runs ocrmypdf on the given PDF, adding a text layer to image-only pages.
    Keeps a one-time backup (<name>.pdf.orig) before the first OCR run.
    While running, progress is reported through ocr_plugin for the given doc_id."""
    backup_path = path.with_suffix(path.suffix + ".orig")
    if not backup_path.exists():
        shutil.copy2(path, backup_path)

    with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
        tmp_path = Path(tmp.name)

    if doc_id is not None:
        ocr_plugin.set_current_doc(doc_id)
    try:
        ocrmypdf.ocr(
            str(path),
            str(tmp_path),
            skip_text=True,
            plugins=["backend.ocr_plugin"],
            progress_bar=True,
        )
        shutil.move(str(tmp_path), str(path))
    except Exception as e:
        raise OcrError(str(e)) from e
    finally:
        tmp_path.unlink(missing_ok=True)
        if doc_id is not None:
            ocr_plugin.clear_current_doc(doc_id)
