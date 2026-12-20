# Surrealismus-Bibliothek

Lokale, offline Volltextsuche über deine PDF-Paper. Keine Cloud, kein
Browser nötig — läuft als eigenes Fenster (native Desktop-App via
pywebview), Original-PDFs bleiben in ihrem bestehenden Finder-Ordner.

## Einrichten

1. `config.example.json` nach `config.json` kopieren und darin den Pfad zu
   deinem PDF-Ordner eintragen (`pdf_folder`). `config.json` ist bewusst
   in `.gitignore`, damit dein persönlicher Pfad nicht im Repo landet.
2. Starten:

   ```bash
   ./run.sh
   ```

   Beim ersten Start wird automatisch eine Python-venv angelegt und die
   Abhängigkeiten installiert. Danach öffnet sich ein eigenes App-Fenster
   (kein Browser-Tab) mit der Bibliothek.

3. In der App auf "Ordner scannen" klicken, um die Bibliothek zu indexieren.

## Benutzung

- **Suche**: Volltextsuche über alle indexierten PDFs, mit Hervorhebung der
  Treffer und Seitenangabe. Ein Klick auf einen Titel öffnet die Datei in
  Preview (oder deinem Standard-PDF-Viewer).
- **Tags**: Über "+ tag" an jedem Dokument manuell vergeben. Ein Tag gilt
  immer für das gesamte PDF, nicht für die einzelne Textstelle/Seite des
  Suchtreffers — über das Dropdown oben nach Tag filterbar.
- **OCR**: Dokumente ohne (ausreichende) Textebene werden beim Scannen
  automatisch erkannt ("OCR starten"-Button). Ein Klick führt lokal
  `ocrmypdf` aus und fügt eine unsichtbare, durchsuchbare Textebene in die
  PDF ein. Vor dem ersten OCR-Lauf wird automatisch ein Backup der
  Originaldatei als `<name>.pdf.orig` im selben Ordner angelegt.
- **Erneut scannen**: Button "Ordner scannen" erkennt neue, geänderte und
  gelöschte Dateien (über Dateigröße + Änderungsdatum) und indexiert nur
  das Nötige neu.

## Voraussetzungen

- Python 3
- `tesseract`, `ocrmypdf`, `ghostscript` (für die OCR-Funktion), z. B. via
  Homebrew: `brew install tesseract ocrmypdf ghostscript`
- `pywebview` + `pyobjc` (für das native App-Fenster, wird über
  `requirements.txt` installiert)

## Architektur

- **Speicher**: SQLite mit FTS5-Volltextindex (`data/library.db`), eine
  Zeile pro Seite für präzise Trefferausschnitte.
- **Indexer**: `backend/indexer.py` extrahiert Text mit PyMuPDF, erkennt
  anhand der durchschnittlichen Zeichenzahl pro Seite, ob ein Dokument
  wahrscheinlich gescannt ist.
- **OCR**: `backend/ocr.py` ruft `ocrmypdf --skip-text` lokal auf.
- **Backend**: FastAPI (`backend/main.py`), reine JSON-API unter `/api/*`.
- **Frontend**: eine einzelne statische HTML-Seite mit Vanilla-JS, kein
  Build-Schritt.
- **Desktop-Fenster**: `desktop.py` startet das FastAPI-Backend im
  Hintergrund-Thread und öffnet ein natives Fenster darüber (pywebview) —
  kein Browser-Tab. Lässt sich später mit `pyinstaller` zu einer
  eigenständigen `.app` bündeln, ohne Code-Änderung.

## Spätere Erweiterung (noch nicht gebaut)

Tags könnten später automatisch per LLM-Aufruf aus dem Volltext
vorgeschlagen werden — die Datenbankstruktur (`tags`, `document_tags`)
ist dafür bereits vorbereitet.
