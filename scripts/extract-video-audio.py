"""Lossless pure-Python MP4 -> M4A audio extractor (no ffmpeg required).

Strips the video track and remuxes only the `soun` (`mp4a` AAC) track into a
browser-universal, faststart (`ftyp` + `moov` + `mdat`) `.m4a` file.

Usage:
    python scripts/extract-video-audio.py
"""

from __future__ import annotations

import json
import os
import re
import struct
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VIDEO_DIR = ROOT / "Video"
OUT_DIR = ROOT / "local-sounds" / "clips"
MANIFEST_PATH = ROOT / "local-sounds" / "manifest.json"


def make_box(box_type: bytes, payload: bytes) -> bytes:
    assert len(box_type) == 4
    return struct.pack(">I4s", 8 + len(payload), box_type) + payload


def iter_boxes(data: bytes, start: int, end: int):
    pos = start
    while pos + 8 <= end:
        size, typ = struct.unpack(">I4s", data[pos : pos + 8])
        hdr = 8
        if size == 1:
            if pos + 16 > end:
                break
            size = struct.unpack(">Q", data[pos + 8 : pos + 16])[0]
            hdr = 16
        elif size == 0:
            size = end - pos
        if size < hdr or pos + size > end:
            break
        yield typ, pos, pos + hdr, pos + size
        pos += size


def find_child(data: bytes, start: int, end: int, wanted: bytes):
    for typ, p, c, e in iter_boxes(data, start, end):
        if typ == wanted:
            return (p, c, e)
    return None


def parse_stsz(payload: bytes) -> list[int]:
    _ver_flags, sample_size, sample_count = struct.unpack(">III", payload[:12])
    if sample_size != 0:
        return [sample_size] * sample_count
    sizes = list(struct.unpack(f">{sample_count}I", payload[12 : 12 + sample_count * 4]))
    return sizes


def parse_stco(payload: bytes) -> list[int]:
    _ver_flags, count = struct.unpack(">II", payload[:8])
    return list(struct.unpack(f">{count}I", payload[8 : 8 + count * 4]))


def parse_co64(payload: bytes) -> list[int]:
    _ver_flags, count = struct.unpack(">II", payload[:8])
    return list(struct.unpack(f">{count}Q", payload[8 : 8 + count * 8]))


def parse_stsc(payload: bytes) -> list[tuple[int, int, int]]:
    _ver_flags, count = struct.unpack(">II", payload[:8])
    entries = []
    pos = 8
    for _ in range(count):
        first_chunk, samples_per_chunk, desc_idx = struct.unpack(">III", payload[pos : pos + 12])
        entries.append((first_chunk, samples_per_chunk, desc_idx))
        pos += 12
    return entries


def get_audio_chunks(
    data: bytes,
    stsz_payload: bytes,
    stsc_payload: bytes,
    chunk_offsets: list[int],
) -> list[bytes]:
    sample_sizes = parse_stsz(stsz_payload)
    stsc_entries = parse_stsc(stsc_payload)
    num_chunks = len(chunk_offsets)

    # Expand samples-per-chunk for each 1-indexed chunk.
    samples_per_chunk = [0] * num_chunks
    for i, (first_chunk, spc, _desc) in enumerate(stsc_entries):
        next_first = stsc_entries[i + 1][0] if i + 1 < len(stsc_entries) else num_chunks + 1
        for chunk_1 in range(first_chunk, min(next_first, num_chunks + 1)):
            samples_per_chunk[chunk_1 - 1] = spc

    chunks: list[bytes] = []
    sample_idx = 0
    for c_idx, offset in enumerate(chunk_offsets):
        spc = samples_per_chunk[c_idx]
        chunk_len = sum(sample_sizes[sample_idx : sample_idx + spc])
        sample_idx += spc
        end = offset + chunk_len
        if end > len(data):
            raise ValueError(f"Audio chunk {c_idx} out of bounds ({end} > {len(data)})")
        chunks.append(data[offset:end])

    if sample_idx != len(sample_sizes):
        raise ValueError(
            f"Sample count mismatch: read {sample_idx}, expected {len(sample_sizes)}"
        )
    return chunks


def get_duration_ms(mdhd_payload: bytes) -> int:
    ver = mdhd_payload[0]
    if ver == 0:
        timescale, duration = struct.unpack(">II", mdhd_payload[12:20])
    else:
        timescale, duration = struct.unpack(">IQ", mdhd_payload[20:32])
    if timescale == 0:
        return 0
    return round((duration / timescale) * 1000)


def rebuild_trak_with_stco(data: bytes, trak_c: int, trak_e: int, new_offsets: list[int]) -> bytes:
    """Recursively rebuilds trak box replacing stco/co64 with new 32-bit stco."""
    new_stco_payload = struct.pack(">II", 0, len(new_offsets)) + struct.pack(
        f">{len(new_offsets)}I", *new_offsets
    )
    new_stco_box = make_box(b"stco", new_stco_payload)

    def rebuild_children(s: int, e: int) -> bytes:
        out = bytearray()
        for typ, p, c, end in iter_boxes(data, s, e):
            if typ in (b"mdia", b"minf", b"stbl"):
                out.extend(make_box(typ, rebuild_children(c, end)))
            elif typ in (b"stco", b"co64"):
                out.extend(new_stco_box)
            else:
                out.extend(data[p:end])
        return bytes(out)

    return make_box(b"trak", rebuild_children(trak_c, trak_e))


def patch_mvhd_next_track_id(mvhd_payload: bytes, tkhd_payload: bytes) -> bytes:
    buf = bytearray(mvhd_payload)
    tk_ver = tkhd_payload[0]
    track_id = struct.unpack(">I", tkhd_payload[12:16] if tk_ver == 0 else tkhd_payload[20:24])[0]
    # Keep next_track_id strictly greater than audio track_id.
    mv_ver = buf[0]
    off = 96 if mv_ver == 0 else 108
    if off + 4 <= len(buf):
        cur_next = struct.unpack(">I", buf[off : off + 4])[0]
        if cur_next <= track_id:
            struct.pack_into(">I", buf, off, track_id + 1)
    return bytes(buf)


def extract_audio_m4a(src_path: Path, dst_path: Path) -> dict:
    data = src_path.read_bytes()
    moov = find_child(data, 0, len(data), b"moov")
    if not moov:
        raise ValueError(f"No moov box in {src_path.name}")
    _mp, mc, me = moov

    if find_child(data, 0, len(data), b"moof"):
        raise ValueError(f"Fragmented MP4 (moof) not supported: {src_path.name}")

    mvhd = find_child(data, mc, me, b"mvhd")
    if not mvhd:
        raise ValueError(f"No mvhd box in {src_path.name}")

    audio_trak = None
    for typ, _p, c, end in iter_boxes(data, mc, me):
        if typ != b"trak":
            continue
        mdia = find_child(data, c, end, b"mdia")
        if not mdia:
            continue
        hdlr = find_child(data, mdia[1], mdia[2], b"hdlr")
        if not hdlr:
            continue
        handler_type = data[hdlr[1] + 8 : hdlr[1] + 12]
        if handler_type == b"soun":
            audio_trak = (c, end, mdia)
            break

    if not audio_trak:
        raise ValueError(f"No audio track in {src_path.name}")

    trak_c, trak_e, mdia = audio_trak
    tkhd = find_child(data, trak_c, trak_e, b"tkhd")
    mdhd = find_child(data, mdia[1], mdia[2], b"mdhd")
    minf = find_child(data, mdia[1], mdia[2], b"minf")
    stbl = find_child(data, minf[1], minf[2], b"stbl")

    stsz = find_child(data, stbl[1], stbl[2], b"stsz")
    stsc = find_child(data, stbl[1], stbl[2], b"stsc")
    stco = find_child(data, stbl[1], stbl[2], b"stco")
    co64 = find_child(data, stbl[1], stbl[2], b"co64")

    if not (tkhd and mdhd and stsz and stsc and (stco or co64)):
        raise ValueError(f"Missing required audio sample table in {src_path.name}")

    orig_offsets = (
        parse_stco(data[stco[1] : stco[2]])
        if stco
        else parse_co64(data[co64[1] : co64[2]])
    )
    chunks = get_audio_chunks(
        data,
        data[stsz[1] : stsz[2]],
        data[stsc[1] : stsc[2]],
        orig_offsets,
    )

    audio_payload = b"".join(chunks)
    if len(audio_payload) == 0:
        raise ValueError(f"Empty audio track in {src_path.name}")

    # Build ftyp for M4A (playable in Chrome, Firefox, Edge, Safari, iOS, Web Audio).
    ftyp = make_box(b"ftyp", b"M4A " + struct.pack(">I", 0) + b"M4A isommp42")
    mvhd_box = make_box(
        b"mvhd",
        patch_mvhd_next_track_id(data[mvhd[1] : mvhd[2]], data[tkhd[1] : tkhd[2]]),
    )

    # First pass with dummy offsets of exact same length to measure exact moov size.
    dummy_offsets = [0] * len(chunks)
    trak_dummy = rebuild_trak_with_stco(data, trak_c, trak_e, dummy_offsets)
    moov_size = len(make_box(b"moov", mvhd_box + trak_dummy))

    # mdat payload starts right after ftyp + moov + 8-byte mdat header.
    mdat_data_start = len(ftyp) + moov_size + 8
    new_offsets = []
    cursor = mdat_data_start
    for chunk in chunks:
        new_offsets.append(cursor)
        cursor += len(chunk)

    trak_final = rebuild_trak_with_stco(data, trak_c, trak_e, new_offsets)
    moov_final = make_box(b"moov", mvhd_box + trak_final)
    assert len(moov_final) == moov_size

    mdat_box = make_box(b"mdat", audio_payload)
    out_bytes = ftyp + moov_final + mdat_box

    dst_path.parent.mkdir(parents=True, exist_ok=True)
    dst_path.write_bytes(out_bytes)

    # Sanity-check output header offsets.
    if new_offsets[-1] + len(chunks[-1]) != len(out_bytes):
        raise AssertionError(f"Offset mismatch in {dst_path.name}")

    return {
        "durationMs": get_duration_ms(data[mdhd[1] : mdhd[2]]),
        "size": len(out_bytes),
        "chunks": len(chunks),
    }


def slugify(name: str) -> str:
    s = re.sub(r"\.[^.]+$", "", name).lower()
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-")
    return s[:48] or "clip"


def main() -> int:
    if not VIDEO_DIR.exists():
        print(f"No Video directory at {VIDEO_DIR}", file=sys.stderr)
        return 1

    videos = sorted(VIDEO_DIR.glob("*.mp4"))
    if not videos:
        print(f"No .mp4 files found in {VIDEO_DIR}", file=sys.stderr)
        return 1

    # Preserve any custom labels already stored in manifest.json by sourceFile.
    existing_by_src = {}
    if MANIFEST_PATH.exists():
        try:
            old = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
            for item in old if isinstance(old, list) else old.get("sounds", []):
                if item.get("sourceFile"):
                    existing_by_src[item["sourceFile"]] = item
        except Exception:
            pass

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    entries = []
    used_ids = set()

    for idx, src in enumerate(videos, start=1):
        prev = existing_by_src.get(src.name, {})
        base_id = prev.get("id") or f"clip-{idx:02d}-{slugify(src.stem)[:24].strip('-')}"
        cid = base_id
        n = 2
        while cid in used_ids:
            cid = f"{base_id}-{n}"
            n += 1
        used_ids.add(cid)

        out_name = prev.get("file") or f"{cid}.m4a"
        dst = OUT_DIR / out_name
        info = extract_audio_m4a(src, dst)

        entries.append(
            {
                "id": cid,
                "file": out_name,
                "sourceFile": src.name,
                "name": prev.get("name") or f"Meme Clip {idx}",
                "pack": prev.get("pack") or "global",
                "language": prev.get("language") or "en",
                "emoji": prev.get("emoji") or "🎬",
                "tags": prev.get("tags") or ["video", "imported"],
                "durationMs": info["durationMs"],
                "volume": prev.get("volume", 1.0),
                "size": info["size"],
            }
        )
        print(
            f"[{idx:02d}/{len(videos)}] {src.name} -> {out_name} "
            f"({info['durationMs']/1000:.2f}s, {info['size']/1024:.1f} KB, {info['chunks']} chunks)"
        )

    MANIFEST_PATH.write_text(
        json.dumps({"version": 1, "sounds": entries}, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    print(f"\nDone! Extracted {len(entries)} lossless .m4a clip(s) -> {OUT_DIR}")
    print(f"Manifest written -> {MANIFEST_PATH}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
