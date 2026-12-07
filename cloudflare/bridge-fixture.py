"""Test-only transport adapter for the actual Windows bridge client."""
import importlib.util
import json
from pathlib import Path
import sys
import ssl
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, ProxyHandler, HTTPSHandler

source = Path(__file__).resolve().parents[1] / "backend-fixture" / "src" / "psyche" / "cloud_bridge.py"
spec = importlib.util.spec_from_file_location("psyche_bridge_fixture", source)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
local = sys.argv[1]
assert urlsplit(local).scheme == "https" and urlsplit(local).hostname == "127.0.0.1"


class LoopbackTestOpener:
    def __init__(self):
        self.opener = build_opener(ProxyHandler({}), module.NoRedirect(),
                                   HTTPSHandler(context=ssl._create_unverified_context()))

    def open(self, request, timeout):
        target = urlsplit(request.full_url)
        assert target.scheme == "https"
        assert target.hostname == "psyche-private.fixture.workers.dev"
        assert target.path in {"/bridge/poll", "/bridge/ack"}
        mapped = Request(local + target.path, data=request.data, method=request.method,
                         headers=dict(request.header_items()))
        return self.opener.open(mapped, timeout=timeout)


client = module.BridgeClient("https://psyche-private.fixture.workers.dev", "B" * 43,
                             opener=LoopbackTestOpener())
print(json.dumps({"acknowledged": client.step()}))
