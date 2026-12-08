"""Provision real speech models and independent generated test input."""
import subprocess
import sys
from pathlib import Path
import wave
from psyche.voice.transcription import LocalWhisperTranscriber
from psyche.voice.synthesis import LocalPiperSynthesizer

root = Path(sys.argv[1]).resolve()
root.mkdir(parents=True, exist_ok=True)
LocalWhisperTranscriber("base", root / "models" / "faster-whisper").prepare()
LocalPiperSynthesizer("en_US-lessac-medium", root / "models" / "piper").prepare()
speech = root / "phrase.wav"
subprocess.run(["espeak-ng", "-s", "145", "-w", str(speech),
                "A red kite is above the small park. The number is seven."], check=True)
with wave.open(str(speech), "rb") as f:
    assert f.getnchannels() == 1 and f.getsampwidth() == 2
    rate, pcm = f.getframerate(), f.readframes(f.getnframes())
with wave.open(str(root / "microphone.wav"), "wb") as out:
    out.setparams((1, 2, rate, 0, "NONE", "not compressed"))
    out.writeframes(bytes(rate * 2 * 8))
    for _ in range(12):
        out.writeframes(pcm)
        out.writeframes(bytes(rate * 2 * 15))
