"""Test-only real local speech bridge. No personal data, provider or database."""
import json
import os
from pathlib import Path
import ssl
import sys
import time
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, ProxyHandler, HTTPSHandler

from psyche.cloud_bridge import NoRedirect
from psyche.config import Config
from psyche.remote_bridge import RemoteBridgeClient
from psyche.remote_crypto import ReplayGuard
from psyche.remote_voice import RemoteVoice, VoiceCipher, SpeechModelCache, local_components
from psyche.remote_workspace import RemoteApplication
from websockets.asyncio.client import connect

ORIGIN = "https://psyche-private.fixture.workers.dev"
KEY = bytes(range(32))
PORT = int(sys.argv[1])
ROOT = Path(sys.argv[2]).resolve()
assert 1024 < PORT < 65536 and ROOT.is_dir()
TLS = ssl._create_unverified_context()  # restricted to explicit loopback below
import dotenv
dotenv.load_dotenv = lambda *a, **k: None
for name in tuple(os.environ):
    if name.endswith("_API_KEY") or name.startswith(("VIO_", "OPENAI_BASE_URL")):
        os.environ.pop(name, None)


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
        return self.opener.open(mapped, timeout=timeout)


class ObservedSocket:
    def __init__(self, socket, ident):
        self.socket = socket
        self.reader = VoiceCipher(KEY, ident, "up")

    def __getattr__(self, name):
        return getattr(self.socket, name)

    async def send(self, packet):
        value = self.reader.open(packet)
        await self.socket.send(packet)
        if value.get("kind") == "event" and value.get("event") in {
            "turn_completed", "playback_interrupted", "speech_started"
        }:
            emit(value["event"])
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


def forbidden(*args, **kwargs):
    raise AssertionError("Voice diagnostic attempted database or provider access")


async def forbidden_probe(*args):
    forbidden()


config = Config(data_dir=ROOT)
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
                        database=forbidden, probe=forbidden_probe)
client = RemoteBridgeClient(ORIGIN, "B" * 43, KEY, app=app,
                            guard=ReplayGuard(ROOT / "fixture-replay", read, write),
                            opener=LoopbackOpener())
client.voice = RemoteVoice(ORIGIN, "B" * 43, KEY, app, connector=LoopbackSocket, components=components)
client.voice.warm()
try:
    while True:
        client.step()
        time.sleep(client.poll_seconds)
finally:
    client.executor.shutdown(wait=True)
    client.voice.stop()
    app.close()
