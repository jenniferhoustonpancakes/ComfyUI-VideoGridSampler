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


from .vgs_common import (
    VIDEO_EXTENSIONS,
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
                        "tooltip": "Frame sets, pipe-separated per set. 'frames:12,40|12,40' "
                        "= video FRAME NUMBERS (independent of grid_size). A legacy "
                        "value without the prefix, e.g. '0,2|1', means grid-cell indices. "
                        "Managed by the UI (Grid / Playback Mode + drag).",
                    },
                ),
                "crop_mode": (
                    ["zoom", "full"],
                    {
                        "default": "zoom",
                        "tooltip": "Crop Mode editor (UI only; output is unaffected). "
                        "'zoom': the editor shows the cropped result enlarged as you "
                        "drag, to judge whether it is usable as a reference. "
                        "'full': the editor shows the whole frame with the crop box "
                        "drawn over it.",
                    },
                ),
                "crops": (
                    "STRING",
                    {
                        "default": "",
                        "multiline": False,
                        "tooltip": "Per-set crops: 'set:frame:L,T,R,B;...' normalized insets "
                        "0-0.98, each dimension keeps at least 2% (frame number with the "
                        "'frames:' format, else grid cell). "
                        "Managed by Crop Mode UI.",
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
                        "'video' dropdown name is joined to it). Edit-by-typing only: the "
                        "UI buttons (Random, Choose, history, Random Mode) never "
                        "change this field.",
                    },
                ),
            },
        }

    RETURN_TYPES = ("IMAGE", "IMAGE", "IMAGE", "STRING", "INT")
    RETURN_NAMES = ("frames1", "frames2", "frames3", "frame_indices", "total_frames")
    # Each framesN is a list of images (possibly different sizes after crop).
    OUTPUT_IS_LIST = (True, True, True, False, False)
    FUNCTION = "sample"
    CATEGORY = "video/grid"
    OUTPUT_NODE = False

    def sample(
        self,
        video: str,
        num_sets: int = 1,
        recursive_search: str = "no",
        grid_size: int = 2,
        grid_threshold: float = 5.0,
        selected_indices: str = "none",
        crop_mode: str = "zoom",  # UI-only editor preference; unused here
        crops: str = "",
        minimum_megapixels: float = 0.0,
        video_path_override: str = "",
    ):
        # Resolve path (shared with the UI preview, see vgs_common.resolve_video_path):
        # override file → that file; override dir → dir/video; falls back to
        # ComfyUI/input/video when the name is not under the override.
        video_path, used_input = resolve_video_path(video, video_path_override)
        if used_input:
            print(
                f"[VideoGridSampler] '{video}' not found under video_path_override; "
                "using ComfyUI/input"
            )

        cap = open_capture(video_path)
        if not cap.isOpened():
            raise RuntimeError(f"Could not open video: {video_path}")

        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        if total_frames <= 0:
            # Some codecs report 0; fall back to counting (slow but rare)
            total_frames = 0
            while True:
                ret, _ = cap.read()
                if not ret:
                    break
                total_frames += 1
            cap.set(cv2.CAP_PROP_POS_FRAMES, 0)

        grid_size = max(1, min(12, int(grid_size or 2)))
        num_samples = grid_size * grid_size
        # Expand sample count when gap between frames would exceed grid_threshold seconds
        fps = float(cap.get(cv2.CAP_PROP_FPS) or 0) or 24.0
        duration_s = total_frames / fps if total_frames > 0 else 0.0
        thr = float(grid_threshold or 0.0)
        if thr > 0.0 and duration_s > 0.0:
            needed = int(__import__("math").ceil(duration_s / thr))
            if needed > num_samples:
                # Round up to a multiple of grid_size for full rows
                num_samples = int(__import__("math").ceil(needed / grid_size) * grid_size)
        all_indices = compute_even_indices(total_frames, num_samples)

        # Parse frame sets: "0,2|1|3,4" → [[0,2],[1],[3,4]]
        # Also accepts legacy "0,2,3" as a single set, and "all".
        num_sets = max(1, min(3, int(num_sets or 1)))
        frame_mode = uses_frame_numbers(selected_indices)
        if frame_mode:
            sets_keep = parse_frame_sets(selected_indices, total_frames)
        else:
            sets_keep = parse_selected_sets(selected_indices, len(all_indices), num_sets)
        # Only the active sets are output
        for _i in range(num_sets, 3):
            sets_keep[_i] = []
        crop_map = parse_crops(crops)

        if not any(sets_keep):
            raise ValueError(
                "No frames selected. Click frames in Grid Mode or add them in "
                "Playback Mode (or set selected_indices to 'all')."
            )

        upscaled = 0
        empty_list = []  # no images for unused sets
        out_tensors = []
        index_parts = []

        for s_idx in range(3):
            keep = sets_keep[s_idx] if s_idx < len(sets_keep) else []
            if not keep:
                out_tensors.append(empty_list)
                index_parts.append("")
                continue
            frames_bgr = []
            actual = []
            for cell_i in keep:
                # frame_mode: cell_i IS the frame number; legacy: grid-cell index
                target = cell_i if frame_mode else all_indices[cell_i]
                frame, used_idx = read_frame_safe(
                    cap, target, total_frames, path=video_path
                )
                crop = crop_map.get((s_idx, cell_i))
                if crop is not None:
                    frame = apply_crop_bgr(frame, crop)
                if minimum_megapixels and minimum_megapixels > 0:
                    frame, up_n = upscale_to_min_megapixels(frame, minimum_megapixels)
                    if up_n > 1:
                        upscaled += 1
                frames_bgr.append(frame)
                actual.append(used_idx)
            out_tensors.append(frames_to_image_list(frames_bgr))
            index_parts.append(",".join(str(i) for i in actual))

        cap.release()

        if upscaled:
            print(
                f"[VideoGridSampler] upscaled {upscaled} image(s) to >= "
                f"{minimum_megapixels} MP (integer factors)"
            )
        indices_str = "|".join(index_parts)
        print(
            f"[VideoGridSampler] {os.path.basename(video_path)} | "
            f"{total_frames} frames → candidates {all_indices} → "
            f"sets {indices_str}"
        )

        return (
            out_tensors[0],
            out_tensors[1],
            out_tensors[2],
            indices_str,
            total_frames,
        )


NODE_CLASS_MAPPINGS = {
    "VideoGridSampler": VideoGridSampler,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "VideoGridSampler": "Video Grid Sampler 🎞️",
}
