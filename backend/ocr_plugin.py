import threading

from ocrmypdf import hookimpl

_local = threading.local()
PROGRESS_LOCK = threading.Lock()
PROGRESS_STORE: dict = {}


def set_current_doc(doc_id) -> None:
    _local.doc_id = doc_id


def clear_current_doc(doc_id) -> None:
    with PROGRESS_LOCK:
        PROGRESS_STORE.pop(doc_id, None)


def get_progress(doc_id):
    with PROGRESS_LOCK:
        return PROGRESS_STORE.get(doc_id)


class CallbackProgressBar:
    def __init__(self, *, total=None, desc=None, unit=None, disable=False, **kwargs):
        self.total = total
        self.current = 0
        self.desc = desc
        self.doc_id = getattr(_local, "doc_id", None)

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def update(self, n=1, *, completed=None):
        if completed is not None:
            self.current = completed
        else:
            self.current += n or 0
        if self.doc_id is None:
            return
        percent = round(self.current / self.total * 100) if self.total else None
        with PROGRESS_LOCK:
            PROGRESS_STORE[self.doc_id] = {"desc": self.desc, "percent": percent}


@hookimpl
def get_progressbar_class():
    return CallbackProgressBar
