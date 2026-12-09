"""Provision real speech models and independent generated test input."""
import os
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
# One continuous utterance: sentence pauses in SAPI can create separate VAD turns.
phrase = "Seven red kites fly over the park."
if sys.platform == "win32":
    # Independent Windows SAPI source, not the Piper model under test.
    script = """
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
    $synth.Rate = -2
    $format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(
        22050,
        [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,
        [System.Speech.AudioFormat.AudioChannel]::Mono)
    $synth.SetOutputToWaveFile($env:PSYCHE_TEST_WAV, $format)
    $synth.Speak($env:PSYCHE_TEST_PHRASE)
} finally {
    $synth.Dispose()
}
"""
    subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
                   env={**os.environ, "PSYCHE_TEST_WAV": str(speech),
                        "PSYCHE_TEST_PHRASE": phrase}, check=True, timeout=60)
else:
    subprocess.run(["espeak-ng", "-s", "145", "-w", str(speech), phrase],
                   check=True, timeout=60)
with wave.open(str(speech), "rb") as f:
    assert f.getnchannels() == 1 and f.getsampwidth() == 2
    rate, pcm = f.getframerate(), f.readframes(f.getnframes())
with wave.open(str(root / "microphone.wav"), "wb") as out:
    out.setparams((1, 2, rate, 0, "NONE", "not compressed"))
    out.writeframes(bytes(rate * 2 * 8))
    for _ in range(12):
        out.writeframes(pcm)
        out.writeframes(bytes(rate * 2 * 15))
