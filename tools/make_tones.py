#!/usr/bin/env python3
"""Generates the extra alarm tones in android/app/src/main/res/raw.

They follow the recipe of the original backup_tone.ogg: soft sine notes with a little
second and third harmonic, a quick attack and a long fade, in a loop a few seconds long.
Needs numpy and ffmpeg.   python3 tools/make_tones.py
"""
import os, subprocess, sys, tempfile, wave
import numpy as np

SR = 44100
OUT = os.path.join(os.path.dirname(__file__), '..', 'android', 'app', 'src', 'main', 'res', 'raw')
NOTE = {'G4': 392.00, 'A4': 440.00, 'B4': 493.88, 'C5': 523.25, 'D5': 587.33, 'E5': 659.25,
        'F5': 698.46, 'G5': 783.99, 'A5': 880.00, 'C6': 1046.50}


def note(freq, length, decay=0.55, attack=0.012, level=1.0):
    t = np.arange(int(length * SR)) / SR
    tone = np.sin(2 * np.pi * freq * t) + 0.19 * np.sin(4 * np.pi * freq * t) + 0.05 * np.sin(6 * np.pi * freq * t)
    env = np.minimum(1, t / attack) * np.exp(-t / decay)
    return level * tone * env


def render(length, events):
    """events: (start seconds, note name or list of names, decay, attack, level)."""
    out = np.zeros(int(length * SR))
    for start, names, decay, attack, level in events:
        for name in ([names] if isinstance(names, str) else names):
            n = note(NOTE[name], length - start, decay, attack, level)
            i = int(start * SR)
            out[i:i + len(n)] += n
    # Fade the last 50 ms so the loop point never clicks.
    k = int(0.05 * SR)
    out[-k:] *= np.linspace(1, 0, k)
    return 0.85 * out / np.abs(out).max()


TONES = {
    # Three notes down, the mirror of the original rising chime.
    'tone_falling': render(3.0, [(0.0, 'G5', .55, .012, 1), (0.4, 'E5', .55, .012, 1), (0.8, 'C5', .7, .012, 1)]),
    # Two unhurried bell notes.
    'tone_two_bells': render(3.6, [(0.0, 'E5', .9, .012, 1), (0.9, 'C5', 1.0, .012, 1)]),
    # A five-note pentatonic run up.
    'tone_pentatonic': render(3.2, [(0.0, 'C5', .45, .01, .9), (0.28, 'D5', .45, .01, .9), (0.56, 'E5', .45, .01, .9),
                                    (0.84, 'G5', .5, .01, 1), (1.12, 'A5', .7, .01, 1)]),
    # Two soft chords that swell in rather than strike.
    'tone_swell': render(4.4, [(0.0, ['C5', 'E5', 'G5'], .9, .35, .6), (1.9, ['D5', 'G5', 'B4'], 1.0, .35, .6)]),
    # A short music-box phrase, a little higher and lighter.
    'tone_music_box': render(3.2, [(0.0, 'C6', .3, .006, .7), (0.3, 'G5', .3, .006, .8), (0.6, 'E5', .3, .006, .9),
                                   (0.9, 'G5', .3, .006, .8), (1.2, 'C6', .6, .006, .7)]),
}

for name, samples in TONES.items():
    with tempfile.NamedTemporaryFile(suffix='.wav', delete=False) as f:
        path = f.name
    with wave.open(path, 'wb') as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR)
        w.writeframes((samples * 32767).astype(np.int16).tobytes())
    target = os.path.join(OUT, name + '.ogg')
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', path, '-c:a', 'libvorbis', '-q:a', '3', target], check=True)
    os.unlink(path)
    rms = float(np.sqrt((samples ** 2).mean()))
    print(f'{name}: {len(samples) / SR:.1f}s rms {rms:.2f} -> {os.path.getsize(target)} bytes', file=sys.stderr)
