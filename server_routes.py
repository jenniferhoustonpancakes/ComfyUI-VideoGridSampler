"""
Server-side helpers for VideoGridSampler.

- /videogridsampler/list   — list video files in a directory (for Random)
- /videogridsampler/view   — stream a video file (legacy / optional)
- /videogridsampler/info   — frame count + fps for a video
- /videogridsampler/frame  — extract one frame as JPEG (works for H.265 etc.)
"""

from __future__ import annotations

import asyncio
import mimetypes
import os
from aiohttp import web

from server import PromptServer

import folder_paths

from .vgs_common import RANDOM_EXTENSIONS, VIDEO_EXTENSIONS


def _input_file(filename: str) -> str | None:
    try:
        p = folder_paths.get_annotated_filepath(filename)
    except Exception:
        p = os.path.join(folder_paths.get_input_directory(), filename)
    return p if p and os.path.isfile(p) else None


def _resolve_path_ex(request) -> tuple[str | None, bool]:
    """
    Resolve ?path= or ?filename= to an absolute file path.
    Returns (path, used_input_fallback).

    ?alt_filename=<name> is the video's name as the node knows it. If ?path=
    (video_path_override/name) does not exist, ComfyUI/input/<name> is used
    instead — this is what lets a dragged/uploaded video work while a
    video_path_override is set. The Run step applies the same rule.
    """
    q = request.rel_url.query
    path = (q.get("path") or "").strip()
    if path:
        resolved = os.path.abspath(os.path.expanduser(path))
        if not os.path.isfile(resolved):
            alt = (q.get("alt_filename") or "").strip()
            if alt:
                found = _input_file(alt)
                if found:
                    return found, True
        return resolved, False

    filename = (q.get("filename") or "").strip()
    if not filename:
        return None, False
    return _input_file(filename), False


def _resolve_path(request) -> str | None:
    return _resolve_path_ex(request)[0]


def _list_videos_in_dir(
    directory: str,
    recursive: bool = False,
    extensions: tuple = RANDOM_EXTENSIONS,
) -> list[str]:
    """
    Return video paths relative to *directory*. By default .gif files are left
    out (this listing feeds Random / Random Mode; GIFs can still be loaded
    explicitly). Non-recursive: basenames only.
    Recursive: relative paths like "sub/clip.mp4".
    """
    if not os.path.isdir(directory):
        return []
    names = []
    try:
        if not recursive:
            for name in os.listdir(directory):
                if name.lower().endswith(extensions):
                    full = os.path.join(directory, name)
                    if os.path.isfile(full):
                        names.append(name)
        else:
            for root, _dirs, files in os.walk(directory):
                for name in files:
                    if name.lower().endswith(extensions):
                        full = os.path.join(root, name)
                        if os.path.isfile(full):
                            rel = os.path.relpath(full, directory)
                            # normalize separators for the video widget
                            names.append(rel.replace("\\", "/"))
    except OSError as e:
        print(f"[VideoGridSampler] list dir failed: {e}")
        return []
    names.sort()
    return names


def _open_capture(path: str):
    """Open a VideoCapture with a backend that handles H.265 better when possible."""
    import cv2

    # Prefer FFMPEG backend when available (better HEVC support than MSMF/AVFoundation defaults)
    cap = None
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
    cap = cv2.VideoCapture(path)
    return cap


def _is_mostly_black(frame_bgr, threshold: float = 0.02) -> bool:
    import cv2
    import numpy as np

    if frame_bgr is None or frame_bgr.size == 0:
        return True
    gray = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2GRAY)
    return float(np.mean(gray)) / 255.0 < threshold


def _read_frame_ffmpeg(path: str, target_idx: int, fps: float = 24.0):
    """Extract one frame with the ffmpeg CLI (often handles HEVC when OpenCV does not)."""
    import subprocess
    import numpy as np
    import cv2

    t = max(0.0, target_idx / max(fps, 0.001))
    # Output a single PNG frame to stdout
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
        img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
        return img
    except Exception as e:
        print(f"[VideoGridSampler] ffmpeg frame extract failed: {e}")
        return None


def _read_frame(path: str, target_idx: int, max_tries: int = 8):
    """
    Read a frame near target_idx. Skip near-black frames (common with bad seeks
    on H.265). Falls back to the ffmpeg CLI when OpenCV yields blank frames.
    Returns (bgr_frame or None, actual_index).
    """
    import cv2

    cap = _open_capture(path)
    fps = 24.0
    if cap is not None and cap.isOpened():
        try:
            total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) or 0
            fps = float(cap.get(cv2.CAP_PROP_FPS) or 0) or 24.0
            if total <= 0:
                total = target_idx + max_tries + 1

            # Candidates: the target, a few frames after it, then a few BEFORE it.
            # The last frame(s) of a clip often cannot be decoded (and the
            # reported frame count can be off by one), so reading backwards
            # keeps end-of-video samples working.
            last = max(0, total - 1)
            cands = []
            for d in range(max_tries):
                c = min(last, max(0, target_idx + d))
                if c not in cands:
                    cands.append(c)
            for d in range(1, max_tries + 1):
                c = min(last, max(0, target_idx - d))
                if c not in cands:
                    cands.append(c)
            for idx in cands:
                cap.set(cv2.CAP_PROP_POS_FRAMES, idx)
                ret, frame = cap.read()
                if (not ret or frame is None) and fps > 0:
                    cap.set(cv2.CAP_PROP_POS_MSEC, (idx / fps) * 1000.0)
                    ret, frame = cap.read()
                if not ret or frame is None:
                    continue
                if not _is_mostly_black(frame):
                    return frame, idx
            cap.set(cv2.CAP_PROP_POS_FRAMES, target_idx)
            ret, frame = cap.read()
            if ret and frame is not None and not _is_mostly_black(frame):
                return frame, target_idx
        finally:
            cap.release()
    else:
        if cap is not None:
            cap.release()

    # OpenCV failed or returned black — try ffmpeg CLI
    for delta in range(max_tries):
        idx = max(0, target_idx + delta)
        frame = _read_frame_ffmpeg(path, idx, fps)
        if frame is not None and not _is_mostly_black(frame):
            return frame, idx
    frame = _read_frame_ffmpeg(path, target_idx, fps)
    if frame is not None:
        return frame, target_idx
    return None, target_idx


def _video_info(path: str) -> dict:
    import cv2

    cap = _open_capture(path)
    if cap is None or not cap.isOpened():
        return {"ok": False, "error": f"cannot open: {path}"}
    try:
        total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) or 0
        fps = float(cap.get(cv2.CAP_PROP_FPS) or 0) or 24.0
        width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
        height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
        # Some HEVC streams report 0 frames; probe by seeking far
        if total <= 0:
            # Fall back: try reading a few frames and estimate
            total = 0
            while total < 100000:
                ret, _ = cap.read()
                if not ret:
                    break
                total += 1
        return {
            "ok": True,
            "total_frames": max(1, total),
            "fps": fps,
            "width": width,
            "height": height,
            "path": path,
        }
    finally:
        cap.release()


@PromptServer.instance.routes.get("/videogridsampler/list")
async def list_videos(request):
    """
    List video files in a directory.
    Query:
      ?dir=/some/path  — list that directory
      ?dir=input       — list ComfyUI/input
      (no dir)         — same as dir=input
    """
    raw = (request.rel_url.query.get("dir") or "").strip()
    if not raw or raw.lower() in ("input", "@input", "comfyui/input"):
        directory = folder_paths.get_input_directory()
    else:
        directory = os.path.abspath(os.path.expanduser(raw))
        if not os.path.isdir(directory):
            if os.path.isfile(directory):
                directory = os.path.dirname(directory)
            else:
                return web.json_response(
                    {"ok": False, "error": f"not a directory: {directory}"},
                    status=400,
                )

    recursive_raw = (request.rel_url.query.get("recursive") or "").strip().lower()
    recursive = recursive_raw in ("1", "true", "yes", "on")
    # Directory walks can be slow (mechanical disks, network shares): keep them
    # off the event loop so ComfyUI stays responsive.
    loop = asyncio.get_running_loop()
    files = await loop.run_in_executor(None, _list_videos_in_dir, directory, recursive)
    return web.json_response(
        {"ok": True, "dir": directory, "files": files, "recursive": recursive}
    )


@PromptServer.instance.routes.get("/videogridsampler/view")
async def view_video(request):
    path = _resolve_path(request)
    if not path:
        return web.Response(status=400, text="missing path or filename")
    if not os.path.isfile(path):
        return web.Response(status=404, text="file not found")
    if not path.lower().endswith(VIDEO_EXTENSIONS):
        return web.Response(status=403, text="not a video extension")

    ctype = mimetypes.guess_type(path)[0] or "application/octet-stream"
    return web.FileResponse(
        path,
        headers={
            "Content-Type": ctype,
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-cache",
        },
    )


@PromptServer.instance.routes.get("/videogridsampler/info")
async def video_info(request):
    path, fallback = _resolve_path_ex(request)
    if not path:
        return web.json_response(
            {"ok": False, "error": "missing path or filename"}, status=400
        )
    if not os.path.isfile(path):
        return web.json_response(
            {"ok": False, "error": f"file not found: {path}"}, status=404
        )

    loop = asyncio.get_running_loop()
    info = await loop.run_in_executor(None, _video_info, path)
    if fallback:
        info["fallback"] = True  # served from ComfyUI/input, not video_path_override
    return web.json_response(info)


@PromptServer.instance.routes.get("/videogridsampler/frame")
async def video_frame(request):
    """
    Extract a single frame as JPEG.
    Query: path= OR filename= , index=<int>
    """
    import cv2

    path = _resolve_path(request)
    if not path:
        return web.Response(status=400, text="missing path or filename")
    if not os.path.isfile(path):
        return web.Response(status=404, text="file not found")

    try:
        index = int(request.rel_url.query.get("index", "0"))
    except ValueError:
        return web.Response(status=400, text="bad index")

    loop = asyncio.get_running_loop()
    frame, actual = await loop.run_in_executor(None, _read_frame, path, index)

    if frame is None:
        return web.Response(status=500, text="could not read frame")

    # Downscale for grid thumbs unless full=1 / max_side=0 (crop editor)
    full = (request.rel_url.query.get("full") or "").strip().lower() in (
        "1", "true", "yes",
    )
    try:
        max_side = int(request.rel_url.query.get("max_side", "0" if full else "256"))
    except ValueError:
        max_side = 0 if full else 256

    h, w = frame.shape[:2]
    if max_side > 0 and max(h, w) > max_side:
        scale = max_side / float(max(h, w))
        frame = cv2.resize(
            frame,
            (max(1, int(w * scale)), max(1, int(h * scale))),
            interpolation=cv2.INTER_AREA,
        )

    quality = 95 if full or max_side == 0 or max_side >= 1024 else 85
    ok, buf = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
    if not ok:
        return web.Response(status=500, text="encode failed")

    return web.Response(
        body=buf.tobytes(),
        content_type="image/jpeg",
        headers={
            "Cache-Control": "no-cache",
            "X-Frame-Index": str(actual),
        },
    )


def register():
    print(
        "[VideoGridSampler] server routes registered "
        "(/videogridsampler/list, /view, /info, /frame)"
    )
