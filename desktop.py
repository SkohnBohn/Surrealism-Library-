import threading

import uvicorn
import webview

from backend.config import load_config
from backend.main import app

CONFIG = load_config()


def _run_server():
    config = uvicorn.Config(app, host="127.0.0.1", port=CONFIG["port"], log_level="warning")
    server = uvicorn.Server(config)
    server.run()


if __name__ == "__main__":
    thread = threading.Thread(target=_run_server, daemon=True)
    thread.start()

    webview.create_window(
        "Surrealismus-Bibliothek",
        f"http://127.0.0.1:{CONFIG['port']}",
        width=1000,
        height=760,
        min_size=(700, 500),
        text_select=True,
    )
    webview.start()
