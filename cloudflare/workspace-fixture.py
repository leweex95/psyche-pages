"""Synthetic cross-repository test adapter. NEVER deployed or used with real data."""
from copy import deepcopy
import os
from pathlib import Path
import ssl
import sys
import time
import tempfile
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, ProxyHandler, HTTPSHandler

ROOT = Path(__file__).resolve().parents[1] / "backend-fixture"
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(ROOT / "tests" / "unit"))
import dotenv
dotenv.load_dotenv = lambda: None

from psyche import web
from psyche.cloud_bridge import NoRedirect
from psyche.config import Config
from psyche.remote_bridge import RemoteBridgeClient
from psyche.remote_crypto import ReplayGuard
from psyche.remote_workspace import RemoteApplication
from psyche import model_setup
from test_web import FakeDB

local = sys.argv[1]
assert urlsplit(local).scheme == "https" and urlsplit(local).hostname == "127.0.0.1"
for name in ("DEEPSEEK_API_KEY", "OPENAI_API_KEY", "VIO_API_KEY", "VIO_BASE_URL", "VIO_AGENT"):
    os.environ.pop(name, None)


class TestOpener:
    def __init__(self):
        # TLS bypass applies only to the fixture loopback HTTPS certificate.
        self.opener = build_opener(ProxyHandler({}), NoRedirect(),
                                   HTTPSHandler(context=ssl._create_unverified_context()))

    def open(self, request, timeout):
        target = urlsplit(request.full_url)
        assert target.scheme == "https" and target.hostname == "psyche-private.fixture.workers.dev"
        assert target.path in {"/bridge/poll", "/bridge/ack", "/bridge/workspace/poll", "/bridge/workspace/result"}
        mapped = Request(local + target.path, data=request.data, method=request.method,
                         headers=dict(request.header_items()))
        return self.opener.open(mapped, timeout=timeout)


class TestDB(FakeDB):
    def __init__(self):
        super().__init__()
        self.relation = None

    def list_memory_relations(self, status):
        return [self.relation] if self.relation else []

    def review_memory_relation(self, mid, accept):
        if not self.relation or self.relation[0] != mid:
            return False
        row = list(self.relation)
        row[11] = "accepted" if accept else "dismissed"
        self.relation = tuple(row)
        return True


db = TestDB()
store = {}


def read(path):
    return deepcopy(store.get(str(path)))


def write(path, data):
    store[str(path)] = deepcopy(data)


async def probe(config):
    return {"generation": True, "streaming": True, "structured": True,
            "safety": True, "model_match": True, "extraction": True,
            "verification": True, "consolidation": True, "ready": True}


async def turn(config, store, sid, message):
    store.messages.extend([{"role": "user", "content": message},
                           {"role": "assistant", "content": "Synthetic response."}])


async def extract(config, store, doc, progress=None):
    if progress is not None:
        progress(0, 1)
    store.add_memory_with_provenance("Synthetic extracted memory.", "preference", doc[0],
                                     "imported_document", doc[2], "pending")
    if progress is not None:
        progress(1, 1)
    return {"added": 1, "chunks_failed": 0, "chunks_total": 1, "chunks_completed": 1}


async def connections(config, store, document_id, offset, limit, progress):
    ids = list(store.memories)
    if len(ids) >= 2:
        store.relation = ("synthetic-relation", ids[0], "", ids[1], "", "RELATED",
                          "undirected", "", "", "", "inferred", "pending", "Synthetic rationale.")
    progress(1, 1)
    return {"processed": 1, "total": 1, "count": 1, "next_offset": None}


web.extract_document = extract
web.suggest_document_connections = connections
base = Config()
# Exercise a host with automatic extraction enabled: the browser must still
# obtain explicit consent instead of prechecking the extraction control.
base.extraction.async_enabled = True
budget_directory = tempfile.TemporaryDirectory(prefix="psyche-browser-budget-")
app = RemoteApplication(path=Path(budget_directory.name) / "synthetic-vault", read=read, write=write,
                        base_config=lambda: base.model_copy(deep=True),
                        database=lambda path: db, probe=probe)
model_setup.prepare = lambda config, body: {"ready": True, "selected": {
    key: body[key] for key in ("stt_model", "english_voice", "hungarian_voice", "embedding_model")}}
app.app.turn = turn
guard = ReplayGuard(Path("synthetic-replay"), read, write)
client = RemoteBridgeClient("https://psyche-private.fixture.workers.dev", "B" * 43,
                            bytes(range(32)), app=app, guard=guard, opener=TestOpener())
class BrowserVoiceFixture:
    # Browser test supplies generated audio and a synthetic encrypted WS peer.
    # Never invoke speech models, providers or real database from this adapter.
    active = False

    def prepare(self, ident, body):
        assert body["mode"] in {"test", "conversation"} and body["consent"] is True
        if body["mode"] == "conversation":
            app.check_cloud(body, "/api/turn")
        else:
            assert body["auto_extract"] is False
        return {"id": ident, "mode": body["mode"], "max_seconds": 900}

client.voice = BrowserVoiceFixture()
try:
    while True:
        client.step()
        time.sleep(0.08)
except KeyboardInterrupt:
    pass
finally:
    client.executor.shutdown(wait=True)
    app.close()
    budget_directory.cleanup()
