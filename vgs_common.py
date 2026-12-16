"""
Logic shared by nodes.py (the node itself) and server_routes.py (the UI helpers),
so the preview and Run always agree.
"""

from __future__ import annotations

import math
import os

import folder_paths

VIDEO_EXTENSIONS = (
    ".mp4", ".mov", ".mkv", ".webm", ".avi", ".wmv", ".m4v",
    ".mpg", ".mpeg", ".mpe", ".mpt", ".m2v", ".flv", ".f4v",
    ".3gp", ".3g2", ".m2ts", ".mts", ".vob", ".ogv", ".ogg",
    ".asf", ".divx", ".rm", ".rmvb", ".mxf", ".dv", ".qt",
    ".gif",
)
# Character ZIPs (see character_zip.py) can be loaded as the node's source, but
# are never listed for Random Mode or played in Playback Mode.
ZIP_EXTENSION = ".zip"
# Random / Random Mode never *pick* these (the node can still load them via
# Choose video… or drag-and-drop).
RANDOM_EXCLUDED_EXTENSIONS = (".gif",)
RANDOM_EXTENSIONS = tuple(e for e in VIDEO_EXTENSIONS if e not in RANDOM_EXCLUDED_EXTENSIONS)


# --------------------------------------------------------------------------- #
# Frame ids
#
# With several videos in play, a frame is identified by ONE integer:
#     frame_id = video_number * FID_BASE + frame_number
# (video numbers start at 1; the same arithmetic is used in the JS UI).
# --------------------------------------------------------------------------- #
FID_BASE = 10_000_000


def make_fid(video_number: int, frame: int) -> int:
    return int(video_number) * FID_BASE + int(frame)


def fid_video(fid: int) -> int:
    return int(fid) // FID_BASE


def fid_frame(fid: int) -> int:
    return int(fid) % FID_BASE


# --------------------------------------------------------------------------- #
# Frame spacing
# --------------------------------------------------------------------------- #
def compute_even_indices(total_frames: int, num_samples: int) -> list:
    """
    Evenly spaced frame indices using FLOATING-POINT spacing: the clip is cut
    into `num_samples` equal segments and the middle of each is sampled.

    * the first sample sits half a step in (never pure frame 0, which is often
      a black / fade-in frame)
    * the last sample sits half a step from the end, so the end of the clip is
      represented (with integer steps a 296-frame clip on 81 samples stopped
      at frame 241)

    Integer arithmetic is used so the JS UI (video_grid_sampler.js) produces
    exactly the same numbers.
    """
    if total_frames <= 0:
        return []
    if num_samples <= 1:
        return [min(total_frames - 1, max(1, total_frames // 10))]
    if num_samples >= total_frames:
        return list(range(total_frames))

    out, seen = [], set()
    for i in range(num_samples):
        idx = ((2 * i + 1) * total_frames) // (2 * num_samples)
        idx = min(total_frames - 1, idx)
        if idx not in seen:
            seen.add(idx)
            out.append(idx)
    return out


# --------------------------------------------------------------------------- #
# Video path resolution
# --------------------------------------------------------------------------- #
def _has_name(video) -> bool:
    v = str(video or "").strip()
    return bool(v) and not v.startswith("(no videos")


def _input_path(video: str):
    """Resolve `video` under ComfyUI/input (supports 'name [input]' annotations)."""
    try:
        p = folder_paths.get_annotated_filepath(video)
    except Exception:
        p = os.path.join(folder_paths.get_input_directory(), video)
    return p if p and os.path.isfile(p) else None


def resolve_video_path(video: str, override: str):
    """
    Returns (path, used_input_fallback).

    * override = a video FILE        → that file
    * override = a directory         → <override>/<video>
    * override set, file not there   → ComfyUI/input/<video> (so a video that was
      dragged/uploaded still works while an override is set; once a name that
      exists under the override is chosen, the override wins again)
    * no override                    → ComfyUI/input/<video>
    Raises ValueError / FileNotFoundError with a helpful message.
    """
    video = str(video or "").strip()
    override = (override or "").strip()
    has_name = _has_name(video)

    if override:
        if os.path.isfile(override):
            return override, False
        tried = []
        if has_name:
            cand = os.path.join(override, video)
            tried.append(cand)
            if os.path.isfile(cand):
                return cand, False
            alt = _input_path(video)
            if alt:
                return alt, True
            tried.append(os.path.join(folder_paths.get_input_directory(), video))
        elif os.path.isdir(override):
            raise ValueError(
                f"video_path_override is a directory ({override}) but no video "
                "filename is set. Use Random video or type a filename into the video field."
            )
        else:
            tried.append(override)
        raise FileNotFoundError("Video not found. Looked in: " + " | ".join(tried))

    if not has_name:
        raise ValueError(
            "No video files found in ComfyUI/input. Drop a video into the input "
            "folder, use Choose video…, or set video_path_override."
        )
    p = _input_path(video)
    if not p:
        raise FileNotFoundError(
            f"Video not found: {os.path.join(folder_paths.get_input_directory(), video)}"
        )
    return p, False


# --------------------------------------------------------------------------- #
# Upscaling
# --------------------------------------------------------------------------- #
MAX_UPSCALE_OUTPUT_MP = 40.0


def upscale_factor(width: int, height: int, min_megapixels: float) -> int:
    """
    Smallest INTEGER factor n (applied to both dimensions) such that
    n*width * n*height >= min_megapixels * 1e6. Returns 1 when already large
    enough or when min_megapixels <= 0 (disabled).
    """
    try:
        mp = float(min_megapixels or 0.0)
    except (TypeError, ValueError):
        return 1
    if mp <= 0.0 or width <= 0 or height <= 0:
        return 1
    px = width * height
    target = mp * 1_000_000.0
    if px >= target:
        return 1
    return max(2, int(math.ceil(math.sqrt(target / px))))


def upscale_bgr(frame_bgr, n: int):
    """
    Upscale a BGR uint8 frame by integer factor `n` (both dimensions).

    Classical, deterministic, fast (~0.1 s per output megapixel on one CPU core),
    and conservative around people:
      1. Lanczos-4 resample.
      2. Gentle unsharp mask on LUMA ONLY (colour untouched), with a soft
         "core" so low-amplitude detail (skin texture, compression noise) is
         not boosted.
      3. The result is clamped to the local min/max of the original pixels, so
         no halos / ringing can appear around faces, hair or edges.
    Chosen over bilinear/bicubic by PSNR/SSIM on portraits (incl. JPEG-
    compressed sources); it never invents detail the way generative upscalers do.
    """
    import cv2
    import numpy as np

    if n <= 1 or frame_bgr is None or frame_bgr.size == 0:
        return frame_bgr
    h, w = frame_bgr.shape[:2]
    big = cv2.resize(frame_bgr, (w * n, h * n), interpolation=cv2.INTER_LANCZOS4)

    # -- luma-only guarded sharpening ---------------------------------------
    ycc = cv2.cvtColor(big, cv2.COLOR_BGR2YCrCb)
    y8 = ycc[..., 0]
    y = y8.astype(np.float32)
    sigma = max(0.8, 0.5 * n)  # ≈ half of one source-pixel footprint
    detail = y - cv2.GaussianBlur(y, (0, 0), sigma)
    core = 2.0  # grey levels below which detail is ignored
    detail = np.sign(detail) * np.maximum(np.abs(detail) - core, 0.0)
    out = y + 0.5 * detail
    k = int(2 * n + 1)
    kern = cv2.getStructuringElement(cv2.MORPH_RECT, (k, k))
    out = np.minimum(
        np.maximum(out, cv2.erode(y8, kern).astype(np.float32)),
        cv2.dilate(y8, kern).astype(np.float32),
    )
    ycc[..., 0] = np.clip(out + 0.5, 0, 255).astype(np.uint8)
    big = cv2.cvtColor(ycc, cv2.COLOR_YCrCb2BGR)

    # -- clamp to the local range of the ORIGINAL pixels --------------------
    k3 = cv2.getStructuringElement(cv2.MORPH_RECT, (3, 3))
    lo = cv2.resize(cv2.erode(frame_bgr, k3), (w * n, h * n), interpolation=cv2.INTER_LINEAR)
    hi = cv2.resize(cv2.dilate(frame_bgr, k3), (w * n, h * n), interpolation=cv2.INTER_LINEAR)
    return np.minimum(np.maximum(big, lo), hi)


def upscale_to_min_megapixels(frame_bgr, min_megapixels: float):
    """Apply upscale_factor + upscale_bgr. Returns (frame, factor)."""
    if frame_bgr is None or frame_bgr.size == 0:
        return frame_bgr, 1
    h, w = frame_bgr.shape[:2]
    n = upscale_factor(w, h, min_megapixels)
    # Never let one image blow past a sane memory budget
    while n > 1 and (w * n) * (h * n) > MAX_UPSCALE_OUTPUT_MP * 1_000_000 * 1.5:
        n -= 1
    if n <= 1:
        return frame_bgr, 1
    return upscale_bgr(frame_bgr, n), n
