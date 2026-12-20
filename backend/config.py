import json
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
CONFIG_PATH = PROJECT_ROOT / "config.json"
DB_PATH = PROJECT_ROOT / "data" / "library.db"


def _raw_folder_list(raw: dict) -> list[str]:
    folders = raw.get("pdf_folders")
    if folders:
        return list(folders)
    if raw.get("pdf_folder"):
        return [raw["pdf_folder"]]
    return []


def load_config() -> dict:
    with open(CONFIG_PATH, "r", encoding="utf-8") as f:
        raw = json.load(f)
    cfg = dict(raw)
    cfg["pdf_folders"] = [Path(f).expanduser().resolve() for f in _raw_folder_list(raw)]
    return cfg


def add_pdf_folder(new_folder: str) -> list[str]:
    with open(CONFIG_PATH, "r", encoding="utf-8") as f:
        raw = json.load(f)
    folders = _raw_folder_list(raw)
    if new_folder not in folders:
        folders.append(new_folder)
    raw["pdf_folders"] = folders
    raw.pop("pdf_folder", None)
    with open(CONFIG_PATH, "w", encoding="utf-8") as f:
        json.dump(raw, f, indent=2, ensure_ascii=False)
        f.write("\n")
    return folders
