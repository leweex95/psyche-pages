"""Test-only real local speech bridge. Synthetic conversation provider/storage only."""
import json
import os
from pathlib import Path
import ssl
import socket
import sqlite3
import sys
import time
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, ProxyHandler, HTTPSHandler

from psyche.cloud_bridge import BridgeClient, NoRedirect
from psyche.config import Config
from psyche.remote_bridge import RemoteBridgeClient
from psyche.remote_crypto import ReplayGuard
from psyche.remote_voice import RemoteVoice, VoiceCipher, SpeechModelCache, local_components
from psyche.remote_workspace import RemoteApplication
from psyche import model_setup
from psyche.llm.base import ProviderCapabilities
from psyche.safety import SafetyAssessment
from psyche.memory.extractor import ExtractionResult
from psyche.memory.consolidation import ConsolidationBatchResult
from psyche.llm import cloud
from psyche.storage import database as storage
from websockets.asyncio.client import connect

ORIGIN = "https://psyche-private.fixture.workers.dev"
KEY = bytes(range(32))
PORT = int(sys.argv[1])
ROOT = Path(sys.argv[2]).resolve()
assert len(sys.argv) in (3, 4) and (len(sys.argv) == 3 or sys.argv[3] == "workspace-only")
WORKSPACE_ONLY = len(sys.argv) == 4
assert 1024 < PORT < 65536 and ROOT.is_dir()
if WORKSPACE_ONLY:
    assert not any(ROOT.iterdir()), "Workspace-only acceptance requires a fresh disposable root"
TLS = ssl._create_unverified_context()  # restricted to explicit loopback below
import dotenv
dotenv.load_dotenv = lambda *a, **k: None
for name in tuple(os.environ):
    if name.endswith("_API_KEY") or name.startswith(("VIO_", "OPENAI_BASE_URL")):
        os.environ.pop(name, None)
# No live provider traffic is permitted even if a fixture accidentally constructs one.
_original_connect = socket.socket.connect
_original_connect_ex = socket.socket.connect_ex

def _loopback_address(address):
    if isinstance(address, tuple):
        assert address[0] in {"127.0.0.1", "::1"}, "External network forbidden"

def loopback_connect(sock, address):
    _loopback_address(address)
    return _original_connect(sock, address)

def loopback_connect_ex(sock, address):
    _loopback_address(address)
    return _original_connect_ex(sock, address)

socket.socket.connect = loopback_connect
socket.socket.connect_ex = loopback_connect_ex
os.environ["DEEPSEEK_API_KEY"] = "synthetic-ci-only-key"


def emit(event, **metrics):
    print(json.dumps({"event": event, **metrics}, allow_nan=False), flush=True)


class LoopbackOpener:
    def __init__(self):
        self.opener = build_opener(ProxyHandler({}), NoRedirect(), HTTPSHandler(context=TLS))

    def open(self, request, timeout):
        target = urlsplit(request.full_url)
        assert target.scheme == "https" and target.netloc == urlsplit(ORIGIN).netloc
        assert target.path in {"/bridge/poll", "/bridge/ack", "/bridge/workspace/poll", "/bridge/workspace/result"}
        mapped = Request(f"https://127.0.0.1:{PORT}" + target.path, data=request.data,
                         method=request.method, headers={**dict(request.header_items()), "Host": target.hostname})
        # Windows hosted workerd has exhibited a 12.6 s loopback poll.
        # Avoid losing an atomic claim solely to local fixture scheduling.
        # This is test-only; never retry the poll or extend production deadlines.
        # Keep the browser operation and voice acceptance limits unchanged.
        local_poll = sys.platform == "win32" and target.path == "/bridge/workspace/poll"
        started = time.monotonic()
        try:
            return self.opener.open(mapped, timeout=max(timeout, 20) if local_poll else timeout)
        finally:
            elapsed = time.monotonic() - started
            if local_poll and elapsed > timeout:
                emit("fixture_slow_poll", elapsed_ms=round(elapsed * 1000),
                     production_deadline_ms=round(timeout * 1000))


class ObservedSocket:
    def __init__(self, socket, ident):
        self.socket = socket
        self.reader = VoiceCipher(KEY, ident, "up")

    def __getattr__(self, name):
        return getattr(self.socket, name)

    async def wait_closed(self):
        await self.socket.wait_closed()
        code = self.socket.close_code
        reason = self.socket.close_reason or ""
        # Only known categories, never peer reason text or connection metadata.
        emit("backend_socket_closed",
             code=code if type(code) is int and 1000 <= code <= 4999 else None,
             reason_class="keepalive_timeout" if reason == "keepalive ping timeout" else
             "relay_closed" if reason == "Voice connection closed" else
             "empty" if not reason else "other")

    async def send(self, packet):
        value = self.reader.open(packet)
        await self.socket.send(packet)
        if value.get("kind") == "event" and value.get("event") in {
            "turn_completed", "playback_interrupted", "speech_started", "playback_started"
        }:
            emit(value["event"], turn=value.get("turn"))
        elif value.get("kind") == "state" and value.get("state") == "error":
            emit("voice_failure", code=value.get("code", "unknown"))


class LoopbackSocket:
    def __init__(self, url, **kwargs):
        target = urlsplit(url)
        assert target.scheme == "wss" and target.netloc == urlsplit(ORIGIN).netloc
        assert target.path.startswith("/bridge/voice/")
        self.ident = target.path.split("/")[-1]
        self.context = connect(url, host="127.0.0.1", port=PORT, ssl=TLS, **kwargs)

    async def __aenter__(self):
        return ObservedSocket(await self.context.__aenter__(), self.ident)

    async def __aexit__(self, *args):
        return await self.context.__aexit__(*args)


FIXTURE_QUOTES = ("I enjoy sketching landscapes after work.", "Drawing landscapes helps me relax after work.")


class SyntheticConversationProvider:
    # Production orchestrator, safety routing and turn lifecycle still run.
    # This provider is deliberately offline and must never be used in production.
    capabilities = ProviderCapabilities("incremental", "native_json", 128000, 4096)

    async def generate(self, messages, temperature, max_output_tokens):
        assert messages[0].role == "system"
        evidence = [m.content for m in messages if m.role == "user"
                    and m.content.startswith("Stored context for reference only;")]
        cross_session_headers = ("Relevant approved memories", "Derived approved-memory profile",
                                 "User-curated active context", "Relevant prior-session exploration",
                                 "Inactive concerns available only")
        emit("fixture_generation", stored_context=any(
                 marker in section for section in evidence for marker in cross_session_headers),
             approved_quote=any("Relevant approved memories" in section and FIXTURE_QUOTES[0] in section
                                for section in evidence),
             source_quote_present=any(q in m.content for q in FIXTURE_QUOTES for m in messages))
        return "The red kite is a useful test detail. Let us continue the fictional conversation."

    async def stream(self, messages, temperature, max_output_tokens):
        yield await self.generate(messages, temperature, max_output_tokens)

    async def generate_structured(self, messages, response_model):
        if response_model is SafetyAssessment:
            emit("fixture_safety")
            return SafetyAssessment(classification="ordinary_distress", evidence=[], uncertainty=0.1)
        if response_model is ExtractionResult:
            text = "\n".join(m.content for m in messages)
            quotes = [q for q in FIXTURE_QUOTES if q in text]
            assert quotes, "Extraction input missing synthetic evidence"
            emit("fixture_extraction", items=len(quotes))
            return ExtractionResult.model_validate({"items": [
                {"statement": q, "evidence_quote": q, "category": "preference" if i == 0 else "coping_strategy",
                 "claimant": "user", "epistemic_status": "user_reported", "source_stance": "asserted",
                 "extraction_certainty": "clear", "recurrence": "recurring", "importance": 3,
                 "uncertainty": False} for i, q in enumerate(quotes)
            ]})
        if response_model is ConsolidationBatchResult:
            payload = json.loads(messages[-1].content.split("\n", 1)[1])
            candidate = payload["candidate"]
            emit("fixture_consolidation", candidates=len(payload["existing"]))
            return ConsolidationBatchResult.model_validate({"items": [
                {"candidate_id": candidate["candidate_id"], "existing_memory_id": m["existing_memory_id"],
                 "classification": "RELATED", "rationale": "Synthetic shared drawing theme.",
                 "evidence_refs": list(set(candidate["source_ids"] + m["source_ids"])),
                 "proposed_relation_type": "RELATED_TO"}
                for m in payload["existing"] if m["statement"] in FIXTURE_QUOTES and candidate["statement"] in FIXTURE_QUOTES
            ]})
        raise AssertionError("Unexpected structured fixture request: " + response_model.__name__)

    def for_operation(self, _operation):
        return self

    async def aclose(self):
        pass


def synthetic_provider(_config):
    assert app.is_validated(), "Diagnostic attempted provider access"
    return SyntheticConversationProvider()


cloud.providers_for = synthetic_provider


async def synthetic_probe(_config):
    # Capability admission is deterministic here; provider availability is not certified.
    return {"generation": True, "streaming": True, "structured": True,
            "safety": True, "model_match": True, "extraction": True,
            "verification": True, "consolidation": True, "ready": True}


def synthetic_database(path):
    assert app.is_validated() and Path(path).resolve() == ROOT, "Diagnostic or unexpected database access"
    # Windows tests actual DPAPI/SQLCipher. Linux uses a fresh synthetic SQLite
    # database with production schema; no claim of encrypted Linux storage.
    if sys.platform != "win32":
        storage.sqlcipher_module = lambda: sqlite3
        storage.load_or_create_key = lambda _path: bytes(32)
    class ObservedDatabase(storage.Database):
        def close(self):
            try:
                sessions = self.list_sessions()
                for sid, _method, modality, _started, status in sessions:
                    if modality == "voice":
                        records = self.get_message_records(sid)
                        emit("fixture_persistence", status=status,
                             delivered_users=sum(r["role"] == "user" and r["delivery_status"] == "delivered" for r in records),
                             delivered_assistants=sum(r["role"] == "assistant" and r["delivery_status"] == "delivered" for r in records))
            finally:
                super().close()
    db = ObservedDatabase(ROOT / "isolated-conversation")
    # Seed only this isolated acceptance database using production storage
    # methods. These authored records test the timeline UI, not LLM formation.
    if not db.list_longitudinal_items(include_inactive=True):
        for index, content in enumerate(("I enjoy drawing landscapes.", "Drawing helps me relax.")):
            sid = db.create_session("supportive", "text")
            source_id = db.add_message(sid, "user", content)
            assert db.upsert_longitudinal_item(
                item_id=f"fixture-timeline-{index}", session_id=sid, category="disclosure",
                content=content, epistemic_status="user_reported",
                source_message_ids=[source_id], topic="Drawing",
            )
            db.end_session(sid)
        emit("fixture_timeline_seeded", count=2)
    return db



config = Config(data_dir=ROOT)
# No model downloads or embedding-provider access during this fixture.
config.retrieval.semantic_enabled = False
config.voice.stt_model = "base"
config.voice.tts_voice = "en_US-lessac-medium"
cache = SpeechModelCache()


def components(cfg):
    started = time.monotonic()
    vad, stt, tts = local_components(cfg, cache)
    emit("models_ready", elapsed_ms=round((time.monotonic() - started) * 1000))

    class ObservedSTT:
        async def transcribe(self, frames):
            t = time.monotonic()
            result = await stt.transcribe(frames)
            text = result.casefold()
            emit("recognition", matched=any(w in text for w in ("kite", "seven")),
                 elapsed_ms=round((time.monotonic() - t) * 1000))
            return result

    class ObservedTTS:
        async def synthesize(self, text):
            samples = 0
            async for chunk in tts.synthesize(text):
                samples += len(chunk) // 2
                yield chunk
            emit("synthesis", samples=samples)

    return vad, ObservedSTT(), ObservedTTS()


store = {}
def read(path):
    return store.get(str(path))
def write(path, value):
    store[str(path)] = value

app = RemoteApplication(path=ROOT / "fixture-settings", read=read, write=write,
                        base_config=lambda: config.model_copy(deep=True),
                        database=synthetic_database, probe=synthetic_probe)
model_setup.prepare = lambda selected_config, body: {"ready": True, "selected": {
    key: body[key] for key in ("stt_model", "english_voice", "hungarian_voice", "embedding_model")}}
client = RemoteBridgeClient(ORIGIN, "B" * 43, KEY, app=app,
                            guard=ReplayGuard(ROOT / "fixture-replay", read, write),
                            opener=LoopbackOpener())
if WORKSPACE_ONLY:
    class NoVoiceInWorkspaceOnly:
        active = False

        def prepare(self, *_args):
            raise AssertionError("Voice is outside workspace-only acceptance")

        def stop(self):
            pass

    client.voice = NoVoiceInWorkspaceOnly()
    emit("workspace_ready")
else:
    client.voice = RemoteVoice(ORIGIN, "B" * 43, KEY, app, connector=LoopbackSocket, components=components)
    client.voice.warm()
try:
    # Exercise the production polling/backoff loop without a second voice warmup.
    # No workspace operation is resubmitted: RemoteBridgeClient retains its
    # claimed job/future and existing replay guard across transport failures.
    BridgeClient.run(client, report=lambda message: emit("bridge_status", status=message))
finally:
    client.executor.shutdown(wait=True)
    client.voice.stop()
    app.close()
