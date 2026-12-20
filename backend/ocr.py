import shutil
import subprocess
import tempfile
from pathlib import Path


class OcrError(RuntimeError):
    pass


def run_ocr(path: Path) -> None:
    """Runs ocrmypdf on the given PDF, adding a text layer to image-only pages.
    Keeps a one-time backup (<name>.pdf.orig) before the first OCR run."""
    backup_path = path.with_suffix(path.suffix + ".orig")
    if not backup_path.exists():
        shutil.copy2(path, backup_path)

    with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
        tmp_path = Path(tmp.name)

    try:
        result = subprocess.run(
            ["ocrmypdf", "--skip-text", "--output-type", "pdf", str(path), str(tmp_path)],
            capture_output=True,
            text=True,
            timeout=1800,
        )
        if result.returncode != 0:
            raise OcrError(result.stderr.strip() or "ocrmypdf failed")
        shutil.move(str(tmp_path), str(path))
    finally:
        tmp_path.unlink(missing_ok=True)
