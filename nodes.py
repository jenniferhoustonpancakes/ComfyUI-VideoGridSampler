import os
import numpy as np
import torch

import folder_paths

try:
    import cv2
except ImportError:
    raise ImportError(
        "opencv-python is required for Video Grid Sampler. "
        "Install it with: pip install opencv-python"
    )


from .character_zip import CharacterZip, load_character_zip, read_zip_image
from .vgs_common import (
    FID_BASE,
    VIDEO_EXTENSIONS,
    fid_frame,
    fid_video,
    make_fid,
    compute_even_indices,
    resolve_video_path,
    upscale_to_min_megapixels,
)


def get_video_files():
    """Return sorted list of video filenames in the ComfyUI input directory."""
    input_dir = folder_paths.get_input_directory()
    files = []
    if os.path.isdir(input_dir):
        for f in os.listdir(input_dir):
            if f.lower().endswith(VIDEO_EXTENSIONS) and os.path.isfile(
                os.path.join(input_dir, f)
            ):
                files.append(f)
    files.sort()
    return files if files else ["(no videos found in input folder)"]


def _is_mostly_black(frame_bgr: np.ndarray, threshold: float = 0.02) -> bool:
    """True if the frame is almost entirely near-black."""
    if frame_bgr is None or frame_bgr.size == 0:
        return True
    # Mean luminance roughly
    gray = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2GRAY)
    return float(np.mean(gray)) / 255.0 < threshold



def _read_frame_ffmpeg(path: str, target_idx: int, fps: float = 24.0):
    """Extract one frame via ffmpeg CLI — useful for H.265 when OpenCV seeks fail."""
    import subprocess

    t = max(0.0, target_idx / max(fps, 0.001))
    cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error",
        "-ss", f"{t:.3f}",
        "-i", path,
        "-frames:v", "1",
        "-f", "image2pipe",
        "-vcodec", "png",
        "pipe:1",
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=30)
        if proc.returncode != 0 or not proc.stdout:
            return None
        arr = np.frombuffer(proc.stdout, dtype=np.uint8)
        return cv2.imdecode(arr, cv2.IMREAD_COLOR)
    except Exception as e:
        print(f"[VideoGridSampler] ffmpeg extract failed: {e}")
        return None


def open_capture(path: str):
    """Open VideoCapture preferring the FFMPEG backend (better HEVC/H.265 support)."""
    for flag in (
        getattr(cv2, "CAP_FFMPEG", None),
        getattr(cv2, "CAP_ANY", 0),
    ):
        if flag is None:
            continue
        try:
            cap = cv2.VideoCapture(path, flag)
            if cap is not None and cap.isOpened():
                return cap
            if cap is not None:
                cap.release()
        except Exception:
            pass
    return cv2.VideoCapture(path)


def read_frame_safe(cap, target_idx: int, total_frames: int, max_tries: int = 8, path: str = ""):
    """
    Seek to target_idx and read a frame. If the frame looks black,
    try the next few frames so we don't hand the user a pure black sample.
    Uses both frame-index and time-based seeks (HEVC often needs the latter).
    Falls back to ffmpeg CLI when OpenCV returns blank frames.
    """
    fps = float(cap.get(cv2.CAP_PROP_FPS) or 0) or 24.0
    for delta in range(max_tries):
        idx = min(total_frames - 1, max(0, target_idx + delta))
        cap.set(cv2.CAP_PROP_POS_FRAMES, idx)
        ret, frame = cap.read()
        if (not ret or frame is None) and fps > 0:
            cap.set(cv2.CAP_PROP_POS_MSEC, (idx / fps) * 1000.0)
            ret, frame = cap.read()
        if not ret or frame is None:
            continue
        if not _is_mostly_black(frame):
            return frame, idx
    # Last resort via OpenCV
    cap.set(cv2.CAP_PROP_POS_FRAMES, target_idx)
    ret, frame = cap.read()
    if ret and frame is not None and not _is_mostly_black(frame):
        return frame, target_idx

    # OpenCV blank → ffmpeg
    if path:
        for delta in range(max_tries):
            idx = min(total_frames - 1, max(0, target_idx + delta))
            f = _read_frame_ffmpeg(path, idx, fps)
            if f is not None and not _is_mostly_black(f):
                return f, idx
        f = _read_frame_ffmpeg(path, target_idx, fps)
        if f is not None:
            return f, target_idx

    if ret and frame is not None:
        return frame, target_idx
    return np.zeros((512, 512, 3), dtype=np.uint8), target_idx


def frames_to_image_list(frames_bgr: list) -> list:
    """
    Convert BGR frames → list of single-image tensors (1,H,W,C) float32 0-1.

    Each image keeps its own resolution (no letterboxing / resize). Intended for
    outputs marked OUTPUT_IS_LIST so downstream nodes can accept mixed sizes.
    """
    out = []
    for f in frames_bgr:
        if f is None or f.size == 0:
            continue
        rgb = cv2.cvtColor(f, cv2.COLOR_BGR2RGB)
        t = torch.from_numpy(rgb.astype(np.float32) / 255.0).unsqueeze(0)
        out.append(t)
    return out


def parse_selected_sets(selected_indices: str, num_cells: int, num_sets: int) -> list:
    """
    Parse UI selection into up to 3 ordered lists of grid-cell indices.
    Formats:
      "none" / ""     → all empty
      "all" / "*"     → everything in set 1
      "0,2,3"         → single set (legacy)
      "0,2|1|3,4"     → three sets
    """
    sets = [[] for _ in range(3)]
    sel = (selected_indices or "none").strip()
    if not sel or sel.lower() in ("none",):
        return sets
    if sel.lower() in ("all", "*"):
        sets[0] = list(range(num_cells))
        return sets

    parts = sel.split("|")
    for s_idx, part in enumerate(parts[:3]):
        part = part.strip()
        if not part:
            continue
        for token in part.split(","):
            token = token.strip()
            if not token:
                continue
            try:
                i = int(token)
            except ValueError:
                continue
            if 0 <= i < num_cells and i not in sets[s_idx]:
                sets[s_idx].append(i)
    return sets



FRAMES_PREFIX = "frames:"


def uses_frame_numbers(selected_indices: str) -> bool:
    """True when selected_indices holds VIDEO FRAME NUMBERS ("frames:12,40|12|40")."""
    return (selected_indices or "").strip().lower().startswith(FRAMES_PREFIX)


def parse_frame_sets(selected_indices: str, total_frames: int) -> list:
    """
    Parse "frames:12,40|12,40|40" into up to 3 ordered lists of frame numbers.
    Independent of grid_size / grid_threshold. Out-of-range numbers are clamped
    to the last frame; duplicates within a set are dropped.
    """
    sets = [[] for _ in range(3)]
    body = (selected_indices or "").strip()[len(FRAMES_PREFIX):]
    last = max(0, total_frames - 1)
    for s_idx, part in enumerate(body.split("|")[:3]):
        for token in part.split(","):
            token = token.strip()
            if not token:
                continue
            try:
                f = int(token)
            except ValueError:
                continue
            f = max(0, min(last, f))
            if f not in sets[s_idx]:
                sets[s_idx].append(f)
    return sets


# A crop may remove almost all of a side (e.g. to zoom in on a head at the
# frame edge); at least MIN_CROP_KEEP of each dimension always remains.
MIN_CROP_KEEP = 0.02
MAX_CROP_SIDE = 1.0 - MIN_CROP_KEEP


def parse_crops(crops_str: str) -> dict:
    """
    Parse 'set:key:L,T,R,B;set:key:L,T,R,B' into
    {(set_idx, key): (l, t, r, b)} with each side clamped to [0, MAX_CROP_SIDE].
    `key` is a video frame number when selected_indices uses the "frames:"
    format, otherwise a legacy grid-cell index.
    """
    out = {}
    raw = (crops_str or "").strip()
    if not raw:
        return out
    for part in raw.split(";"):
        part = part.strip()
        if not part:
            continue
        try:
            head, vals = part.rsplit(":", 1)
            set_s, cell_s = head.split(":", 1)
            s_idx = int(set_s)
            c_idx = int(cell_s)
            l, t, r, b = [float(x) for x in vals.split(",")]
            l = max(0.0, min(MAX_CROP_SIDE, l))
            t = max(0.0, min(MAX_CROP_SIDE, t))
            r = max(0.0, min(MAX_CROP_SIDE, r))
            b = max(0.0, min(MAX_CROP_SIDE, b))
            # Keep at least MIN_CROP_KEEP of the frame in each dimension
            if l + r > MAX_CROP_SIDE + 1e-9 or t + b > MAX_CROP_SIDE + 1e-9:
                continue
            out[(s_idx, c_idx)] = (l, t, r, b)
        except Exception:
            continue
    return out


def apply_crop_bgr(frame_bgr, crop_ltrb):
    """Crop a BGR frame using normalized left,top,right,bottom insets."""
    if frame_bgr is None or crop_ltrb is None:
        return frame_bgr
    l, t, r, b = crop_ltrb
    h, w = frame_bgr.shape[:2]
    x0 = int(round(l * w))
    y0 = int(round(t * h))
    x1 = int(round(w * (1.0 - r)))
    y1 = int(round(h * (1.0 - b)))
    x0 = max(0, min(w - 1, x0))
    y0 = max(0, min(h - 1, y0))
    x1 = max(x0 + 1, min(w, x1))
    y1 = max(y0 + 1, min(h, y1))
    return frame_bgr[y0:y1, x0:x1].copy()



def uses_multi_video(selected_indices: str) -> bool:
    """True for the multi-video JSON selection: {"v": {...}, "s": [[fid…]…], "p": […]}."""
    return (selected_indices or "").strip().startswith("{")


def parse_multi_selection(selected_indices: str) -> dict:
    """
    {"v": {"1": {"p": path, "f": filename, "n": label, "t": total}, "2": {"z": {...}, "vn": 1, ...}},
     "s": [[fid, …], …]}  →  {"videos": {1: entry, …}, "sets": [[fid…]×3]}
    Frame ids are video_number * FID_BASE + frame (see vgs_common).
    """
    import json

    try:
        obj = json.loads(selected_indices)
    except ValueError as e:
        raise ValueError(f"selected_indices is not valid JSON: {e}")
    videos = {}
    for k, v in (obj.get("v") or {}).items():
        try:
            videos[int(k)] = v if isinstance(v, dict) else {}
        except (TypeError, ValueError):
            continue
    sets = [[] for _ in range(3)]
    for i, lst in enumerate((obj.get("s") or [])[:3]):
        for f in lst or []:
            try:
                f = int(f)
            except (TypeError, ValueError):
                continue
            if f >= FID_BASE and f not in sets[i]:
                sets[i].append(f)
    return {"videos": videos, "sets": sets}


class _VideoSource:
    """An opened video file: read(frame) → (BGR frame, actual index)."""

    def __init__(self, path: str):
        self.path = path
        self.cap = open_capture(path)
        if not self.cap.isOpened():
            raise RuntimeError(f"Could not open video: {path}")
        total = int(self.cap.get(cv2.CAP_PROP_FRAME_COUNT))
        if total <= 0:
            # Some codecs report 0; fall back to counting (slow but rare)
            total = 0
            while True:
                ret, _ = self.cap.read()
                if not ret:
                    break
                total += 1
            self.cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
        self.total = total
        self.fps = float(self.cap.get(cv2.CAP_PROP_FPS) or 0) or 24.0

    def read(self, frame: int):
        return read_frame_safe(self.cap, frame, self.total, path=self.path)

    def close(self):
        try:
            self.cap.release()
        except Exception:
            pass


class _ZipSource:
    """A Character ZIP: read_fid(zip_fid) → (BGR image, zip_fid)."""

    def __init__(self, path: str):
        self.path = path
        self.data = load_character_zip(path)
        self.total = (max((fid_frame(f) for f in self.data["frames"]), default=-1) + 1)

    def read_fid(self, zip_fid: int):
        member = self.data["frames"].get(zip_fid)
        if member is None:
            raise RuntimeError(
                f"Character ZIP has no frame {fid_frame(zip_fid)} of video {fid_video(zip_fid)}: {self.path}"
            )
        img = read_zip_image(self.path, member)
        if img is None:
            raise RuntimeError(f"Could not decode {member} in {self.path}")
        return img, fid_frame(zip_fid)  # (image, frame number) — same shape as a video read

    def close(self):
        pass


def _resolve_entry_path(ref: dict, override: str) -> str:
    """Locate a video/zip from a selection entry: stored absolute path, else file name."""
    p = str((ref or {}).get("p") or "").strip()
    if p and os.path.isfile(p):
        return p
    f = str((ref or {}).get("f") or "").strip()
    if not f:
        raise FileNotFoundError(f"Video not found: {p or '(no path)'}")
    ov = (override or "").strip()
    path, _ = resolve_video_path(f, ov if os.path.isdir(ov) else "")
    return path


class VideoGridSampler:
    """
    Load a video and show an interactive square grid of evenly-spaced frames
    *inside the node* (before you press Run). Click frames to select which ones
    should be output. Designed for multi-angle reference selection.
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                # STRING (not a combo) so filenames from video_path_override
                # directories are allowed — combo validation rejects external names.
                "video": (
                    "STRING",
                    {
                        "default": "",
                        "multiline": False,
                        "tooltip": "Video filename. With video_path_override set to a "
                        "directory, this is joined to that directory. Otherwise it is "
                        "resolved under ComfyUI/input. Use Choose / Random / Set path.",
                    },
                ),
                "num_sets": (
                    "INT",
                    {
                        "default": 1,
                        "min": 1,
                        "max": 3,
                        "step": 1,
                        "tooltip": "Number of frame sets to output (frames1..framesN). "
                        "Click grid cells into the active set; drag thumbs to reorder or move between sets.",
                    },
                ),
                "recursive_search": (
                    ["no", "yes"],
                    {
                        "default": "no",
                        "tooltip": "When using Random video with a directory override, "
                        "search subdirectories recursively for videos.",
                    },
                ),
                "set_names": (
                    "STRING",
                    {
                        "default": "",
                        "multiline": False,
                        "tooltip": "Cosmetic: comma-separated names for the sets, shown in "
                        "the UI instead of 'Set 1', 'Set 2', … (blank or missing names "
                        "fall back to those). Also saved inside Character ZIPs.",
                    },
                ),
                "grid_size": (
                    "INT",
                    {
                        "default": 2,
                        "min": 1,
                        "max": 12,
                        "step": 1,
                        "tooltip": "Column count (and default rows). "
                        "grid_size=2 → 2×2 base grid, etc. Max 12.",
                    },
                ),
                "grid_threshold": (
                    "FLOAT",
                    {
                        "default": 5.0,
                        "min": 0.0,
                        "max": 60.0,
                        "step": 0.1,
                        "tooltip": "Max seconds between sampled frames. "
                        "If spacing would exceed this, more frames are added "
                        "(n columns, scrollable). 0 disables (always n×n).",
                    },
                ),
                "selected_indices": (
                    "STRING",
                    {
                        "default": "none",
                        "multiline": False,
                        "tooltip": "Managed by the UI. JSON: the numbered videos, the INCLUDED "
                        "frames of each set and the whole frame pool. Frames from several "
                        "videos are identified by video_number*10000000 + frame. Older "
                        "formats still load: 'frames:12,40|12,40' (frame numbers of the "
                        "`video` widget) and '0,2|1' (grid-cell indices).",
                    },
                ),
                "crop_mode": (
                    ["full", "zoom"],
                    {
                        "default": "full",
                        "tooltip": "Crop Mode editor (UI only; output is unaffected). "
                        "'full': the editor shows the whole frame with the crop box "
                        "drawn over it. "
                        "'zoom': the editor shows the cropped result enlarged as you "
                        "drag, to judge whether it is usable as a reference.",
                    },
                ),
                "crops": (
                    "STRING",
                    {
                        "default": "",
                        "multiline": False,
                        "tooltip": "Per-set crops: 'set:frameid:L,T,R,B;...' normalized insets "
                        "0-0.98, each dimension keeps at least 2% (frame id = "
                        "video_number*10000000 + frame; a plain frame number or grid cell "
                        "with the older formats). Managed by Crop Mode UI.",
                    },
                ),
                "minimum_megapixels": (
                    "FLOAT",
                    {
                        "default": 0.0,
                        "min": 0.0,
                        "max": 40.0,
                        "step": 0.1,
                        "tooltip": "Upscale every output image smaller than this many "
                        "megapixels (1 MP = 1,000,000 px) by the smallest whole-number "
                        "factor (2x, 3x, …) that reaches it, in both dimensions. "
                        "Applied after cropping. Lanczos + guarded luma sharpening "
                        "(no halos, no invented detail), roughly 0.1 s per output MP. "
                        "0.0 = disabled.",
                    },
                ),
            },
            "optional": {
                "video_path_override": (
                    "STRING",
                    {
                        "default": "",
                        "multiline": False,
                        "tooltip": "Optional path on the machine running ComfyUI. "
                        "May be a full video file path, or a directory (then the "
                        "'video' dropdown name is joined to it). Changed only by typing "
                        "here or by the 'Set path…' folder chooser; Random, Choose, "
                        "history and Random Mode never change it.",
                    },
                ),
            },
        }

    RETURN_TYPES = ("IMAGE", "IMAGE", "IMAGE", "STRING", "INT", "CHARACTER_ZIP")
    RETURN_NAMES = (
        "frames1", "frames2", "frames3", "frame_indices", "total_frames", "character_zip",
    )
    # Each framesN is a list of images (possibly different sizes after crop).
    OUTPUT_IS_LIST = (True, True, True, False, False, False)
    FUNCTION = "sample"
    CATEGORY = "video/grid"
    OUTPUT_NODE = False

    def sample(
        self,
        video: str,
        num_sets: int = 1,
        recursive_search: str = "no",
        set_names: str = "",
        grid_size: int = 2,
        grid_threshold: float = 5.0,
        selected_indices: str = "none",
        crop_mode: str = "full",  # UI-only editor preference; unused here
        crops: str = "",
        minimum_megapixels: float = 0.0,
        video_path_override: str = "",
    ):
        num_sets = max(1, min(3, int(num_sets or 1)))
        multi = uses_multi_video(selected_indices)

        sources = []  # everything to close at the end
        readers = {}  # video number → callable(frame) → (BGR, actual index)
        vid_names = {}  # video number → display name
        vid_totals = {}  # video number → total frames
        first_total = 0
        crop_map = {}
        sets_keep = [[] for _ in range(3)]  # frame ids
        all_indices = []  # legacy sampling candidates (for the log line)

        shared_src = {}  # path → source (a file used by several videos is opened once)

        def open_source(path: str):
            if path not in shared_src:
                src = _ZipSource(path) if path.lower().endswith(".zip") else _VideoSource(path)
                shared_src[path] = src
                sources.append(src)
            return shared_src[path]

        def add_reader(vid: int, path: str, zip_vn: int | None = None, name: str = ""):
            src = open_source(path)
            if isinstance(src, _ZipSource):
                vn = zip_vn if zip_vn is not None else vid
                readers[vid] = lambda frame, _s=src, _vn=vn: _s.read_fid(make_fid(_vn, frame))
            else:
                readers[vid] = src.read
            vid_names[vid] = name or os.path.basename(path)
            vid_totals[vid] = src.total
            return src

        try:
            if multi:
                # ---- several videos: everything is described by the selection itself ----
                spec = parse_multi_selection(selected_indices)
                sets_keep = spec["sets"]
                crop_map = parse_crops(crops)
                needed = sorted({fid_video(f) for st in sets_keep for f in st})
                for vid in needed:
                    entry = spec["videos"].get(vid)
                    if entry is None:
                        raise ValueError(f"selected_indices refers to unknown video number {vid}")
                    label = str(entry.get("n") or "")
                    if "z" in entry:
                        path = _resolve_entry_path(entry["z"], video_path_override)
                        add_reader(vid, path, zip_vn=int(entry.get("vn") or 1), name=label)
                    else:
                        path = _resolve_entry_path(entry, video_path_override)
                        add_reader(vid, path, name=label)
                first_total = vid_totals.get(needed[0], 0) if needed else 0
            else:
                # ---- one source: the `video` widget (video file or Character ZIP) ----
                video_path, used_input = resolve_video_path(video, video_path_override)
                if used_input:
                    print(
                        f"[VideoGridSampler] '{video}' not found under video_path_override; "
                        "using ComfyUI/input"
                    )
                src = open_source(video_path)
                if isinstance(src, _ZipSource):
                    zdata = src.data
                    for vn, nm in zdata["videos"].items():
                        add_reader(vn, video_path, zip_vn=vn, name=nm)
                    first_total = src.total
                    all_indices = sorted(fid_frame(f) for f in zdata["frames"])
                    if uses_frame_numbers(selected_indices):
                        # legacy "frames:" values are frame numbers of video 1
                        for i, st in enumerate(parse_frame_sets(selected_indices, 10**9)):
                            sets_keep[i] = [make_fid(1, f) for f in st]
                        crop_map = {
                            (k[0], make_fid(1, k[1])): v for k, v in parse_crops(crops).items()
                        }
                    else:
                        # No UI selection stored: use the sets exactly as saved in the ZIP
                        for zs in zdata["sets"]:
                            if 1 <= zs["index"] <= 3:
                                sets_keep[zs["index"] - 1] = list(zs["frames"])
                        crop_map = dict(zdata["crops"])
                else:
                    add_reader(1, video_path)
                    total_frames = src.total
                    first_total = total_frames
                    grid_size = max(1, min(12, int(grid_size or 2)))
                    num_samples = grid_size * grid_size
                    # Expand sample count when gap between frames would exceed grid_threshold seconds
                    duration_s = total_frames / src.fps if total_frames > 0 else 0.0
                    thr = float(grid_threshold or 0.0)
                    if thr > 0.0 and duration_s > 0.0:
                        needed_n = int(__import__("math").ceil(duration_s / thr))
                        if needed_n > num_samples:
                            # Round up to a multiple of grid_size for full rows
                            num_samples = int(__import__("math").ceil(needed_n / grid_size) * grid_size)
                    all_indices = compute_even_indices(total_frames, num_samples)
                    if uses_frame_numbers(selected_indices):
                        for i, st in enumerate(parse_frame_sets(selected_indices, total_frames)):
                            sets_keep[i] = [make_fid(1, f) for f in st]
                        crop_map = {
                            (k[0], make_fid(1, k[1])): v for k, v in parse_crops(crops).items()
                        }
                    else:
                        # legacy: grid-cell indices → frames of video 1
                        cells = parse_selected_sets(selected_indices, len(all_indices), num_sets)
                        for i, st in enumerate(cells):
                            sets_keep[i] = [make_fid(1, all_indices[c]) for c in st]
                        crop_map = {
                            (k[0], make_fid(1, all_indices[k[1]])): v
                            for k, v in parse_crops(crops).items()
                            if 0 <= k[1] < len(all_indices)
                        }

            # Only the active sets are output
            for _i in range(num_sets, 3):
                sets_keep[_i] = []
            if not any(sets_keep):
                raise ValueError(
                    "No frames included in any set. Click frames in Grid or Playback Mode to "
                    "add them (they start excluded) and drag them into the included side of a set."
                )

            # Each original frame is read once and shared by every set / the ZIP output
            originals = {}

            def get_original(fid):
                if fid not in originals:
                    vid = fid_video(fid)
                    if vid not in readers:
                        raise ValueError(f"No source for video number {vid}")
                    originals[fid] = readers[vid](fid_frame(fid))
                return originals[fid]

            upscaled = 0
            out_tensors = []
            index_parts = []
            zip_sets = [[] for _ in range(3)]  # included frame ids per set (for the ZIP)
            zip_crops = {}
            vids_used = sorted({fid_video(f) for st in sets_keep for f in st})

            for s_idx in range(3):
                keep = sets_keep[s_idx]
                if not keep:
                    # A set with no images outputs [None] — a list holding one real None —
                    # NOT []. ComfyUI crashes on an empty list feeding most nodes
                    # ("list index out of range"), whereas a None is understood by switch
                    # nodes (e.g. rgthree's Any Switch picks the first non-None input) and
                    # by this pack's Fallback Switch.
                    out_tensors.append([None])
                    index_parts.append("")
                    continue
                frames_bgr = []
                actual = []
                for fid in keep:
                    orig, used_idx = get_original(fid)
                    frame = orig
                    crop = crop_map.get((s_idx, fid))
                    if crop is not None:
                        frame = apply_crop_bgr(frame, crop)
                        zip_crops[(s_idx, fid)] = crop
                    if minimum_megapixels and minimum_megapixels > 0:
                        frame, up_n = upscale_to_min_megapixels(frame, minimum_megapixels)
                        if up_n > 1:
                            upscaled += 1
                    frames_bgr.append(frame)
                    # Several videos → "video:frame"; a single video keeps plain frame numbers
                    shown = used_idx if used_idx is not None else fid_frame(fid)
                    actual.append(f"{fid_video(fid)}:{shown}" if len(vids_used) > 1 else str(shown))
                    zip_sets[s_idx].append(fid)
                out_tensors.append(frames_to_image_list(frames_bgr))
                index_parts.append(",".join(actual))

            # Crops kept for frames that are in the pool but excluded from a set
            for (cs, cf), cv in crop_map.items():
                if cs < 3 and (cs, cf) not in zip_crops and any(cf in z for z in zip_sets):
                    zip_crops[(cs, cf)] = cv

            names = [n.strip() for n in str(set_names or "").split(",")]
            names = (names + ["", "", ""])[:3]
            if not any(names):
                # a loaded Character ZIP carries its own names
                for src in sources:
                    if isinstance(src, _ZipSource):
                        for zs in src.data["sets"]:
                            if 1 <= zs["index"] <= 3 and not names[zs["index"] - 1]:
                                names[zs["index"] - 1] = zs["name"]
                        break
            character_zip = CharacterZip(
                videos={v: vid_names.get(v, "") for v in vids_used},
                sets=zip_sets,
                crops=zip_crops,
                frames={f: originals[f][0] for z in zip_sets for f in z if f in originals},
                set_names=names,
            )

            if upscaled:
                print(
                    f"[VideoGridSampler] upscaled {upscaled} image(s) to >= "
                    f"{minimum_megapixels} MP (integer factors)"
                )
            indices_str = "|".join(index_parts)
            print(
                f"[VideoGridSampler] {len(vids_used)} video(s): "
                f"{', '.join(vid_names.get(v, str(v)) for v in vids_used)} → sets {indices_str}"
            )
            return (
                out_tensors[0],
                out_tensors[1],
                out_tensors[2],
                indices_str,
                first_total,
                character_zip,
            )
        finally:
            for src in sources:
                src.close()


class _AnyType(str):
    """The "*" wildcard type (the __ne__ trick lets it connect to anything on every ComfyUI version)."""

    def __ne__(self, other):
        return False


ANY_TYPE = _AnyType("*")
_SWITCH_INPUTS = 4


def _is_image_batch(v) -> bool:
    shape = getattr(v, "shape", None)
    return shape is not None and len(shape) == 4


def _switch_elements(items: list) -> list:
    """Flatten image batches so 'element N' means the Nth IMAGE (a [B,H,W,C] batch counts as B)."""
    out = []
    for v in items:
        if v is None:
            continue
        if _is_image_batch(v) and v.shape[0] > 1:
            out.extend(v[i : i + 1] for i in range(v.shape[0]))
        else:
            out.append(v)
    return out


class FallbackSwitch:
    """
    Passes through the first input that has something. An input is skipped (never an error) when
    it is not connected, is None, is an empty list, or — with 'pick element' on — has no element
    at that index. Works with any type, image batches, and lists of images of different sizes.
    """

    @classmethod
    def INPUT_TYPES(cls):
        optional = {}
        for n in range(1, _SWITCH_INPUTS + 1):
            k = f"{n:02d}"
            optional[f"any_{k}"] = (
                ANY_TYPE,
                {"tooltip": "Tried in order (01 first). Skipped if missing, None or empty."},
            )
            optional[f"pick_element_{k}"] = (
                "BOOLEAN",
                {
                    "default": False,
                    "label_on": "pick one element",
                    "label_off": "whole input",
                    "tooltip": "off: pass the whole input through (batch or list unchanged). "
                    "on: pass only the element chosen by element_NN; if it doesn't exist the "
                    "input is skipped.",
                },
            )
            optional[f"element_{k}"] = (
                "INT",
                {
                    "default": 0,
                    "min": -4096,
                    "max": 4096,
                    "tooltip": "0 = first, 1 = second …; negative counts from the end (-1 = "
                    "last). For images, each picture of a batch counts as one element.",
                },
            )
        return {"required": {}, "optional": optional}

    # Lists in, list out: preserves image batches AND lists of different-sized images.
    INPUT_IS_LIST = True
    RETURN_TYPES = (ANY_TYPE,)
    RETURN_NAMES = ("output",)
    OUTPUT_IS_LIST = (True,)
    FUNCTION = "switch"
    CATEGORY = "video/grid"

    def switch(self, **inputs):
        def first(name, default):
            v = inputs.get(name)
            return v[0] if isinstance(v, list) and v else (default if v is None else v)

        skipped = []
        for n in range(1, _SWITCH_INPUTS + 1):
            k = f"{n:02d}"
            raw = inputs.get(f"any_{k}")
            if raw is None:
                skipped.append(f"{k}: not connected / None")
                continue
            items = list(raw) if isinstance(raw, (list, tuple)) else [raw]
            if not any(v is not None for v in items):
                skipped.append(f"{k}: empty / None")
                continue
            if bool(first(f"pick_element_{k}", False)):
                elements = _switch_elements(items)
                idx = int(first(f"element_{k}", 0))
                if -len(elements) <= idx < len(elements):
                    return ([elements[idx]],)
                skipped.append(f"{k}: no element {idx} (has {len(elements)})")
                continue
            return ([v for v in items if v is not None],)
        raise ValueError(
            "Fallback Switch: none of the inputs had anything to pass through. "
            + "; ".join(skipped)
        )


class SaveCharacterZip:
    """Writes a Character ZIP (from Video Grid Sampler) to ComfyUI/output. Never overwrites."""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "character_zip": ("CHARACTER_ZIP",),
                "filename": (
                    "STRING",
                    {
                        "default": "character",
                        "multiline": False,
                        "tooltip": "File name (.zip is added). Saved in ComfyUI/output. "
                        "An existing file is NEVER overwritten.",
                    },
                ),
                "rename_if_exists": (
                    "BOOLEAN",
                    {
                        "default": True,
                        "label_on": "rename if exists (_00001, _00002…)",
                        "label_off": "error if exists (stops the run)",
                        "tooltip": "If the file already exists: on = save as name_00001.zip, "
                        "name_00002.zip, … (like ComfyUI's own saves); off = stop the run "
                        "with an error. Existing files are never overwritten either way.",
                    },
                ),
            }
        }

    RETURN_TYPES = ()
    FUNCTION = "save"
    OUTPUT_NODE = True
    CATEGORY = "video/grid"

    @staticmethod
    def _next_free(out_root: str, name: str):
        """Yield name_00001.zip, name_00002.zip, … continuing after the highest existing counter."""
        import re

        folder = os.path.dirname(os.path.join(out_root, name + ".zip"))
        stem = os.path.basename(name)
        pat = re.compile("^" + re.escape(stem) + r"_(\d+)\.zip$")
        top = 0
        if os.path.isdir(folder):
            for f in os.listdir(folder):
                m = pat.match(f)
                if m:
                    top = max(top, int(m.group(1)))
        n = top + 1
        while True:
            yield os.path.join(folder, f"{stem}_{n:05d}.zip")
            n += 1

    def save(self, character_zip, filename, rename_if_exists=True):
        if not isinstance(character_zip, CharacterZip):
            raise TypeError("Save Character ZIP File needs the character_zip output of Video Grid Sampler.")
        name = str(filename or "").strip().replace("\\", "/")
        if name.lower().endswith(".zip"):
            name = name[:-4]
        name = name.strip().strip("/")
        if not name or any(part in ("", ".", "..") for part in name.split("/")):
            raise ValueError(f"Save Character ZIP File: invalid file name {filename!r}")

        out_root = os.path.realpath(folder_paths.get_output_directory())
        wanted = os.path.realpath(os.path.join(out_root, name + ".zip"))
        if os.path.commonpath([out_root, wanted]) != out_root:
            raise ValueError("Save Character ZIP File: the file must stay inside the output folder.")

        banner = "!" * 72

        def exists_error(path):
            msg = (
                f"\n{banner}\n"
                "SAVE CHARACTER ZIP FILE: FILE ALREADY EXISTS — NOTHING WAS SAVED\n"
                f"  {path}\n"
                "Existing files are never overwritten. Choose a different file name, "
                "or turn on 'rename if exists'.\n"
                f"{banner}"
            )
            print(msg)
            return FileExistsError(msg)

        os.makedirs(os.path.dirname(wanted), exist_ok=True)
        candidates = [wanted]
        if rename_if_exists:
            candidates = [wanted] + [
                p for p, _ in zip(self._next_free(out_root, name), range(1000))
            ]
        final = None
        for cand in candidates:
            cand = os.path.realpath(cand)
            try:
                # "xb" = exclusive create: fails (instead of overwriting) if the file exists
                with open(cand, "xb") as fh:
                    try:
                        character_zip.write(fh)
                    except Exception:
                        fh.close()
                        try:
                            os.remove(cand)  # never leave a half-written archive behind
                        except OSError:
                            pass
                        raise
                final = cand
                break
            except FileExistsError:
                if not rename_if_exists:
                    raise exists_error(cand)
                continue
        if final is None:
            raise exists_error(wanted)
        print(f"[VideoGridSampler] saved Character ZIP: {final}")
        return {"ui": {"text": [f"Saved: {final}"]}}


NODE_CLASS_MAPPINGS = {
    "VideoGridSampler": VideoGridSampler,
    "SaveCharacterZip": SaveCharacterZip,
    "VideoGridFallbackSwitch": FallbackSwitch,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "VideoGridSampler": "Video Grid Sampler 🎞️",
    "SaveCharacterZip": "Save Character ZIP File 📦",
    "VideoGridFallbackSwitch": "Fallback Switch 🔀 (first non-empty)",
}
