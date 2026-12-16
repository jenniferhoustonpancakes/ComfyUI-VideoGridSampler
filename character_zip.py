"""
Character ZIP: the container the Video Grid Sampler hands its sets to
"Save Character ZIP File", and loads back for re-editing.

Layout
------
    1/0.png 1/1.png …        lossless ORIGINAL (uncropped) images of output list 1, in order
    2/0.png …                output list 2 (only when set 2 has images)
    3/0.png …                output list 3
    instructions.txt         order, source video + frame numbers, set names and crops

Frames can come from several videos (video numbers 1, 2, …; the same numbers
shown in the node's UI). Loading a ZIP pre-loads the sets exactly as generated;
the images in the ZIP are the only frames available, but they can be reordered,
re-cropped and moved between included / excluded.

(v1 ZIPs — single video, no "video N" fields — still load.)
"""

from __future__ import annotations

import os
import re
import zipfile

from .vgs_common import fid_frame, fid_video, make_fid

FORMAT_LINE = "VideoGridSampler character zip v2"
INSTRUCTIONS_NAME = "instructions.txt"


def _fmt_crop(crop) -> str:
    return ",".join(("%.4f" % float(v)).rstrip("0").rstrip(".") or "0" for v in crop)


def _clean_name(name: str) -> str:
    return re.sub(r"[\r\n|]+", " ", str(name or "")).strip()


class CharacterZip:
    """
    Lazy output object. It keeps the original frames in memory and only encodes
    PNGs / writes the archive when "Save Character ZIP File" calls write(), so
    runs that never save pay nothing.

    sets:   included frame ids per set, in order       [[fid, …], …]
    crops:  {(set_idx0, fid): (l, t, r, b)}
    frames: {fid: BGR uint8 original}
    videos: {video_number: display name}
    """

    def __init__(self, videos: dict, sets: list, crops: dict, frames: dict, set_names: list):
        self.videos = {int(k): os.path.basename(str(v or "")) for k, v in videos.items()}
        self.sets = [list(s) for s in sets]
        self.crops = dict(crops)
        self.frames = frames
        self.set_names = list(set_names) + [""] * (3 - len(set_names))

    @property
    def video(self) -> str:  # first video's name (kept for older callers)
        return next(iter(self.videos.values()), "")

    def instructions_text(self) -> str:
        used_vids = sorted({fid_video(f) for s in self.sets for f in s})
        lines = [FORMAT_LINE, f"videos: {len(used_vids)}"]
        for v in used_vids:
            lines.append(f"video {v}: {_clean_name(self.videos.get(v, ''))}")
        active = [i for i, s in enumerate(self.sets) if s]
        lines.append(f"sets: {max(active) + 1 if active else 0}")
        lines.append("")
        used = set()
        for si in active:
            lines.append(f"set {si + 1} | name: {_clean_name(self.set_names[si])}")
            for n, fid in enumerate(self.sets[si]):
                row = f"{si + 1}/{n}.png | video {fid_video(fid)} | frame {fid_frame(fid)}"
                crop = self.crops.get((si, fid))
                if crop is not None:
                    row += f" | crop {_fmt_crop(crop)}"
                    used.add((si, fid))
                lines.append(row)
        extra = sorted(
            (k for k in self.crops if k not in used and k[1] in self.frames),
            key=lambda k: (k[0], k[1]),
        )
        if extra:
            lines += ["", "excluded-crops"]
            for si, fid in extra:
                lines.append(
                    f"set {si + 1} | video {fid_video(fid)} | frame {fid_frame(fid)}"
                    f" | crop {_fmt_crop(self.crops[(si, fid)])}"
                )
        return "\n".join(lines) + "\n"

    def write(self, fileobj) -> None:
        import cv2

        # PNG is already compressed → store, don't deflate twice
        with zipfile.ZipFile(fileobj, "w", compression=zipfile.ZIP_STORED) as zf:
            zf.writestr(INSTRUCTIONS_NAME, self.instructions_text())
            for si, fids in enumerate(self.sets):
                for n, fid in enumerate(fids):
                    ok, buf = cv2.imencode(
                        ".png", self.frames[fid], [int(cv2.IMWRITE_PNG_COMPRESSION), 3]
                    )
                    if not ok:
                        raise RuntimeError(f"PNG encode failed for frame id {fid}")
                    zf.writestr(f"{si + 1}/{n}.png", buf.tobytes())


_SET_RE = re.compile(r"^set\s+(\d+)\s*\|\s*name:\s*(.*)$")
_VIDEO_RE = re.compile(r"^video\s+(\d+)\s*:\s*(.*)$")
_ITEM_RE = re.compile(
    r"^(\d+)/(\d+)\.png\s*\|\s*(?:video\s+(\d+)\s*\|\s*)?frame\s+(\d+)"
    r"(?:\s*\|\s*crop\s+([-\d.eE+,]+))?\s*$"
)
_EXCL_RE = re.compile(
    r"^set\s+(\d+)\s*\|\s*(?:video\s+(\d+)\s*\|\s*)?frame\s+(\d+)\s*\|\s*crop\s+([-\d.eE+,]+)\s*$"
)


def _parse_crop(text):
    try:
        v = [float(x) for x in text.split(",")]
        return tuple(v) if len(v) == 4 else None
    except ValueError:
        return None


_cache: dict = {}


def load_character_zip(path: str) -> dict:
    """
    Parse a Character ZIP (cached by path + mtime). Frames are identified by
    frame ids (video_number * FID_BASE + frame). Returns:
      {videos:{n: name},
       sets:[{index (1-based), name, frames:[fid…], files:[…]}],
       crops:{(set_idx0, fid): (l,t,r,b)}, frames:{fid: "1/0.png"}}
    """
    st = os.stat(path)
    key = (path, st.st_mtime_ns, st.st_size)
    hit = _cache.get(path)
    if hit and hit[0] == key:
        return hit[1]

    with zipfile.ZipFile(path) as zf:
        names = set(zf.namelist())
        if INSTRUCTIONS_NAME not in names:
            raise ValueError(f"not a Character ZIP (no {INSTRUCTIONS_NAME}): {path}")
        text = zf.read(INSTRUCTIONS_NAME).decode("utf-8", "replace")

    data = {"videos": {}, "sets": [], "crops": {}, "frames": {}}
    lines = [ln.rstrip() for ln in text.splitlines()]
    if not lines or not lines[0].startswith("VideoGridSampler character zip"):
        raise ValueError(f"unrecognised Character ZIP instructions: {path}")
    cur = None
    in_excluded = False
    for ln in lines[1:]:
        if not ln.strip():
            continue
        if ln.startswith("video:"):  # v1: one video
            data["videos"][1] = ln.split(":", 1)[1].strip()
            continue
        m = _VIDEO_RE.match(ln)
        if m:
            data["videos"][int(m.group(1))] = m.group(2).strip()
            continue
        if ln.startswith("sets:") or ln.startswith("videos:"):
            continue
        if ln.strip() == "excluded-crops":
            in_excluded, cur = True, None
            continue
        m = _SET_RE.match(ln)
        if m:
            in_excluded = False
            cur = {"index": int(m.group(1)), "name": m.group(2).strip(), "frames": [], "files": []}
            data["sets"].append(cur)
            continue
        if in_excluded:
            m = _EXCL_RE.match(ln)
            if m:
                crop = _parse_crop(m.group(4))
                if crop:
                    fid = make_fid(int(m.group(2) or 1), int(m.group(3)))
                    data["crops"][(int(m.group(1)) - 1, fid)] = crop
            continue
        m = _ITEM_RE.match(ln)
        if m and cur is not None:
            fname = f"{m.group(1)}/{m.group(2)}.png"
            if fname not in names:
                continue
            fid = make_fid(int(m.group(3) or 1), int(m.group(4)))
            cur["frames"].append(fid)
            cur["files"].append(fname)
            data["frames"].setdefault(fid, fname)
            data["videos"].setdefault(int(m.group(3) or 1), "")
            crop = _parse_crop(m.group(5)) if m.group(5) else None
            if crop:
                data["crops"][(cur["index"] - 1, fid)] = crop

    _cache[path] = (key, data)
    return data


def read_zip_image(path: str, member: str):
    """Decode one PNG from the archive as a BGR uint8 array."""
    import cv2
    import numpy as np

    with zipfile.ZipFile(path) as zf:
        raw = zf.read(member)
    return cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)
