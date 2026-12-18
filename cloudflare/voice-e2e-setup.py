"""Provision real speech models and repeat the common independent speech fixture."""
import sys
from pathlib import Path
import wave
from psyche.voice.transcription import LocalWhisperTranscriber
from psyche.voice.synthesis import LocalPiperSynthesizer

root = Path(sys.argv[1]).resolve()
root.mkdir(parents=True, exist_ok=True)
speech = root / "phrase.wav"
if not speech.is_file():
    raise RuntimeError("Missing common independently generated speech fixture")
LocalWhisperTranscriber("base", root / "models" / "faster-whisper").prepare()
LocalPiperSynthesizer("en_US-lessac-medium", root / "models" / "piper").prepare()
LocalPiperSynthesizer("hu_HU-anna-medium", root / "models" / "piper").prepare()
with wave.open(str(speech), "rb") as f:
    assert f.getnchannels() == 1 and f.getsampwidth() == 2
    rate, pcm = f.getframerate(), f.readframes(f.getnframes())
with wave.open(str(root / "microphone.wav"), "wb") as out:
    out.setparams((1, 2, rate, 0, "NONE", "not compressed"))
    out.writeframes(bytes(rate * 2 * 8))
    for _ in range(12):
        out.writeframes(pcm)
        out.writeframes(bytes(rate * 2 * 15))
