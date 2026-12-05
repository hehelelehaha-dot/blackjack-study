#!/usr/bin/env python3
"""Generate lock-screen-friendly 九九心算 listen tracks (edge-tts, no secrets)."""
from __future__ import annotations

import asyncio
import json
import random
import subprocess
import sys
from pathlib import Path

from edge_tts import Communicate

VOICE = "zh-CN-XiaoxiaoNeural"
RATE = "-8%"
SAMPLE_RATE = 22050
BITRATE = "32k"
TAIL_SEC = 1.2
HEAD_SEC = 0.30
GAPS = (1, 2, 3, 4, 5)
# Default 2s gets three shuffles in one loopable file; other gaps get one shuffle.
SHUFFLES = {1: 1, 2: 3, 3: 1, 4: 1, 5: 1}
SEEDS = {1: [11], 2: [17, 18, 19], 3: [13], 4: [14], 5: [15]}
DIG = "零一二三四五六七八九"

ROOT = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("/tmp/bj-v18-work/times-audio")
WORK = ROOT / "_build"
OUT = ROOT / "out"


def zh_num(n: int) -> str:
    if n < 10:
        return DIG[n]
    if n == 10:
        return "十"
    if n < 20:
        return "十" + DIG[n - 10]
    tens, ones = divmod(n, 10)
    if ones == 0:
        return DIG[tens] + "十"
    if n < 100:
        return DIG[tens] + "十" + DIG[ones]
    raise ValueError(n)


def question_text(a: int, b: int) -> str:
    return f"{zh_num(a)}乘{zh_num(b)}"


def answer_text(a: int, b: int) -> str:
    return zh_num(a * b)


def all_pairs() -> list[tuple[int, int]]:
    return [(a, b) for a in range(1, 10) for b in range(1, 10)]


def shuffle_deck(seed: int, last: tuple[int, int] | None) -> list[tuple[int, int]]:
    deck = all_pairs()
    rng = random.Random(seed)
    rng.shuffle(deck)
    if last and len(deck) > 1 and deck[0] == last:
        deck[0], deck[1] = deck[1], deck[0]
    return deck


def run(cmd: list[str], **kw) -> None:
    proc = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, **kw)
    if proc.returncode != 0:
        err = (proc.stderr or b"").decode("utf-8", "replace")[-800:]
        raise RuntimeError("cmd failed (%s): %s\n%s" % (proc.returncode, " ".join(cmd), err))


def duration(path: Path) -> float:
    out = subprocess.check_output(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
        text=True,
    )
    return float(out.strip())


def write_silence(path: Path, sec: float) -> None:
    run([
        "ffmpeg", "-y", "-f", "lavfi",
        "-i", f"anullsrc=r={SAMPLE_RATE}:cl=mono",
        "-t", f"{sec:.3f}", "-ac", "1", "-ar", str(SAMPLE_RATE),
        str(path),
    ])


def trim_wav(src: Path, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    # Keep a little pad so speech is not clipped, drop the long edge-tts tail.
    af = (
        "silenceremove=start_periods=1:start_silence=0.05:start_threshold=0.003"
        ":stop_periods=1:stop_silence=0.08:stop_threshold=0.003,"
        "apad=pad_dur=0.05"
    )
    run([
        "ffmpeg", "-y", "-i", str(src),
        "-af", af, "-ac", "1", "-ar", str(SAMPLE_RATE),
        str(dest),
    ])


async def tts_save(text: str, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp.mp3")
    last_err = None
    for attempt in range(4):
        try:
            if tmp.exists():
                tmp.unlink()
            comm = Communicate(text, VOICE, rate=RATE)
            await comm.save(str(tmp))
            if tmp.stat().st_size < 2000:
                raise RuntimeError(f"short tts for {text}: {tmp.stat().st_size} bytes")
            tmp.replace(path)
            return
        except Exception as err:
            last_err = err
            await asyncio.sleep(0.6 * (attempt + 1))
    raise RuntimeError(f"tts failed for {text}: {last_err}")


async def synth_all(texts: list[str]) -> None:
    sem = asyncio.Semaphore(2)

    async def one(text: str) -> None:
        raw = WORK / "raw" / f"{text}.mp3"
        wav = WORK / "clip" / f"{text}.wav"
        if wav.exists() and wav.stat().st_size > 1000 and 0.28 <= duration(wav) <= 2.0:
            return
        async with sem:
            if not (raw.exists() and raw.stat().st_size >= 2000):
                if raw.exists():
                    raw.unlink()
                await tts_save(text, raw)
            trim_wav(raw, wav)
            dur = duration(wav)
            if not (0.28 <= dur <= 2.0):
                raise RuntimeError(f"bad clip duration for {text}: {dur:.3f}s")

    await asyncio.gather(*[one(t) for t in texts])


def build_track(gap: int, pairs: list[tuple[int, int]], dest_mp3: Path) -> list[dict]:
    parts_dir = WORK / "parts" / f"g{gap}"
    parts_dir.mkdir(parents=True, exist_ok=True)
    silence_gap = WORK / f"silence-{gap}.wav"
    silence_tail = WORK / "silence-tail.wav"
    silence_head = WORK / "silence-head.wav"
    if not silence_gap.exists():
        write_silence(silence_gap, gap)
    if not silence_tail.exists():
        write_silence(silence_tail, TAIL_SEC)
    if not silence_head.exists():
        write_silence(silence_head, HEAD_SEC)

    list_path = parts_dir / "concat.txt"
    items: list[dict] = []
    t = 0.0
    files: list[Path] = [silence_head]
    t += duration(silence_head)

    for a, b in pairs:
        q = question_text(a, b)
        ans = answer_text(a, b)
        q_wav = WORK / "clip" / f"{q}.wav"
        a_wav = WORK / "clip" / f"{ans}.wav"
        q_dur = duration(q_wav)
        a_dur = duration(a_wav)
        q_start = t
        files.append(q_wav)
        t += q_dur
        q_end = t
        files.append(silence_gap)
        t += gap
        a_start = t
        files.append(a_wav)
        t += a_dur
        a_end = t
        files.append(silence_tail)
        t += TAIL_SEC
        items.append({
            "a": a,
            "b": b,
            "product": a * b,
            "q": q,
            "ans": ans,
            "qStart": round(q_start, 3),
            "qEnd": round(q_end, 3),
            "aStart": round(a_start, 3),
            "aEnd": round(a_end, 3),
            "end": round(t, 3),
        })

    with list_path.open("w") as fh:
        for p in files:
            fh.write(f"file '{p.resolve()}'\n")

    raw_wav = parts_dir / "track.wav"
    run([
        "ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(list_path),
        "-ac", "1", "-ar", str(SAMPLE_RATE), str(raw_wav),
    ])
    dest_mp3.parent.mkdir(parents=True, exist_ok=True)
    run([
        "ffmpeg", "-y", "-i", str(raw_wav),
        "-ac", "1", "-ar", str(SAMPLE_RATE),
        "-b:a", BITRATE, "-c:a", "libmp3lame", "-compression_level", "7",
        str(dest_mp3),
    ])
    # Fix last item end and duration to the encoded file (encoder padding).
    enc_dur = duration(dest_mp3)
    if items:
        items[-1]["end"] = round(enc_dur, 3)
    return items


def main() -> None:
    WORK.mkdir(parents=True, exist_ok=True)
    OUT.mkdir(parents=True, exist_ok=True)
    texts = set()
    for a, b in all_pairs():
        texts.add(question_text(a, b))
        texts.add(answer_text(a, b))
    print(f"synthesizing {len(texts)} unique clips…", flush=True)
    asyncio.run(synth_all(sorted(texts)))

    cues = {
        "voice": VOICE,
        "rate": RATE,
        "tailSec": TAIL_SEC,
        "headSec": HEAD_SEC,
        "gaps": {},
    }
    for gap in GAPS:
        pairs: list[tuple[int, int]] = []
        last = None
        for seed in SEEDS[gap]:
            deck = shuffle_deck(seed, last)
            pairs.extend(deck)
            last = deck[-1]
        name = f"listen-{gap}s.mp3"
        dest = OUT / name
        print(f"building {name} ({len(pairs)} facts, gap={gap}s)…", flush=True)
        items = build_track(gap, pairs, dest)
        size = dest.stat().st_size
        dur = duration(dest)
        print(f"  {dur:.1f}s  {size/1024:.0f} KB  first={items[0]['q']}→{items[0]['ans']}", flush=True)
        cues["gaps"][str(gap)] = {
            "src": f"./audio/times/{name}",
            "duration": round(dur, 3),
            "count": len(items),
            "block": 81,
            "gap": gap,
            "items": items,
        }

    (OUT / "cues.json").write_text(json.dumps(cues, ensure_ascii=False, indent=2) + "\n")
    total = sum(p.stat().st_size for p in OUT.glob("*.mp3"))
    print(f"done. total mp3 {total/1024/1024:.2f} MB", flush=True)


if __name__ == "__main__":
    main()
