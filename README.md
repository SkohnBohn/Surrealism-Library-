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

- **Übersicht**: Startscreen mit Kennzahlen (gesamt/ungelesen/teils/gelesen),
  Ordner-Info + Scan-Button, OCR-Status und den Sucheinstellungen. Ein Klick
  auf eine Kachel springt gefiltert in die Suche. Mit `Cmd+←`/`Cmd+→`
  zwischen Übersicht und Suche vor-/zurückspringen (wie Browser-Historie).
- **Mehrere Ordner**: Das kleine "+" im Ordner-Panel fügt einen weiteren
  PDF-Ordner hinzu, der ab dem nächsten Scan mit durchsucht wird.
- **OCR für alle**: Im OCR-Panel der Übersicht startet "OCR für alle starten"
  die Texterkennung lokal für alle Dokumente, die sie brauchen, in einem
  Rutsch (statt einzeln in der Suche). Während ein OCR-Lauf läuft, zeigt das
  OCR-Panel pro Dokument einen Fortschrittsbalken mit Prozentangabe und
  aktuellem Arbeitsschritt (z. B. "OCR 42%", "PDF/A conversion 80%").
- **Suche**: Volltextsuche über alle indexierten PDFs, mit Hervorhebung der
  Treffer und Seitenangabe. Ein Klick auf einen Titel öffnet die Datei in
  Preview (oder deinem Standard-PDF-Viewer). Oben filterbar nach Tag und
  Lesestatus.
- **Lesestatus**: Jedes Dokument hat einen Status ungelesen/teils
  gelesen/gelesen. Ein Klick auf den Badge schaltet zum nächsten Status
  weiter. Über die Filter-Pillen in der Suche lässt sich z. B. nur nach
  bereits gelesenen Papern suchen.
- **Umbenennen**: "umbenennen" bei einem Treffer schlägt anhand der
  PDF-Metadaten (Autor, Titel, Jahr) einen Dateinamen im Format
  `Nachname, Vorname (Jahr): Titel.pdf` vor. Der Vorschlag ist frei editierbar,
  bevor er bestätigt wird; erst dann wird die Datei im Ordner umbenannt.
  Fehlen Metadaten, wird der aktuelle Dateiname als Ausgangspunkt genutzt.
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

## Wie die Volltextsuche funktioniert

- **Groß-/Kleinschreibung**: spielt keine Rolle, wird immer ignoriert.
- **Akzente** (é, è, ä, ü …): werden beim Indexieren entfernt/normalisiert,
  "Resume" findet also auch "Résumé" und umgekehrt. Immer aktiv.
- **Mehrere Wörter**: werden als UND verknüpft — alle müssen auf derselben
  Seite vorkommen (keine Reihenfolge nötig).
- **Wortanfänge/Präfixsuche** (einstellbar in der Übersicht): standardmäßig
  aus. Aktiviert, findet "surreal" auch "surrealistisch", "surrealism" etc.
  Kein automatisches Stemming (keine Erkennung von Pluralformen,
  Konjugationen o. Ä.), damit mehrsprachige Treffer (DE/EN/FR) nicht
  verfälscht werden.
- **Nur Dateiname/Titel durchsuchen** (einstellbar): überspringt den
  Volltext komplett und sucht nur im Titel/Dateinamen — schnell, wenn du
  dich an einen Teil des Dateinamens erinnerst.
- **Alle Fundstellen zeigen** (einstellbar): zeigt standardmäßig nur die
  beste Textstelle pro Dokument. Aktiviert, erscheinen alle Fundstellen eines
  Dokuments gruppiert unter dem jeweiligen Dokument und nach Seitenzahl
  sortiert — nützlich, wenn ein Begriff mehrfach in einem Paper vorkommt und
  du alle Stellen sehen willst. Das Limit pro Dokument ist einstellbar
  (10/30/100/unbegrenzt) — falls viele Fundstellen die App spürbar
  verlangsamen, einfach kleiner stellen. Dokumente mit mehr als 5
  Fundstellen sind standardmäßig eingeklappt (nur Titel sichtbar) und lassen
  sich per Klick auf den Pfeil wieder aufklappen.
- **Was es (noch) nicht gibt**, als mögliche spätere Stufen: Wortstamm-Suche
  pro Sprache, Tippfehler-Toleranz (Fuzzy-Suche), Phrasensuche mit
  Anführungszeichen, ODER-Verknüpfung, eigene Synonymlisten. Bewusst noch
  nicht gebaut, um die Suche einfach zu halten — bei Bedarf einzeln
  nachrüstbar.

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
