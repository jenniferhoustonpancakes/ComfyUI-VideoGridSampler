import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

/**
 * VideoGridSampler UI
 * - Grid mode: n×n frame grid, click to select into shared pool (all sets)
 * - Set trays: used | unused with fluid divider; drag to include/exclude/reorder
 * - Crop mode: main panel shows crop editor for a set+cell pair (click used thumb)
 * - Crops are per (set, cell), not global
 */

const NODE_CLASS = "VideoGridSampler";
const VIDEO_ACCEPT =
    "video/mp4,video/webm,video/quicktime,video/x-matroska,video/x-msvideo,image/gif,.mp4,.webm,.mov,.mkv,.avi,.m4v,.gif";
const SET_COLORS = ["#4af", "#f4a", "#4f4"];
const THUMB_SIZE = 56;
const VIDEO_FILE_RE = /\.(mp4|webm|mov|mkv|avi|m4v|gif)$/i;

/**
 * video_path_override is USER-EDIT ONLY.
 * Nothing in this extension may assign to that widget's value — it can only
 * change when the person types/pastes into it in the browser. Code here only
 * ever *reads* it via getOverride().
 */
function getOverride(node) {
    return (getWidget(node, "video_path_override")?.value || "").trim();
}

function overrideIsFile(override) {
    const base = String(override || "").replace(/\\/g, "/").split("/").pop();
    return VIDEO_FILE_RE.test(base || "");
}

const OVERRIDE_FILE_NOTE =
    "Note: video_path_override is a single file, so Run still uses that file. " +
    "Change it to a directory to switch videos.";

function getWidget(node, name) {
    return node.widgets?.find((w) => w.name === name);
}

function setVideoWidgetValue(node, name) {
    const videoW = getWidget(node, "video");
    if (!videoW) return;
    videoW.value = name;
    if (videoW.inputEl) videoW.inputEl.value = name;
}

function setVideoStats(node, { width, height, fps, totalFrames } = {}) {
    const ui = node._vgsPreview;
    if (!ui?.stats) return;
    const parts = [];
    if (width && height) parts.push(`${width}×${height}`);
    if (fps != null && fps > 0) {
        const f = Number(fps);
        parts.push(`${Number.isInteger(f) ? f : f.toFixed(2)} fps`);
    }
    if (totalFrames != null && totalFrames > 0) {
        parts.push(`${totalFrames} frame${totalFrames === 1 ? "" : "s"}`);
    }
    ui.stats.textContent = parts.length ? parts.join("  ·  ") : "";
}

function clearVideoStats(node) {
    const ui = node._vgsPreview;
    if (ui?.stats) ui.stats.textContent = "";
}

function getNumSets(node) {
    const n = parseInt(getWidget(node, "num_sets")?.value ?? 1, 10);
    return Math.max(1, Math.min(3, n || 1));
}


const VIDEO_HISTORY_MAX = 20;

function pushVideoHistory(node, entry) {
    const ui = ensurePreviewUI(node);
    if (!ui.videoHistory) ui.videoHistory = [];
    const key = JSON.stringify(entry);
    // Avoid consecutive duplicates
    if (ui.videoHistory.length && JSON.stringify(ui.videoHistory[ui.videoHistory.length - 1]) === key) {
        ui.historyIndex = ui.videoHistory.length - 1;
        updateHistoryButtons(node);
        return;
    }
    // If we navigated back and then pick a new video, drop forward entries
    if (ui.historyIndex >= 0 && ui.historyIndex < ui.videoHistory.length - 1) {
        ui.videoHistory = ui.videoHistory.slice(0, ui.historyIndex + 1);
    }
    ui.videoHistory.push(entry);
    if (ui.videoHistory.length > VIDEO_HISTORY_MAX) {
        ui.videoHistory.shift();
    }
    ui.historyIndex = ui.videoHistory.length - 1;
    updateHistoryButtons(node);
}

function updateHistoryButtons(node) {
    const ui = node._vgsPreview;
    if (!ui?.histPrevBtn) return;
    const i = ui.historyIndex ?? -1;
    const n = ui.videoHistory?.length ?? 0;
    ui.histPrevBtn.disabled = i <= 0;
    ui.histNextBtn.disabled = i < 0 || i >= n - 1;
    ui.histPrevBtn.style.opacity = ui.histPrevBtn.disabled ? "0.4" : "1";
    ui.histNextBtn.style.opacity = ui.histNextBtn.disabled ? "0.4" : "1";
}

async function goVideoHistory(node, delta) {
    const ui = ensurePreviewUI(node);
    if (!ui.videoHistory?.length) return;
    const next = (ui.historyIndex ?? 0) + delta;
    if (next < 0 || next >= ui.videoHistory.length) return;
    ui.historyIndex = next;
    updateHistoryButtons(node);
    const entry = ui.videoHistory[next];
    await applyVideoHistoryEntry(node, entry);
}

async function applyVideoHistoryEntry(node, entry) {
    const ui = ensurePreviewUI(node);
    const videoW = getWidget(node, "video");
    // Flag so pushVideoHistory is skipped
    ui._applyingHistory = true;
    try {
        // video_path_override is never modified from here (typing only).
        if (videoW) {
            videoW.value = entry.video || "";
            if (videoW.inputEl) videoW.inputEl.value = videoW.value;
        }
        revokeBlobUrl(node);
        if (entry.absolutePath) {
            ui._previewMode = "server-path";
            ui._absolutePath = entry.absolutePath;
            await loadGridFromServerFrames(node, { path: entry.absolutePath });
        } else if (entry.video) {
            ui._previewMode = "server";
            ui._absolutePath = null;
            await refreshPreview(node);
        }
    } finally {
        ui._applyingHistory = false;
    }
    if ((entry.override || "") !== getOverride(node)) {
        ui.status.textContent = entry.override
            ? `History entry used video_path_override "${entry.override}" — type it in to match Run.`
            : "History entry used no video_path_override — clear it to match Run.";
    }
}

function recordCurrentVideo(node) {
    const ui = node._vgsPreview;
    if (!ui || ui._applyingHistory) return;
    const video = (getWidget(node, "video")?.value || "").trim();
    const override = (getWidget(node, "video_path_override")?.value || "").trim();
    const absolutePath = ui._absolutePath || null;
    if (!video && !absolutePath) return;
    pushVideoHistory(node, { video, override, absolutePath });
}


function computeSampleCount(gridSize, durationSec, thresholdSec) {
    const base = Math.max(1, gridSize) * Math.max(1, gridSize);
    const thr = Number(thresholdSec);
    if (!(thr > 0) || !(durationSec > 0)) return base;
    const needed = Math.ceil(durationSec / thr);
    if (needed <= base) return base;
    return Math.ceil(needed / gridSize) * gridSize;
}

/**
 * Floating-point spacing: the clip is cut into numSamples equal segments and the
 * middle of each is sampled (never frame 0; the end of the clip is represented).
 * Integer arithmetic so it matches vgs_common.compute_even_indices exactly.
 */
function computeEvenIndices(totalFrames, numSamples) {
    if (totalFrames <= 0) return [];
    if (numSamples <= 1) {
        return [Math.min(totalFrames - 1, Math.max(1, Math.floor(totalFrames / 10)))];
    }
    if (numSamples >= totalFrames) {
        return Array.from({ length: totalFrames }, (_, i) => i);
    }
    const indices = [];
    const seen = new Set();
    for (let i = 0; i < numSamples; i++) {
        let idx = Math.floor(((2 * i + 1) * totalFrames) / (2 * numSamples));
        if (idx >= totalFrames) idx = totalFrames - 1;
        if (!seen.has(idx)) {
            seen.add(idx);
            indices.push(idx);
        }
    }
    return indices;
}

/** Mirrors vgs_common.upscale_factor (smallest integer factor reaching min MP). */
function upscaleFactorJS(w, h, minMp) {
    if (!(minMp > 0) || w <= 0 || h <= 0) return 1;
    const px = w * h;
    const target = minMp * 1e6;
    if (px >= target) return 1;
    return Math.max(2, Math.ceil(Math.sqrt(target / px)));
}

async function uploadVideoFile(file) {
    const body = new FormData();
    body.append("image", file);
    body.append("overwrite", "true");
    const resp = await api.fetchApi("/upload/image", { method: "POST", body });
    if (resp.status !== 200) throw new Error(`Upload failed: HTTP ${resp.status}`);
    const data = await resp.json();
    return data.subfolder ? `${data.subfolder}/${data.name}` : data.name;
}

function styleBtn(btn, active = false) {
    Object.assign(btn.style, {
        fontSize: "11px",
        padding: "3px 10px",
        cursor: "pointer",
        borderRadius: "4px",
        border: active ? "1px solid #4af" : "1px solid #555",
        background: active ? "#1a3a4a" : "#2a2a2a",
        color: active ? "#8df" : "#ddd",
    });
}

function dirnameFromPath(p) {
    const norm = String(p).replace(/\\/g, "/");
    const i = norm.lastIndexOf("/");
    return i >= 0 ? norm.slice(0, i) : norm;
}

function basenameFromPath(p) {
    const norm = String(p).replace(/\\/g, "/");
    const i = norm.lastIndexOf("/");
    return i >= 0 ? norm.slice(i + 1) : norm;
}

function revokeBlobUrl(node) {
    const ui = node._vgsPreview;
    if (ui?._blobUrl) {
        try {
            URL.revokeObjectURL(ui._blobUrl);
        } catch (_) {}
        ui._blobUrl = null;
    }
}

function cropKey(setIdx, cellIndex) {
    return `${setIdx}:${cellIndex}`;
}

function getCrop(ui, setIdx, cellIndex) {
    return ui.crops[cropKey(setIdx, cellIndex)] || { l: 0, t: 0, r: 0, b: 0 };
}

// A crop may remove nearly all of a side, as long as MIN_KEEP of the frame
// remains in each dimension (so you can zoom right in on e.g. a head at the edge).
const MIN_KEEP = 0.02;
const CROP_MODES = ["zoom", "full"];

/** "zoom": editor shows the cropped result, zooming as you crop (default).
 *  "full": editor shows the whole frame with the crop box overlaid. */
function getCropMode(node) {
    return getWidget(node, "crop_mode")?.value === "full" ? "full" : "zoom";
}

function cropHelpText(node) {
    return getCropMode(node) === "zoom"
        ? "Drag a side bar: the view zooms as you crop  •  red = uncropped, green = cropped  •  double-click a green bar to reset that side"
        : "Drag a side bar on the full frame  •  red = uncropped, green = cropped  •  double-click a green bar to reset that side";
}
const CROP_UNCROPPED_COLOR = "#e33"; // red:   this side is not cropped
const CROP_CROPPED_COLOR = "#3c3"; //   green: this side is cropped

function sideColor(v) {
    return v > 0.0005 ? CROP_CROPPED_COLOR : CROP_UNCROPPED_COLOR;
}

function setCrop(ui, setIdx, cellIndex, crop, edge) {
    const k = cropKey(setIdx, cellIndex);
    const lim = 1 - MIN_KEEP;
    const c = (x) => Math.max(0, Math.min(lim, x || 0));
    let l = c(crop.l), t = c(crop.t), r = c(crop.r), b = c(crop.b);
    // If the pair would leave less than MIN_KEEP, stop the side being dragged
    if (l + r > lim) {
        if (edge === "left") l = lim - r;
        else if (edge === "right") r = lim - l;
        else { const f = lim / (l + r); l *= f; r *= f; }
    }
    if (t + b > lim) {
        if (edge === "top") t = lim - b;
        else if (edge === "bottom") b = lim - t;
        else { const f = lim / (t + b); t *= f; b *= f; }
    }
    const q = (x) => Math.round(x * 10000) / 10000;
    l = q(l); t = q(t); r = q(r); b = q(b);
    if (l === 0 && t === 0 && r === 0 && b === 0) {
        delete ui.crops[k];
    } else {
        ui.crops[k] = { l, t, r, b };
    }
}

function isCropped(ui, setIdx, cellIndex) {
    const c = ui.crops[cropKey(setIdx, cellIndex)];
    return c && (c.l || c.t || c.r || c.b);
}

function syncCropsWidget(node) {
    const ui = node._vgsPreview;
    const w = getWidget(node, "crops");
    if (!w || !ui) return;
    const parts = [];
    for (const [k, c] of Object.entries(ui.crops)) {
        if (!c) continue;
        const fmt = (x) => (Math.round(x * 10000) / 10000).toString();
        parts.push(`${k}:${fmt(c.l)},${fmt(c.t)},${fmt(c.r)},${fmt(c.b)}`);
    }
    w.value = parts.join(";");
    if (w.inputEl) w.inputEl.value = w.value;
}

/**
 * Per-frame image store, keyed by the ACTUAL video frame number (not grid cell).
 * rec = { src: Image|HTMLCanvasElement (thumb-res), full: Image|null (full-res) }
 * Persists across grid rebuilds for the same video, so frames picked from an
 * earlier grid_size / grid_threshold (or from Playback Mode) keep their thumbs.
 */
function storeFrameImage(ui, frame, { src, full } = {}) {
    const rec = ui.frameStore[frame] || (ui.frameStore[frame] = { src: null, full: null });
    if (src) rec.src = src;
    if (full) rec.full = full;
    return rec;
}

function elDims(el) {
    if (!el) return [0, 0];
    return [el.naturalWidth || el.width || 0, el.naturalHeight || el.height || 0];
}

function frameSourceImg(ui, frame) {
    const rec = ui.frameStore[frame];
    if (!rec) return null;
    if (rec.full && rec.full.complete !== false && elDims(rec.full)[0]) return rec.full;
    if (rec.src && rec.src.complete !== false && elDims(rec.src)[0]) return rec.src;
    return null;
}

/** Offscreen canvas (<=maxSide) from a <video> or <img>; throws if tainted. */
function snapshotToCanvas(source, sw, sh, maxSide = 256) {
    const sc = Math.min(1, maxSide / Math.max(1, Math.max(sw, sh)));
    const oc = document.createElement("canvas");
    oc.width = Math.max(1, Math.round(sw * sc));
    oc.height = Math.max(1, Math.round(sh * sc));
    const ctx = oc.getContext("2d");
    ctx.drawImage(source, 0, 0, oc.width, oc.height);
    ctx.getImageData(0, 0, 1, 1); // throws SecurityError if tainted
    return oc;
}

/** Draw a frame's image with optional per-set crop into a canvas (thumb or editor). */
function drawCroppedToCanvas(ui, setIdx, frame, canvas, destW, destH) {
    const src = frameSourceImg(ui, frame);
    const crop = getCrop(ui, setIdx, frame);
    canvas.width = destW;
    canvas.height = destH;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, destW, destH);
    if (!src) return false;
    const [sw, sh] = elDims(src);
    const x0 = crop.l * sw;
    const y0 = crop.t * sh;
    const x1 = sw * (1 - crop.r);
    const y1 = sh * (1 - crop.b);
    const cw = Math.max(1, x1 - x0);
    const ch = Math.max(1, y1 - y0);
    const scale = Math.min(destW / cw, destH / ch);
    const dw = cw * scale;
    const dh = ch * scale;
    ctx.drawImage(src, x0, y0, cw, ch, (destW - dw) / 2, (destH - dh) / 2, dw, dh);
    return true;
}

async function fetchFrameImage(node, frame, { full = false, maxSide = 256 } = {}) {
    const query = resolveCurrentVideoQuery(node);
    if (!query || frame == null) return null;
    const params = new URLSearchParams({ ...query, index: String(frame) });
    if (full) params.set("full", "1");
    else params.set("max_side", String(maxSide));
    const url = api.apiURL(`/videogridsampler/frame?${params.toString()}`);
    return await new Promise((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = () => reject(new Error("frame load failed"));
        im.src = url;
    });
}

function ensurePreviewUI(node) {
    if (node._vgsPreview) return node._vgsPreview;

    const container = document.createElement("div");
    container.className = "vgs-preview-container";
    Object.assign(container.style, {
        width: "100%",
        display: "flex",
        flexDirection: "column",
        gap: "4px",
        padding: "4px 0",
        boxSizing: "border-box",
    });

    const toolbar = document.createElement("div");
    Object.assign(toolbar.style, {
        display: "flex",
        gap: "6px",
        flexWrap: "wrap",
        justifyContent: "center",
    });

    const histPrevBtn = document.createElement("button");
    histPrevBtn.textContent = "◀";
    histPrevBtn.title = "Previous video in history";
    styleBtn(histPrevBtn);
    histPrevBtn.disabled = true;
    histPrevBtn.style.opacity = "0.4";
    toolbar.appendChild(histPrevBtn);

    const histNextBtn = document.createElement("button");
    histNextBtn.textContent = "▶";
    histNextBtn.title = "Next video in history";
    styleBtn(histNextBtn);
    histNextBtn.disabled = true;
    histNextBtn.style.opacity = "0.4";
    toolbar.appendChild(histNextBtn);

    const pathBtn = document.createElement("button");
    pathBtn.textContent = "📂 Set path…";
    pathBtn.title =
        "Pick a local video (no upload). Directory → video_path_override when path is available.";
    styleBtn(pathBtn);
    toolbar.appendChild(pathBtn);

    const randomBtn = document.createElement("button");
    randomBtn.textContent = "🎲 Random video";
    randomBtn.title = "Random from override dir or ComfyUI/input";
    styleBtn(randomBtn);
    toolbar.appendChild(randomBtn);

    const uploadBtn = document.createElement("button");
    uploadBtn.textContent = "📁 Choose video…";
    uploadBtn.title = "Upload into ComfyUI/input";
    styleBtn(uploadBtn);
    toolbar.appendChild(uploadBtn);
    container.appendChild(toolbar);

    const stats = document.createElement("div");
    stats.className = "vgs-stats";
    Object.assign(stats.style, {
        fontSize: "11px",
        color: "#9ab",
        textAlign: "center",
        minHeight: "14px",
    });
    container.appendChild(stats);

    const status = document.createElement("div");
    status.className = "vgs-status";
    Object.assign(status.style, {
        fontSize: "11px",
        color: "#aaa",
        textAlign: "center",
        minHeight: "14px",
    });
    status.textContent = "Select or drop a video…";
    container.appendChild(status);

    const setsTray = document.createElement("div");
    setsTray.className = "vgs-sets-tray";
    Object.assign(setsTray.style, {
        display: "flex",
        flexDirection: "column",
        gap: "4px",
        width: "100%",
        boxSizing: "border-box",
    });
    container.appendChild(setsTray);

    // Mode bar
    const modeBar = document.createElement("div");
    Object.assign(modeBar.style, {
        display: "flex",
        gap: "6px",
        justifyContent: "center",
        padding: "2px 0",
    });
    const gridModeBtn = document.createElement("button");
    gridModeBtn.textContent = "Grid Mode";
    const cropModeBtn = document.createElement("button");
    cropModeBtn.textContent = "Crop Mode";
    const playModeBtn = document.createElement("button");
    playModeBtn.textContent = "Playback Mode";
    const randomModeBtn = document.createElement("button");
    randomModeBtn.textContent = "Random Mode";
    styleBtn(gridModeBtn, true);
    styleBtn(cropModeBtn, false);
    styleBtn(playModeBtn, false);
    styleBtn(randomModeBtn, false);
    modeBar.appendChild(gridModeBtn);
    modeBar.appendChild(cropModeBtn);
    modeBar.appendChild(playModeBtn);
    modeBar.appendChild(randomModeBtn);
    container.appendChild(modeBar);

    // Random Mode search (between the view chooser and the random grid).
    // Blank = the whole pool of videos in the path / overridden path.
    const searchRow = document.createElement("div");
    Object.assign(searchRow.style, {
        display: "none",
        flexDirection: "column",
        gap: "3px",
        padding: "0 2px",
        boxSizing: "border-box",
    });
    const searchDirsLabel = document.createElement("label");
    Object.assign(searchDirsLabel.style, {
        display: "flex",
        alignItems: "center",
        gap: "5px",
        fontSize: "11px",
        color: "#9ab",
        cursor: "pointer",
        userSelect: "none",
    });
    searchDirsLabel.title =
        "Unchecked: only the file name is searched. Checked: the subfolder path counts too (needs recursive_search to see subfolders).";
    const searchDirsCb = document.createElement("input");
    searchDirsCb.type = "checkbox";
    searchDirsCb.checked = false;
    searchDirsLabel.appendChild(searchDirsCb);
    searchDirsLabel.appendChild(document.createTextNode("Include directory names"));
    searchRow.appendChild(searchDirsLabel);
    const searchInput = document.createElement("input");
    searchInput.type = "search";
    searchInput.placeholder = "Search videos in path (blank = all)…";
    searchInput.title =
        "Limits Random Mode to videos whose name/subfolder contains ALL these words (case-insensitive)";
    Object.assign(searchInput.style, {
        flex: "1",
        minWidth: "0",
        fontSize: "12px",
        padding: "3px 6px",
        background: "#1b1b1b",
        color: "#ddd",
        border: "1px solid #444",
        borderRadius: "4px",
        boxSizing: "border-box",
    });
    searchRow.appendChild(searchInput);
    container.appendChild(searchRow);

    const mainPanel = document.createElement("div");
    Object.assign(mainPanel.style, { width: "100%", boxSizing: "border-box" });

    const gridWrap = document.createElement("div");
    gridWrap.className = "vgs-grid-wrap";
    Object.assign(gridWrap.style, {
        display: "grid",
        gap: "3px",
        width: "100%",
        background: "#1a1a1a",
        borderRadius: "4px",
        padding: "3px",
        boxSizing: "border-box",
    });
    mainPanel.appendChild(gridWrap);

    const cropPanel = document.createElement("div");
    Object.assign(cropPanel.style, {
        display: "none",
        width: "100%",
        background: "#121212",
        borderRadius: "4px",
        padding: "6px",
        boxSizing: "border-box",
        flexDirection: "column",
        gap: "6px",
        alignItems: "center",
    });
    const cropMeta = document.createElement("div");
    Object.assign(cropMeta.style, {
        fontSize: "11px",
        color: "#9ab",
        textAlign: "center",
        width: "100%",
    });
    cropMeta.textContent = "Click a used image in a set tray to crop it";
    cropPanel.appendChild(cropMeta);

    const cropStage = document.createElement("div");
    Object.assign(cropStage.style, {
        position: "relative",
        width: "100%",
        aspectRatio: "1",
        background: "#000",
        borderRadius: "4px",
        overflow: "hidden",
        touchAction: "none",
    });
    const cropCanvas = document.createElement("canvas");
    Object.assign(cropCanvas.style, {
        width: "100%",
        height: "100%",
        display: "block",
    });
    cropStage.appendChild(cropCanvas);

    // Side drag handles sit ON the crop edges (positioned in refreshCropEditor)
    // and are red when that side is uncropped, green when it is cropped.
    const mkHandle = (cursor) => {
        const h = document.createElement("div");
        Object.assign(h.style, {
            position: "absolute",
            background: CROP_UNCROPPED_COLOR,
            zIndex: "5",
            touchAction: "none",
            cursor,
            borderRadius: "4px",
            display: "none",
            boxShadow: "0 0 0 1px rgba(0,0,0,0.6)",
        });
        cropStage.appendChild(h);
        return h;
    };
    const hLeft = mkHandle("ew-resize");
    const hRight = mkHandle("ew-resize");
    const hTop = mkHandle("ns-resize");
    const hBottom = mkHandle("ns-resize");
    cropPanel.appendChild(cropStage);

    const cropBtns = document.createElement("div");
    Object.assign(cropBtns.style, {
        display: "flex",
        gap: "8px",
        justifyContent: "center",
    });
    const cropResetBtn = document.createElement("button");
    cropResetBtn.textContent = "Reset crop";
    styleBtn(cropResetBtn);
    cropBtns.appendChild(cropResetBtn);
    cropPanel.appendChild(cropBtns);
    mainPanel.appendChild(cropPanel);

    // Playback panel
    const playPanel = document.createElement("div");
    Object.assign(playPanel.style, {
        display: "none",
        width: "100%",
        background: "#121212",
        borderRadius: "4px",
        padding: "6px",
        boxSizing: "border-box",
        flexDirection: "column",
        gap: "6px",
        alignItems: "center",
    });
    const playStage = document.createElement("div");
    Object.assign(playStage.style, {
        position: "relative",
        width: "100%",
        lineHeight: "0",
    });
    const playVideo = document.createElement("video");
    playVideo.muted = false; // audio enabled in Playback Mode
    playVideo.volume = 1;
    playVideo.playsInline = true;
    playVideo.preload = "auto";
    Object.assign(playVideo.style, {
        width: "100%",
        maxHeight: "480px",
        display: "block",
        background: "#000",
        borderRadius: "4px",
        cursor: "pointer",
    });
    playStage.appendChild(playVideo);

    // Volume column (lower right): vertical slider above the mute button
    const volBox = document.createElement("div");
    Object.assign(volBox.style, {
        position: "absolute",
        right: "6px",
        bottom: "6px",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: "4px",
        padding: "4px 3px",
        background: "rgba(0,0,0,0.55)",
        borderRadius: "6px",
        zIndex: "6",
        lineHeight: "normal",
    });
    const volSlider = document.createElement("input");
    volSlider.type = "range";
    volSlider.min = "0";
    volSlider.max = "100";
    volSlider.step = "1";
    volSlider.value = "100";
    volSlider.title = "Volume";
    volSlider.setAttribute("orient", "vertical"); // older Firefox
    Object.assign(volSlider.style, {
        writingMode: "vertical-lr",
        direction: "rtl", // min at the bottom, max at the top
        width: "16px",
        height: "80px",
        margin: "0",
        cursor: "pointer",
    });
    volBox.appendChild(volSlider);
    const muteBtn = document.createElement("button");
    muteBtn.textContent = "🔊";
    muteBtn.title = "Mute / unmute";
    styleBtn(muteBtn);
    Object.assign(muteBtn.style, { padding: "2px 6px", fontSize: "13px" });
    volBox.appendChild(muteBtn);
    playStage.appendChild(volBox);

    // Top-right transparent button: add/remove the frame currently shown
    const playAddBtn = document.createElement("button");
    playAddBtn.textContent = "＋";
    playAddBtn.title = "Add the shown frame to all sets";
    Object.assign(playAddBtn.style, {
        position: "absolute",
        top: "6px",
        right: "6px",
        zIndex: "6",
        fontSize: "11px",
        lineHeight: "normal",
        padding: "3px 9px",
        cursor: "pointer",
        borderRadius: "4px",
        color: "#fff",
        background: "rgba(0,0,0,0.35)",
        border: "1px solid rgba(255,255,255,0.35)",
        opacity: "0.8",
    });
    playAddBtn.addEventListener("mouseenter", () => {
        playAddBtn.style.opacity = "1";
        playAddBtn.style.background = "rgba(0,0,0,0.6)";
    });
    playAddBtn.addEventListener("mouseleave", () => {
        playAddBtn.style.opacity = "0.8";
        playAddBtn.style.background = "rgba(0,0,0,0.35)";
    });
    playStage.appendChild(playAddBtn);
    playPanel.appendChild(playStage);
    const playScrub = document.createElement("input");
    playScrub.type = "range";
    playScrub.min = "0";
    playScrub.max = "1000";
    playScrub.value = "0";
    playScrub.step = "1";
    Object.assign(playScrub.style, { width: "100%", cursor: "pointer" });
    playPanel.appendChild(playScrub);
    const playTime = document.createElement("div");
    Object.assign(playTime.style, {
        fontSize: "11px",
        color: "#9ab",
        textAlign: "center",
        width: "100%",
    });
    playTime.textContent = "0:00 / 0:00";
    playPanel.appendChild(playTime);
    mainPanel.appendChild(playPanel);

    // Random mode grid (separate from selection grid)
    const randomWrap = document.createElement("div");
    randomWrap.className = "vgs-random-wrap";
    Object.assign(randomWrap.style, {
        display: "none",
        gridTemplateColumns: "repeat(2, 1fr)",
        gap: "3px",
        width: "100%",
        background: "#1a1a1a",
        borderRadius: "4px",
        padding: "3px",
        boxSizing: "border-box",
    });
    mainPanel.appendChild(randomWrap);

    container.appendChild(mainPanel);

    const help = document.createElement("div");
    Object.assign(help.style, {
        fontSize: "10px",
        color: "#777",
        textAlign: "center",
    });
    help.textContent =
        "Grid: select frames  •  Sets: drag right to exclude  •  Crop Mode: click used thumb";
    container.appendChild(help);

    const videoEl = document.createElement("video");
    videoEl.muted = true;
    videoEl.playsInline = true;
    videoEl.preload = "auto";
    videoEl.crossOrigin = "anonymous";
    videoEl.style.display = "none";
    container.appendChild(videoEl);

    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = VIDEO_ACCEPT;
    fileInput.style.display = "none";
    document.body.appendChild(fileInput);

    const pathInput = document.createElement("input");
    pathInput.type = "file";
    pathInput.accept = VIDEO_ACCEPT;
    pathInput.style.display = "none";
    document.body.appendChild(pathInput);

    const widget = node.addDOMWidget("vgs_preview", "VGS_PREVIEW", container, {
        serialize: false,
        hideOnZoom: false,
        getValue() {
            return null;
        },
        setValue() {},
    });

    widget.computeSize = function (width) {
        const gs = getWidget(node, "grid_size")?.value || 2;
        const ns = getWidget(node, "num_sets")?.value || 1;
        const cell = Math.max(64, Math.floor((width - 20) / gs));
        return [width, cell * gs + 110 + ns * 80];
    };

    const ui = {
        container,
        stats,
        status,
        setsTray,
        gridModeBtn,
        cropModeBtn,
        playModeBtn,
        randomModeBtn,
        searchRow,
        searchInput,
        searchDirsCb,
        mainPanel,
        gridWrap,
        cropPanel,
        playPanel,
        playVideo,
        volSlider,
        muteBtn,
        playAddBtn,
        playScrub,
        playTime,
        randomWrap,
        cropMeta,
        cropStage,
        cropCanvas,
        cropHandles: { left: hLeft, right: hRight, top: hTop, bottom: hBottom },
        cropResetBtn,
        help,
        videoEl,
        widget,
        fileInput,
        pathInput,
        histPrevBtn,
        histNextBtn,
        cells: [],
        videoHistory: [],
        historyIndex: -1,
        pool: new Set(),
        sets: [[], [], []],
        crops: {},
        viewMode: "grid",
        cropTarget: null,
        rnd: {
            pool: null, // prefetch queue for the current search context
            shown: null, // { picks } — the list displayed in Random Mode (persists)
            listCache: null,
            listPromise: null,
            listPromiseKey: null,
            renderQueued: false,
        },
        _removed: false,
        _playScrubbing: false,
        frameIndices: [],
        loadGen: 0,
        _blobUrl: null,
        _previewMode: null,
        frameStore: {}, // frame number → { src, full }
        fps: 24,
        totalFrames: 0,
        _loadedVideoKey: null,
        _prevNumSets: getNumSets(node),
    };
    node._vgsPreview = ui;

    histPrevBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        goVideoHistory(node, -1);
    });
    histNextBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        goVideoHistory(node, 1);
    });

    gridModeBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        setViewMode(node, "grid");
    });
    cropModeBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        setViewMode(node, "crop");
    });
    playModeBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        setViewMode(node, "playback");
    });
    randomModeBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        // Already in Random Mode → pressing it again re-rolls
        if (ui.viewMode === "random") rerollRandom(node);
        else setViewMode(node, "random");
    });
    let searchTimer = null;
    const applySearch = () => {
        clearTimeout(searchTimer);
        node.properties = node.properties || {};
        node.properties.vgs_search = searchInput.value;
        node.properties.vgs_search_dirs = searchDirsCb.checked;
        syncRandomContext(node);
    };
    searchDirsCb.addEventListener("change", applySearch);
    for (const evt of ["pointerdown", "mousedown", "click", "dblclick"]) {
        searchDirsCb.addEventListener(evt, (e) => e.stopPropagation());
    }
    searchInput.addEventListener("input", () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(applySearch, 450);
    });
    searchInput.addEventListener("search", applySearch);
    searchInput.addEventListener("keydown", (e) => {
        e.stopPropagation(); // keep ComfyUI shortcuts out of the text field
        if (e.key === "Enter") applySearch();
    });
    for (const evt of ["keyup", "keypress", "pointerdown", "mousedown", "dblclick"]) {
        searchInput.addEventListener(evt, (e) => e.stopPropagation());
    }
    setupPlaybackControls(node);
    cropResetBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        resetCurrentCrop(node);
    });
    setupCropHandles(node);

    pathBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        app.canvas.node_widget = null;
        pathInput.value = "";
        pathInput.click();
    });
    pathInput.addEventListener("change", async () => {
        const file = pathInput.files?.[0];
        if (file) await applySetPathBrowserFallback(node, file);
    });

    randomBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        app.canvas.node_widget = null;
        pickRandomVideo(node);
    });

    uploadBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        app.canvas.node_widget = null;
        fileInput.value = "";
        fileInput.click();
    });
    fileInput.addEventListener("change", async () => {
        const file = fileInput.files?.[0];
        if (file) await handleUploadedFile(node, file);
    });

    const origOnRemoved = node.onRemoved;
    node.onRemoved = function () {
        ui._removed = true;
        if (ui.rnd.pool) ui.rnd.pool.dead = true;
        revokeBlobUrl(this);
        fileInput.remove();
        pathInput.remove();
        origOnRemoved?.apply(this, arguments);
    };

    return ui;
}

function hideAllMainPanels(ui) {
    ui.gridWrap.style.display = "none";
    ui.cropPanel.style.display = "none";
    ui.playPanel.style.display = "none";
    ui.randomWrap.style.display = "none";
    ui.searchRow.style.display = "none";
    // Pause playback when leaving playback mode
    try {
        ui.playVideo.pause();
    } catch (_) {}
}

function setViewMode(node, mode) {
    const ui = ensurePreviewUI(node);
    ui.viewMode = mode;
    styleBtn(ui.gridModeBtn, mode === "grid");
    styleBtn(ui.cropModeBtn, mode === "crop");
    styleBtn(ui.playModeBtn, mode === "playback");
    styleBtn(ui.randomModeBtn, mode === "random");
    hideAllMainPanels(ui);

    if (mode === "grid") {
        ui.gridWrap.style.display = "grid";
        ui.help.textContent =
            "Grid: select frames (kept when grid changes)  •  Sets: drag right to exclude, × removes  •  click used thumb → Crop";
    } else if (mode === "crop") {
        ui.cropPanel.style.display = "flex";
        ui.help.textContent = cropHelpText(node);
        if (ui.cropTarget) {
            refreshCropEditor(node);
        } else {
            ui.cropMeta.textContent = "Click a used image in a set tray to crop it";
            positionCropHandles(ui, { l: 0, t: 0, r: 0, b: 0 }, null, "full");
            const ctx = ui.cropCanvas.getContext("2d");
            ui.cropCanvas.width = 256;
            ui.cropCanvas.height = 256;
            ctx.fillStyle = "#111";
            ctx.fillRect(0, 0, 256, 256);
        }
    } else if (mode === "playback") {
        ui.playPanel.style.display = "flex";
        ui.help.textContent =
            "Click video to pause/play  •  scrub to seek  •  top-right ＋/－ adds/removes the shown frame  •  volume: lower right";
        startPlayback(node);
    } else if (mode === "random") {
        ui.randomWrap.style.display = "grid";
        ui.searchRow.style.display = "flex";
        ui.help.textContent =
            "Click a cell to open that video  •  list is kept until re-rolled (🎲 or Random Mode again)  •  search filters, blank = all";
        showRandomMode(node);
    }
    node.setDirtyCanvas(true, true);
}

function resolveCurrentVideoQuery(node) {
    const ui = node._vgsPreview;
    const override = getOverride(node);
    const videoName = getWidget(node, "video")?.value;
    const hasName = !!videoName && !String(videoName).startsWith("(no videos");
    // alt_filename lets the server fall back to ComfyUI/input/<name> when the
    // file is not under video_path_override (e.g. a dragged-in video). Run does
    // the same (vgs_common.resolve_video_path).
    const withAlt = (q) =>
        override && !overrideIsFile(override) && hasName
            ? { ...q, alt_filename: String(videoName) }
            : q;
    if (ui?._absolutePath) return withAlt({ path: ui._absolutePath });
    if (override) {
        const norm = override.replace(/\\/g, "/");
        if (overrideIsFile(override)) return { path: override };
        if (hasName) {
            return withAlt({
                path: norm.replace(/\/+$/, "") + "/" + String(videoName).replace(/^\/+/, ""),
            });
        }
    }
    if (hasName) return { filename: videoName };
    return null;
}

async function ensureFullResSource(node, frame) {
    const ui = node._vgsPreview;
    if (!ui) return null;
    const rec = ui.frameStore[frame];
    if (rec?.full && rec.full.complete && rec.full.naturalWidth) return rec.full;
    const keyAtStart = ui._loadedVideoKey;
    try {
        const img = await fetchFrameImage(node, frame, { full: true });
        if (!img) return frameSourceImg(ui, frame);
        if (ui._loadedVideoKey !== keyAtStart) return null; // video changed meanwhile
        storeFrameImage(ui, frame, { full: img });
        return img;
    } catch (err) {
        console.warn("[VideoGridSampler] full-res fetch failed", err);
        return frameSourceImg(ui, frame);
    }
}

async function openCropFor(node, setIdx, cellIndex) {
    // cellIndex is the video FRAME NUMBER (name kept for brevity)
    const ui = ensurePreviewUI(node);
    ui.cropTarget = { setIdx, cellIndex };
    setViewMode(node, "crop");
    ui.cropMeta.textContent = `Set ${setIdx + 1}  ·  frame ${cellIndex}  ·  loading full-res…`;
    await ensureFullResSource(node, cellIndex);
    refreshCropEditor(node);
    renderSetsTray(node);
}

function resetCurrentCrop(node) {
    const ui = node._vgsPreview;
    if (!ui?.cropTarget) return;
    const { setIdx, cellIndex } = ui.cropTarget;
    delete ui.crops[cropKey(setIdx, cellIndex)];
    syncCropsWidget(node);
    refreshCropEditor(node);
    renderSetsTray(node);
}

/** Where the full frame sits inside the square stage, as 0..1 fractions. */
function frameLayoutInStage(src) {
    const [sw, sh] = elDims(src);
    if (!sw || !sh) return null;
    let iw = 1, ih = 1;
    if (sw >= sh) ih = sh / sw;
    else iw = sw / sh;
    return { ix: (1 - iw) / 2, iy: (1 - ih) / 2, iw, ih, sw, sh };
}

/**
 * Layout of the CROPPED result, contain-fitted into the square stage (zoom mode).
 * vx/vy = fraction of the full frame still visible.
 */
function zoomLayoutInStage(src, crop) {
    const [sw, sh] = elDims(src);
    if (!sw || !sh) return null;
    const vx = Math.max(1e-6, 1 - crop.l - crop.r);
    const vy = Math.max(1e-6, 1 - crop.t - crop.b);
    const A = (sw * vx) / (sh * vy);
    let iw = 1, ih = 1;
    if (A >= 1) ih = 1 / A;
    else iw = A;
    return { ix: (1 - iw) / 2, iy: (1 - ih) / 2, iw, ih, vx, vy, sw, sh };
}

/**
 * Place the four side bars. zoom: on the edges of the displayed (cropped)
 * image. full: on the crop box drawn over the full frame. Colour always
 * reflects whether that side is cropped (green) or not (red).
 */
function positionCropHandles(ui, crop, L, mode = "full") {
    const H = ui.cropHandles;
    if (!L) {
        for (const h of Object.values(H)) h.style.display = "none";
        return;
    }
    const { ix, iy, iw, ih } = L;
    let x0, x1, y0, y1;
    if (mode === "zoom") {
        x0 = ix; x1 = ix + iw; y0 = iy; y1 = iy + ih;
    } else {
        x0 = ix + crop.l * iw;
        x1 = ix + (1 - crop.r) * iw;
        y0 = iy + crop.t * ih;
        y1 = iy + (1 - crop.b) * ih;
    }
    const midX = (x0 + x1) / 2;
    const midY = (y0 + y1) / 2;
    const spanW = Math.max(0, x1 - x0) * 100;
    const spanH = Math.max(0, y1 - y0) * 100;
    // Bars sit just INSIDE the box, flush with each edge, so an uncropped
    // side (edge of the frame) is never clipped by the stage.
    const place = (h, left, top, w, hh, color, tf) => {
        Object.assign(h.style, {
            display: "block",
            left: `${left * 100}%`,
            top: `${top * 100}%`,
            width: w,
            height: hh,
            transform: tf,
            background: color,
        });
    };
    place(H.left, x0, midY, "10px", `max(28px, ${spanH * 0.5}%)`, sideColor(crop.l), "translate(0, -50%)");
    place(H.right, x1, midY, "10px", `max(28px, ${spanH * 0.5}%)`, sideColor(crop.r), "translate(-100%, -50%)");
    place(H.top, midX, y0, `max(28px, ${spanW * 0.5}%)`, "10px", sideColor(crop.t), "translate(-50%, 0)");
    place(H.bottom, midX, y1, `max(28px, ${spanW * 0.5}%)`, "10px", sideColor(crop.b), "translate(-50%, -100%)");
}

function cropStageSize(ui) {
    const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
    return Math.max(320, Math.round((ui.cropStage.clientWidth || 320) * dpr));
}

function strokeSides(ctx, x0, y0, x1, y1, crop) {
    ctx.lineWidth = 3;
    const line = (ax, ay, bx, by, color) => {
        ctx.strokeStyle = color;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.stroke();
    };
    line(x0, y0, x0, y1, sideColor(crop.l));
    line(x1, y0, x1, y1, sideColor(crop.r));
    line(x0, y0, x1, y0, sideColor(crop.t));
    line(x0, y1, x1, y1, sideColor(crop.b));
}

/** zoom mode: the cropped result, enlarged — shows whether it is usable as a reference. */
function drawCropEditorZoom(ui, setIdx, frame) {
    const canvas = ui.cropCanvas;
    const size = cropStageSize(ui);
    const crop = getCrop(ui, setIdx, frame);
    const src = frameSourceImg(ui, frame);
    const Z = src ? zoomLayoutInStage(src, crop) : null;
    positionCropHandles(ui, crop, Z, "zoom");
    if (!Z) {
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, size, size);
        return null;
    }
    drawCroppedToCanvas(ui, setIdx, frame, canvas, size, size);
    const ctx = canvas.getContext("2d");
    const x0 = Z.ix * size, x1 = (Z.ix + Z.iw) * size;
    const y0 = Z.iy * size, y1 = (Z.iy + Z.ih) * size;
    strokeSides(ctx, x0, y0, x1, y1, crop);
    return Z;
}

/** full mode: whole frame, dimmed outside the crop box; box sides coloured. */
function drawCropEditorFull(ui, setIdx, frame) {
    const canvas = ui.cropCanvas;
    const size = cropStageSize(ui);
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, size, size);
    const crop = getCrop(ui, setIdx, frame);
    const src = frameSourceImg(ui, frame);
    const L = src ? frameLayoutInStage(src) : null;
    positionCropHandles(ui, crop, L, "full");
    if (!L) return null;

    const px = (v) => v * size;
    ctx.drawImage(src, px(L.ix), px(L.iy), px(L.iw), px(L.ih));

    const x0 = px(L.ix + crop.l * L.iw);
    const x1 = px(L.ix + (1 - crop.r) * L.iw);
    const y0 = px(L.iy + crop.t * L.ih);
    const y1 = px(L.iy + (1 - crop.b) * L.ih);
    const fx0 = px(L.ix), fx1 = px(L.ix + L.iw);
    const fy0 = px(L.iy), fy1 = px(L.iy + L.ih);

    ctx.fillStyle = "rgba(0,0,0,0.6)";
    ctx.fillRect(fx0, fy0, fx1 - fx0, y0 - fy0); // above
    ctx.fillRect(fx0, y1, fx1 - fx0, fy1 - y1); // below
    ctx.fillRect(fx0, y0, x0 - fx0, y1 - y0); // left
    ctx.fillRect(x1, y0, fx1 - x1, y1 - y0); // right
    strokeSides(ctx, x0, y0, x1, y1, crop);
    return L;
}

function drawCropEditor(ui, setIdx, frame, mode) {
    return mode === "full"
        ? drawCropEditorFull(ui, setIdx, frame)
        : drawCropEditorZoom(ui, setIdx, frame);
}

function refreshCropEditor(node) {
    const ui = node._vgsPreview;
    if (!ui?.cropTarget) return;
    const { setIdx, cellIndex } = ui.cropTarget;
    const crop = getCrop(ui, setIdx, cellIndex);
    const full = ui.frameStore[cellIndex]?.full;
    let resNote = "";
    if (full?.naturalWidth) {
        const ow = Math.max(1, Math.round(full.naturalWidth * (1 - crop.l - crop.r)));
        const oh = Math.max(1, Math.round(full.naturalHeight * (1 - crop.t - crop.b)));
        resNote = `  ·  ${full.naturalWidth}×${full.naturalHeight}`;
        if (isCropped(ui, setIdx, cellIndex)) resNote += ` → ${ow}×${oh}`;
        const upN = upscaleFactorJS(ow, oh, Number(getWidget(node, "minimum_megapixels")?.value) || 0);
        if (upN > 1) resNote += `  ·  ×${upN} → ${ow * upN}×${oh * upN}`;
    }
    ui.cropMeta.textContent =
        `Set ${setIdx + 1}  ·  frame ${cellIndex}` +
        `  ·  L${pct(crop.l)} T${pct(crop.t)} R${pct(crop.r)} B${pct(crop.b)}` +
        resNote;
    drawCropEditor(ui, setIdx, cellIndex, getCropMode(node));
}

function formatTime(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${String(s).padStart(2, "0")}`;
}

function setupPlaybackControls(node) {
    const ui = ensurePreviewUI(node);
    if (ui._playControlsReady) return;
    ui._playControlsReady = true;

    ui.playVideo.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const v = ui.playVideo;
        if (!v.paused) {
            v.pause();
        } else {
            // Restart if at (or very near) the end; otherwise resume
            if (v.duration && v.currentTime >= v.duration - 0.15) {
                v.currentTime = 0;
            }
            v.play().catch(() => {});
        }
    });
    // Double-click paused video restarts from 0 — use click when paused to toggle play,
    // and if was paused at end, restart. Simpler: click toggles; if paused and near end, restart.
    ui.playVideo.addEventListener("ended", () => {
        ui.playVideo.currentTime = 0;
    });

    // Distinct restart: when paused, click plays; when user wants restart they scrub to 0
    // Re-read: "clicking the video pausing or restarting playback"
    // Interpret as: click pauses if playing; click plays/restarts if paused (from current or from 0)
    // Better UX: toggle play/pause. Scrub for position.

    ui.playScrub.addEventListener("pointerdown", () => {
        ui._playScrubbing = true;
        ui.playVideo.pause();
    });
    ui.playScrub.addEventListener("input", () => {
        const v = ui.playVideo;
        if (!v.duration) return;
        const t = (parseFloat(ui.playScrub.value) / 1000) * v.duration;
        v.currentTime = t;
        ui.playTime.textContent = `${formatTime(t)} / ${formatTime(v.duration)}`;
        updatePlayAddBtn(node);
    });
    ui.playScrub.addEventListener("pointerup", () => {
        ui._playScrubbing = false;
    });
    ui.playVideo.addEventListener("timeupdate", () => {
        updatePlayAddBtn(node);
        if (ui._playScrubbing) return;
        const v = ui.playVideo;
        if (!v.duration) return;
        ui.playScrub.value = String(Math.round((v.currentTime / v.duration) * 1000));
        ui.playTime.textContent = `${formatTime(v.currentTime)} / ${formatTime(v.duration)}`;
    });
    ui.playVideo.addEventListener("loadedmetadata", () => {
        ui.playTime.textContent = `0:00 / ${formatTime(ui.playVideo.duration)}`;
        ui.playScrub.value = "0";
    });
    ui.playVideo.addEventListener("error", () => {
        if (ui.playVideo.getAttribute("src")) {
            ui.playTime.textContent =
                "Browser cannot play this video (codec?) — Grid/Crop still work";
        }
    });

    // --- Add / remove the shown frame (top-right button) ---
    for (const evt of ["seeked", "pause", "play", "loadeddata", "emptied"]) {
        ui.playVideo.addEventListener(evt, () => updatePlayAddBtn(node));
    }
    ui.playAddBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        togglePlaybackFrame(node);
    });
    for (const evt of ["pointerdown", "mousedown", "dblclick"]) {
        ui.playAddBtn.addEventListener(evt, (e) => e.stopPropagation());
    }

    // --- Volume / mute (lower-right column) ---
    const refreshVolumeUI = () => {
        const v = ui.playVideo;
        const effective = v.muted ? 0 : v.volume;
        ui.volSlider.value = String(Math.round(effective * 100));
        ui.muteBtn.textContent =
            v.muted || v.volume === 0 ? "🔇" : v.volume < 0.5 ? "🔉" : "🔊";
        ui.muteBtn.title = v.muted ? "Unmute" : "Mute";
    };
    ui.playVideo.addEventListener("volumechange", refreshVolumeUI);
    const setVolume = (frac) => {
        const v = ui.playVideo;
        const f = Math.max(0, Math.min(1, frac));
        v.volume = f;
        v.muted = f === 0;
    };
    ui.volSlider.addEventListener("input", () => {
        setVolume(parseFloat(ui.volSlider.value) / 100);
    });
    ui.volSlider.addEventListener("wheel", (e) => {
        // Adjust volume instead of zooming the ComfyUI canvas
        e.preventDefault();
        e.stopPropagation();
        const v = ui.playVideo;
        const cur = v.muted ? 0 : v.volume;
        setVolume(cur + (e.deltaY < 0 ? 0.05 : -0.05));
    }, { passive: false });
    ui.muteBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const v = ui.playVideo;
        if (v.muted || v.volume === 0) {
            if (v.volume === 0) v.volume = 0.5;
            v.muted = false;
        } else {
            v.muted = true;
        }
    });
    // Keep canvas from treating drags on the volume column as node drags
    for (const evt of ["pointerdown", "mousedown", "click", "dblclick"]) {
        ui.volSlider.addEventListener(evt, (e) => e.stopPropagation());
        ui.muteBtn.addEventListener(evt, (e) => e.stopPropagation());
    }
    refreshVolumeUI();
}

/** URL the Playback Mode <video> should stream for the node's current video. */
function resolvePlaybackUrl(node) {
    const ui = node._vgsPreview;
    if (!ui) return null;
    if (ui._previewMode === "blob" && ui._blobUrl) return ui._blobUrl;
    const query = resolveCurrentVideoQuery(node);
    if (!query) return null;
    // Our own route handles absolute paths AND input/ filenames (incl. subfolders)
    return api.apiURL(
        `/videogridsampler/view?${new URLSearchParams(query).toString()}`
    );
}

/**
 * Point the Playback Mode <video> at the current video.
 * Called when entering Playback Mode and whenever the video changes while
 * Playback Mode is open (Random video, history, upload, typing a path…).
 */
function syncPlayback(node, { forcePlay = true } = {}) {
    const ui = ensurePreviewUI(node);
    setupPlaybackControls(node);
    const url = resolvePlaybackUrl(node);
    if (!url) {
        ui.playVideo.removeAttribute("src");
        ui.playVideo.load();
        ui.playScrub.value = "0";
        ui.playTime.textContent = "No video loaded";
        return;
    }
    const changed = ui.playVideo.getAttribute("src") !== url;
    if (changed) {
        ui.playVideo.src = url;
        ui.playVideo.load();
        ui.playScrub.value = "0";
        ui.playTime.textContent = "Loading…";
    }
    if (forcePlay || changed) {
        const p = ui.playVideo.play();
        if (p?.catch) {
            p.catch((err) => {
                // Autoplay-with-sound blocked: fall back to muted so it still plays
                if (err?.name === "NotAllowedError") {
                    ui.playVideo.muted = true;
                    ui.playVideo.play().catch(() => {});
                }
            });
        }
    }
}

function startPlayback(node) {
    syncPlayback(node, { forcePlay: true });
    updatePlayAddBtn(node);
}

/** Video frame number currently shown in Playback Mode (null if nothing loaded). */
function currentPlaybackFrame(ui) {
    const v = ui?.playVideo;
    if (!v || !v.getAttribute("src") || !(v.readyState >= 1)) return null;
    const fps = ui.fps > 0 ? ui.fps : 24;
    let f = Math.round(v.currentTime * fps);
    if (ui.totalFrames > 0) f = Math.min(ui.totalFrames - 1, f);
    return Math.max(0, f);
}

function highlightTrayFrame(ui, frame) {
    if (!ui?.setsTray) return;
    for (const el of ui.setsTray.querySelectorAll("[data-cell-index]")) {
        const on = frame != null && parseInt(el.dataset.cellIndex, 10) === frame;
        el.style.boxShadow = on ? "0 0 0 2px #fff" : "none";
    }
}

function updatePlayAddBtn(node) {
    const ui = node._vgsPreview;
    if (!ui?.playAddBtn) return;
    const f = ui.viewMode === "playback" || ui.playPanel.style.display !== "none"
        ? currentPlaybackFrame(ui)
        : null;
    if (f == null) {
        ui.playAddBtn.textContent = "＋";
        ui.playAddBtn.title = "Add the shown frame to all sets";
        ui.playAddBtn.disabled = true;
        highlightTrayFrame(ui, null);
        return;
    }
    ui.playAddBtn.disabled = false;
    const inSets = ui.pool.has(f);
    ui.playAddBtn.textContent = inSets ? `－ ${f}` : `＋ ${f}`;
    ui.playAddBtn.title = inSets
        ? `Remove frame ${f} from all sets`
        : `Add frame ${f} to all sets`;
    ui.playAddBtn.style.borderColor = inSets ? "#4af" : "rgba(255,255,255,0.35)";
    highlightTrayFrame(ui, ui.viewMode === "playback" ? f : null);
}

async function togglePlaybackFrame(node) {
    const ui = ensurePreviewUI(node);
    const frame = currentPlaybackFrame(ui);
    if (frame == null) return;
    if (ui.pool.has(frame)) {
        removeFrameFromAll(node, frame);
        onSelectionChanged(node);
        return;
    }
    if (!frameSourceImg(ui, frame)) {
        const v = ui.playVideo;
        let done = false;
        try {
            if (v.videoWidth) {
                const oc = snapshotToCanvas(v, v.videoWidth, v.videoHeight);
                storeFrameImage(ui, frame, { src: oc });
                done = true;
            }
        } catch (err) {
            console.warn("[VideoGridSampler] playback snapshot failed, using server frame", err);
        }
        if (!done) {
            try {
                const im = await fetchFrameImage(node, frame, { maxSide: 256 });
                if (im) storeFrameImage(ui, frame, { src: im });
            } catch (_) {}
        }
    }
    addFrameToAll(node, frame);
    onSelectionChanged(node);
}

/** Called by the loaders whenever the node's current video may have changed. */
function onVideoChanged(node) {
    const ui = node._vgsPreview;
    if (ui && ui.viewMode === "playback") syncPlayback(node, { forcePlay: false });
}

// ---------------------------------------------------------------------------
// Random pool / queue
//
// A background queue keeps freshly sampled random "picks" (a random video + one
// random frame, already decoded) ready at all times, whatever view is open —
// useful when the videos live on mechanical disks. Requests are made a couple at
// a time so the disk is not thrashed, and listing/decoding happen on the server
// (in worker threads), never blocking the UI.
//
//  * Random Mode shows a persistent list. It is only re-rolled by 🎲 Random video
//    while in Random Mode, or by pressing Random Mode again while already in it.
//    Switching views and coming back shows the same frames.
//  * Outside Random Mode, 🎲 Random video takes a ready pick from the same queue,
//    so Playback / Grid Mode get a new video instantly.
//  * Changing video_path_override, recursive_search or the search text starts a
//    new pool (and a new list). grid_size only changes how many cells show.
// ---------------------------------------------------------------------------
const RANDOM_SPARE = 4; // extra ready picks for single-video requests
const RANDOM_CONCURRENCY = 2; // parallel fetches (kept low for mechanical disks)
const LIST_CACHE_MS = 10 * 60 * 1000;

function getRandomQuery(node) {
    return (node._vgsPreview?.searchInput?.value || "").trim();
}

function randomCtx(node) {
    return {
        override: getOverride(node),
        recursive: (getWidget(node, "recursive_search")?.value || "no") === "yes",
        query: getRandomQuery(node),
        includeDirs: !!node._vgsPreview?.searchDirsCb?.checked,
    };
}

function randomCtxKey(ctx) {
    return [
        ctx.override,
        ctx.recursive ? "r" : "f",
        ctx.query.toLowerCase(),
        ctx.includeDirs ? "d" : "n",
    ].join("\u0001");
}

function randomCellCount(node) {
    const gs = Math.max(1, getWidget(node, "grid_size")?.value || 2);
    return gs * gs;
}

function loadImageUrl(url) {
    return new Promise((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = () => reject(new Error("image load failed"));
        im.src = url;
    });
}

/** One directory listing per (path, recursive), cached; filtering is done client-side. */
async function getVideoListing(node, ctx) {
    const ui = node._vgsPreview;
    const dirParam = ctx.override || "input";
    const key = dirParam + "\u0001" + (ctx.recursive ? "r" : "f");
    const c = ui.rnd.listCache;
    if (c && c.key === key && Date.now() - c.time < LIST_CACHE_MS) return c;
    if (ui.rnd.listPromise && ui.rnd.listPromiseKey === key) return ui.rnd.listPromise;
    const promise = (async () => {
        try {
            const resp = await api.fetchApi(
                `/videogridsampler/list?dir=${encodeURIComponent(dirParam)}` +
                    (ctx.recursive ? "&recursive=1" : "")
            );
            const data = await resp.json();
            const entry = {
                key,
                time: Date.now(),
                ok: !!data.ok,
                error: data.error || "",
                dir: data.dir || dirParam,
                files: data.files || [],
            };
            if (entry.ok) ui.rnd.listCache = entry;
            return entry;
        } catch (err) {
            console.error("[VideoGridSampler] list failed", err);
            return { key, ok: false, error: "list failed", dir: dirParam, files: [] };
        } finally {
            if (ui.rnd.listPromiseKey === key) ui.rnd.listPromise = null;
        }
    })();
    ui.rnd.listPromise = promise;
    ui.rnd.listPromiseKey = key;
    return promise;
}

function shuffleInPlace(a) {
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

function newRandomPool(node, ctx) {
    const pool = {
        key: randomCtxKey(ctx),
        ctx,
        dead: false,
        ready: [],
        inflight: 0,
        workers: 0,
        failures: 0,
        bag: [],
        files: null, // null until listed
        listDir: "",
        filesError: "",
        filesPromise: null,
    };
    pool.filesPromise = (async () => {
        const listing = await getVideoListing(node, ctx);
        if (pool.dead) return;
        pool.listDir = listing.dir;
        if (!listing.ok) {
            pool.files = [];
            pool.filesError = listing.error || "could not list videos";
        } else {
            const terms = ctx.query.toLowerCase().split(/\s+/).filter(Boolean);
            const root = String(listing.dir).replace(/[/\\]+$/, "");
            pool.files = listing.files
                .filter((f) => {
                    // Unchecked "Include directory names": match the file name only
                    const hay = (ctx.includeDirs ? f : f.split("/").pop()).toLowerCase();
                    return terms.every((t) => hay.includes(t));
                })
                .map((f) =>
                    ctx.override
                        ? { path: (root + "/" + f).replace(/\\/g, "/"), label: f }
                        : { filename: f, label: f }
                );
        }
        onPoolProgress(node, pool);
    })();
    return pool;
}

/** The pool for the current context; a context change starts a new pool + list. */
function ensurePool(node) {
    const ui = ensurePreviewUI(node);
    const ctx = randomCtx(node);
    const key = randomCtxKey(ctx);
    if (ui.rnd.pool && ui.rnd.pool.key === key) return ui.rnd.pool;
    if (ui.rnd.pool) ui.rnd.pool.dead = true;
    ui.rnd.shown = null; // the displayed list belonged to the old context
    ui.rnd.pool = newRandomPool(node, ctx);
    return ui.rnd.pool;
}

function syncRandomContext(node) {
    const ui = node._vgsPreview;
    if (!ui) return;
    const before = ui.rnd.pool;
    const pool = ensurePool(node);
    if (pool !== before) {
        if (ui.viewMode === "random") showRandomMode(node);
        kickPump(node);
    }
}

function poolTarget(node) {
    return randomCellCount(node) + RANDOM_SPARE;
}

function needMorePicks(node, pool) {
    return (
        !pool.dead &&
        !node._vgsPreview?._removed &&
        pool.failures < 12 &&
        (pool.files === null || pool.files.length > 0) &&
        pool.ready.length + pool.inflight < poolTarget(node)
    );
}

function kickPump(node) {
    const ui = node._vgsPreview;
    if (!ui || ui._removed) return;
    const pool = ensurePool(node);
    while (pool.workers < RANDOM_CONCURRENCY && needMorePicks(node, pool)) {
        pool.workers++;
        runPoolWorker(node, pool).finally(() => {
            pool.workers--;
        });
    }
}

async function runPoolWorker(node, pool) {
    await pool.filesPromise;
    while (needMorePicks(node, pool)) {
        pool.inflight++;
        let pick = null;
        try {
            pick = await makeRandomPick(node, pool);
        } catch (err) {
            pick = null;
        }
        pool.inflight--;
        if (pool.dead) return;
        if (pick) {
            pool.failures = 0;
            pool.ready.push(pick);
            onPoolProgress(node, pool);
        } else {
            pool.failures++;
        }
    }
}

/** A random video (without repeats until the whole pool has been used) + a random frame. */
async function makeRandomPick(node, pool) {
    if (!pool.files || !pool.files.length) return null;
    if (!pool.bag.length) pool.bag = shuffleInPlace(pool.files.slice());
    const file = pool.bag.pop();
    const target = file.path ? { path: file.path } : { filename: file.filename };
    const infoResp = await api.fetchApi(
        `/videogridsampler/info?${new URLSearchParams(target).toString()}`
    );
    const info = await infoResp.json();
    if (!info.ok || pool.dead) return null;
    const tf = Math.max(1, info.total_frames || 1);
    const offset = Math.max(1, Math.floor(tf / 20)); // avoid fade-in
    const span = Math.max(1, tf - offset);
    const frameIndex = Math.min(tf - 1, offset + Math.floor(Math.random() * span));
    const img = await loadImageUrl(
        api.apiURL(
            `/videogridsampler/frame?${new URLSearchParams({
                ...target,
                index: String(frameIndex),
                max_side: "256",
            }).toString()}`
        )
    );
    if (pool.dead) return null;
    return { ...file, frameIndex, img, totalFrames: tf };
}

/** Top up the displayed list from the ready queue (also trims/grows with grid_size). */
function fillShown(node) {
    const ui = node._vgsPreview;
    const shown = ui?.rnd.shown;
    const pool = ui?.rnd.pool;
    if (!shown || !pool) return;
    const cells = randomCellCount(node);
    if (shown.picks.length > cells) shown.picks.length = cells;
    while (shown.picks.length < cells && pool.ready.length) {
        shown.picks.push(pool.ready.shift());
    }
}

function onPoolProgress(node, pool) {
    const ui = node._vgsPreview;
    if (!ui || ui.rnd.pool !== pool) return;
    if (ui.rnd.shown) {
        const before = ui.rnd.shown.picks.length;
        fillShown(node);
        if (ui.rnd.shown.picks.length !== before) kickPump(node);
    }
    if (ui.viewMode === "random") scheduleRandomRender(node);
}

function scheduleRandomRender(node) {
    const ui = node._vgsPreview;
    if (!ui || ui.rnd.renderQueued) return;
    ui.rnd.renderQueued = true;
    requestAnimationFrame(() => {
        ui.rnd.renderQueued = false;
        if (ui.viewMode === "random") renderRandomMode(node);
    });
}

/** Entering Random Mode: show the existing list (no re-roll). */
function showRandomMode(node) {
    const ui = ensurePreviewUI(node);
    ensurePool(node);
    if (!ui.rnd.shown) ui.rnd.shown = { picks: [] };
    fillShown(node);
    kickPump(node);
    renderRandomMode(node);
}

/** Explicit re-roll: new list from the ready queue; the next one starts loading. */
function rerollRandom(node) {
    const ui = ensurePreviewUI(node);
    ensurePool(node);
    ui.rnd.shown = { picks: [] };
    fillShown(node);
    kickPump(node);
    renderRandomMode(node);
}

function makeRandomCellEl(node, pick) {
    const cell = document.createElement("div");
    Object.assign(cell.style, {
        position: "relative",
        aspectRatio: "1",
        background: "#111",
        borderRadius: "3px",
        overflow: "hidden",
        border: "2px solid transparent",
        boxSizing: "border-box",
        cursor: pick ? "pointer" : "default",
    });
    const canvas = document.createElement("canvas");
    Object.assign(canvas.style, { width: "100%", height: "100%", display: "block" });
    cell.appendChild(canvas);
    const label = document.createElement("span");
    Object.assign(label.style, {
        position: "absolute",
        bottom: "2px",
        left: "3px",
        right: "3px",
        fontSize: "9px",
        color: "#fff",
        textShadow: "0 0 3px #000",
        pointerEvents: "none",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
    });
    cell.appendChild(label);
    if (!pick) {
        label.textContent = "…";
        return cell;
    }
    const size = 128;
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    const img = pick.img;
    const scale = Math.min(size / img.width, size / img.height);
    const dw = img.width * scale;
    const dh = img.height * scale;
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, size, size);
    ctx.drawImage(img, (size - dw) / 2, (size - dh) / 2, dw, dh);
    label.textContent = `${pick.label}  ·  f${pick.frameIndex}`;
    cell.title = `${pick.label}\nClick to open this video in Grid Mode`;
    cell.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        selectRandomCellVideo(node, pick);
    });
    return cell;
}

function renderRandomMode(node) {
    const ui = ensurePreviewUI(node);
    const pool = ui.rnd.pool;
    const shown = ui.rnd.shown;
    if (!pool || !shown) return;
    const gridSize = Math.max(1, getWidget(node, "grid_size")?.value || 2);
    const cells = gridSize * gridSize;
    ui.randomWrap.innerHTML = "";
    ui.randomWrap.style.gridTemplateColumns = `repeat(${gridSize}, 1fr)`;
    for (let i = 0; i < cells; i++) {
        ui.randomWrap.appendChild(makeRandomCellEl(node, shown.picks[i] || null));
    }

    const q = pool.ctx.query;
    if (pool.files === null) {
        ui.status.textContent = "Listing videos…";
    } else if (pool.filesError) {
        ui.status.textContent = `Random Mode: ${pool.filesError}`;
    } else if (!pool.files.length) {
        ui.status.textContent = q
            ? `No videos match "${q}" in ${pool.listDir}`
            : `No videos found in ${pool.listDir}`;
    } else {
        ui.status.textContent =
            `${shown.picks.length}/${cells} random frames  ·  ` +
            `${pool.files.length} video${pool.files.length === 1 ? "" : "s"}` +
            (q ? ` match "${q}"${pool.ctx.includeDirs ? " (incl. folders)" : ""}` : "") +
            `  ·  ${pool.ready.length} queued`;
    }
    node.setDirtyCanvas(true, true);
}

/** Open a picked video (from Random Mode or the queue). */
async function applyRandomVideo(node, pick, { toGrid }) {
    const ui = ensurePreviewUI(node);
    const videoW = getWidget(node, "video");
    const override = getOverride(node);
    // NOTE: video_path_override is never written here — typing only.
    const name = pick.path ? pick.label : pick.filename;
    if (videoW) {
        videoW.value = name;
        if (videoW.inputEl) videoW.inputEl.value = name;
    }
    revokeBlobUrl(node);
    if (pick.path) {
        ui._previewMode = "server-path";
        ui._absolutePath = pick.path;
        ui.status.textContent = `Random: ${name}`;
        if (toGrid) setViewMode(node, "grid");
        await loadGridFromServerFrames(node, resolveCurrentVideoQuery(node));
        if (overrideIsFile(override)) ui.status.textContent = OVERRIDE_FILE_NOTE;
    } else {
        ui._previewMode = "server";
        ui._absolutePath = null;
        ui.status.textContent = `Random: ${name}`;
        if (toGrid) setViewMode(node, "grid");
        // Widget callback triggers refreshPreview (see setupNode)
        if (videoW?.callback) videoW.callback(name);
        else refreshPreview(node);
    }
}

function selectRandomCellVideo(node, pick) {
    return applyRandomVideo(node, pick, { toGrid: true });
}

function pct(x) {
    return `${Math.round((x || 0) * 100)}%`;
}

function setupCropHandles(node) {
    const ui = ensurePreviewUI(node);
    const DBL_MS = 350;
    const bind = (el, edge) => {
        const key = { left: "l", right: "r", top: "t", bottom: "b" }[edge];
        el.addEventListener("pointerdown", (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!ui.cropTarget) return;
            const { setIdx, cellIndex } = ui.cropTarget;
            const src = frameSourceImg(ui, cellIndex);
            if (!src) return;

            // Double-click on a GREEN (cropped) bar → reset just that side
            const now = performance.now();
            if (el._lastTap && now - el._lastTap < DBL_MS) {
                el._lastTap = 0;
                const cur = { ...getCrop(ui, setIdx, cellIndex) };
                if (cur[key] > 0.0005) {
                    cur[key] = 0;
                    setCrop(ui, setIdx, cellIndex, cur, edge);
                    syncCropsWidget(node);
                    refreshCropEditor(node);
                    renderSetsTray(node);
                }
                return;
            }

            el.setPointerCapture(e.pointerId);
            const mode = getCropMode(node);
            const rect = ui.cropStage.getBoundingClientRect();
            const startX = e.clientX;
            const startY = e.clientY;
            let lastX = startX;
            let lastY = startY;
            let moved = 0;
            // full mode: fixed mapping from pixels to fraction of the full frame
            const L = mode === "full" ? frameLayoutInStage(src) : null;
            const start = { ...getCrop(ui, setIdx, cellIndex) };

            const onMove = (ev) => {
                moved = Math.max(moved, Math.abs(ev.clientX - startX), Math.abs(ev.clientY - startY));
                let dx, dy;
                let base;
                if (mode === "full") {
                    dx = (ev.clientX - startX) / Math.max(1, rect.width) / L.iw;
                    dy = (ev.clientY - startY) / Math.max(1, rect.height) / L.ih;
                    base = start;
                } else {
                    // zoom: the view rescales as you crop, so apply each step at the
                    // CURRENT zoom — dragging a bar by N px crops what was N px wide.
                    base = { ...getCrop(ui, setIdx, cellIndex) };
                    const Z = zoomLayoutInStage(src, base);
                    if (!Z) return;
                    dx = (ev.clientX - lastX) / Math.max(1, rect.width) / (Z.iw / Z.vx);
                    dy = (ev.clientY - lastY) / Math.max(1, rect.height) / (Z.ih / Z.vy);
                    lastX = ev.clientX;
                    lastY = ev.clientY;
                }
                const next = { ...base };
                if (edge === "left") next.l = base.l + dx;
                if (edge === "right") next.r = base.r - dx;
                if (edge === "top") next.t = base.t + dy;
                if (edge === "bottom") next.b = base.b - dy;
                setCrop(ui, setIdx, cellIndex, next, edge);
                syncCropsWidget(node);
                refreshCropEditor(node);
                // Live update the cropped thumbs in the set trays
                renderSetsTray(node);
            };
            const onUp = (ev) => {
                try { el.releasePointerCapture(ev.pointerId); } catch (_) {}
                el.removeEventListener("pointermove", onMove);
                el.removeEventListener("pointerup", onUp);
                el.removeEventListener("pointercancel", onUp);
                // A still click arms the double-click window
                el._lastTap = moved < 4 ? performance.now() : 0;
            };
            el.addEventListener("pointermove", onMove);
            el.addEventListener("pointerup", onUp);
            el.addEventListener("pointercancel", onUp);
        });
    };
    bind(ui.cropHandles.left, "left");
    bind(ui.cropHandles.right, "right");
    bind(ui.cropHandles.top, "top");
    bind(ui.cropHandles.bottom, "bottom");
}

// --- Path / upload / random (unchanged behavior) ---

async function applySetPathBrowserFallback(node, file) {
    const ui = ensurePreviewUI(node);
    const videoW = getWidget(node, "video");
    const hasPath =
        file.path && typeof file.path === "string" && file.path.length > 1;
    // video_path_override is never written here — the person types it.

    if (hasPath) {
        const fullPath = file.path;
        const dir = dirnameFromPath(fullPath);
        const name = basenameFromPath(fullPath);
        if (videoW) {
            videoW.value = name;
            if (videoW.inputEl) videoW.inputEl.value = name;
        }
        const blobUrl = URL.createObjectURL(file);
        ui._blobUrl = blobUrl;
        ui._previewMode = "blob";
        ui._absolutePath = fullPath;
        ui.videoEl.src = blobUrl;
        await loadGridFromCurrentVideo(node);
        ui.status.textContent =
            `Preview only — type this into video_path_override for Run: ${dir}`;
        return;
    }

    if (videoW) {
        videoW.value = file.name;
        if (videoW.inputEl) videoW.inputEl.value = file.name;
    }
    const blobUrl = URL.createObjectURL(file);
    ui._blobUrl = blobUrl;
    ui._previewMode = "blob";
    ui._absolutePath = null;
    ui.videoEl.src = blobUrl;
    await loadGridFromCurrentVideo(node);
    ui.status.textContent =
        "Preview only — type a directory into video_path_override for Run.";
}

async function pickRandomVideo(node) {
    const ui = ensurePreviewUI(node);
    // In Random Mode the button re-rolls the displayed list (next one is already queued)
    if (ui.viewMode === "random") {
        rerollRandom(node);
        return;
    }
    const videoW = getWidget(node, "video");
    if (!videoW) {
        ui.status.textContent = "No video widget found";
        return;
    }
    const pool = ensurePool(node);
    kickPump(node);
    if (pool.files === null) ui.status.textContent = "Listing videos…";
    await pool.filesPromise;
    if (pool.dead) return pickRandomVideo(node); // context changed while listing
    if (pool.filesError || !pool.files.length) {
        const q = pool.ctx.query;
        ui.status.textContent = pool.filesError
            ? `Random failed: ${pool.filesError}`
            : q
              ? `No videos match "${q}" in ${pool.listDir}`
              : `No videos found in ${pool.listDir}`;
        return;
    }

    const current = String(videoW.value || "");
    let pick = null;
    const at = pool.ready.findIndex((p) => p.label !== current);
    if (at >= 0) pick = pool.ready.splice(at, 1)[0];
    if (!pick) {
        // Nothing ready yet: fetch one directly rather than waiting on the queue
        ui.status.textContent = "Picking a random video…";
        for (let tries = 0; tries < 6 && !pick; tries++) {
            let cand = null;
            try {
                cand = await makeRandomPick(node, pool);
            } catch (_) {}
            if (pool.dead) return pickRandomVideo(node);
            if (cand && (cand.label !== current || pool.files.length === 1)) pick = cand;
        }
    }
    if (!pick) {
        ui.status.textContent = "Could not read a random video";
        return;
    }
    kickPump(node); // refill the queue in the background
    await applyRandomVideo(node, pick, { toGrid: false });
}

async function handleUploadedFile(node, file) {
    const ui = ensurePreviewUI(node);
    try {
        ui.status.textContent = "Uploading…";
        const name = await uploadVideoFile(file);
        revokeBlobUrl(node);
        ui._previewMode = "server";
        const videoW = getWidget(node, "video");
        if (videoW) {
            videoW.value = name;
            if (videoW.inputEl) videoW.inputEl.value = name;
            videoW.callback?.(name);
        }
        // video_path_override is left untouched (typing only). The preview and Run
        // fall back to ComfyUI/input when the name is not under the override.
        ui.status.textContent = `Loaded: ${name}`;
        refreshPreview(node);
    } catch (err) {
        console.error("[VideoGridSampler] upload failed", err);
        ui.status.textContent = "Upload failed — see console";
    }
}

// --- Grid / selection / trays ---

function rebuildGrid(node, gridSize, totalCells, { keepSelection = false } = {}) {
    const ui = ensurePreviewUI(node);
    const { gridWrap } = ui;
    gridWrap.innerHTML = "";
    gridWrap.style.gridTemplateColumns = `repeat(${gridSize}, 1fr)`;
    ui.cells = [];
    ui.frameIndices = [];
    if (!keepSelection) {
        // New video: frame numbers from the old video are meaningless
        ui.pool = new Set();
        ui.sets = [[], [], []];
        ui.crops = {};
        ui.frameStore = {};
        ui.cropTarget = null;
        syncCropsWidget(node);
    }
    // keepSelection (same video, new grid_size / grid_threshold): pool, sets,
    // crops and cached frame images all survive, even for frames that are no
    // longer cells of the new grid.

    const total = Math.max(gridSize * gridSize, totalCells || gridSize * gridSize);
    const baseRows = gridSize;
    const totalRows = Math.ceil(total / gridSize);
    if (totalRows > baseRows) {
        gridWrap.style.maxHeight = `${baseRows * 90}px`;
        gridWrap.style.overflowY = "auto";
    } else {
        gridWrap.style.maxHeight = "";
        gridWrap.style.overflowY = "";
    }
    for (let i = 0; i < total; i++) {
        const cell = document.createElement("div");
        cell.dataset.index = String(i);
        Object.assign(cell.style, {
            position: "relative",
            aspectRatio: "1",
            background: "#111",
            borderRadius: "3px",
            overflow: "hidden",
            cursor: "pointer",
            border: "2px solid transparent",
            boxSizing: "border-box",
            opacity: "0.45",
        });
        const canvas = document.createElement("canvas");
        Object.assign(canvas.style, {
            width: "100%",
            height: "100%",
            display: "block",
            objectFit: "cover",
        });
        cell.appendChild(canvas);
        const label = document.createElement("span");
        Object.assign(label.style, {
            position: "absolute",
            bottom: "2px",
            left: "3px",
            fontSize: "10px",
            color: "#fff",
            textShadow: "0 0 3px #000",
            pointerEvents: "none",
        });
        label.textContent = String(i);
        cell.appendChild(label);
        cell.addEventListener("click", (e) => {
            e.stopPropagation();
            if (ui.viewMode !== "grid") setViewMode(node, "grid");
            toggleCell(node, i);
        });
        gridWrap.appendChild(cell);
        ui.cells.push({ el: cell, canvas, label });
    }
    syncSelectedWidget(node);
    renderSetsTray(node);
}

function updateAllCellStyles(node) {
    const ui = node._vgsPreview;
    if (!ui) return;
    for (let i = 0; i < ui.cells.length; i++) {
        const f = ui.frameIndices[i];
        const on = f != null && ui.pool.has(f);
        ui.cells[i].el.style.borderColor = on ? "#4af" : "transparent";
        ui.cells[i].el.style.opacity = on ? "1" : "0.45";
    }
}

/**
 * Selection model: a frame (by video frame number) is either in the pool or
 * not. Every pooled frame is present in EVERY active set; per set it is either
 * "used" (included in the output) or excluded, and may carry its own crop.
 */
function addFrameToAll(node, frame) {
    const ui = node._vgsPreview;
    if (!ui || ui.pool.has(frame)) return;
    const n = getNumSets(node);
    ui.pool.add(frame);
    for (let s = 0; s < n; s++) {
        if (!ui.sets[s].includes(frame)) ui.sets[s].push(frame);
    }
}

function removeFrameFromAll(node, frame) {
    const ui = node._vgsPreview;
    if (!ui) return;
    ui.pool.delete(frame);
    for (let s = 0; s < 3; s++) {
        ui.sets[s] = ui.sets[s].filter((x) => x !== frame);
        delete ui.crops[cropKey(s, frame)];
    }
    if (ui.cropTarget && ui.cropTarget.cellIndex === frame) {
        ui.cropTarget = null;
        if (ui.viewMode === "crop") refreshCropEditor(node);
    }
    syncCropsWidget(node);
}

function onSelectionChanged(node) {
    updateAllCellStyles(node);
    syncSelectedWidget(node);
    renderSetsTray(node);
    updatePlayAddBtn(node);
}

function toggleFrame(node, frame) {
    const ui = node._vgsPreview;
    if (!ui || frame == null) return;
    if (ui.pool.has(frame)) removeFrameFromAll(node, frame);
    else addFrameToAll(node, frame);
    onSelectionChanged(node);
}

function toggleCell(node, index) {
    const ui = node._vgsPreview;
    if (!ui) return;
    toggleFrame(node, ui.frameIndices[index]);
}

function syncSelectedWidget(node) {
    const ui = node._vgsPreview;
    const w = getWidget(node, "selected_indices");
    if (!w || !ui) return;
    const n = getNumSets(node);
    const any = ui.sets.slice(0, n).some((s) => s.length);
    if (!any) w.value = "none";
    else {
        // "frames:" prefix → values are VIDEO FRAME NUMBERS (not grid cells)
        const parts = [];
        for (let i = 0; i < n; i++) parts.push(ui.sets[i].join(","));
        w.value = "frames:" + parts.join("|");
    }
    if (w.inputEl) w.inputEl.value = w.value;
    node.setDirtyCanvas(true, true);
}

function makeThumbEl(ui, node, cellIndex, setIdx, zone) {
    // Thumb box follows the aspect of the CROPPED output (per set), so the
    // cropped version — not the full frame — is what you see in the set.
    const cropNow = getCrop(ui, setIdx, cellIndex);
    const srcNow = frameSourceImg(ui, cellIndex);
    let aspect = 1;
    if (srcNow) {
        const [sw, sh] = elDims(srcNow);
        aspect =
            (sw * (1 - cropNow.l - cropNow.r)) /
            Math.max(1e-6, sh * (1 - cropNow.t - cropNow.b));
    }
    const thumbW = Math.round(
        Math.max(THUMB_SIZE * 0.5, Math.min(THUMB_SIZE * 2, THUMB_SIZE * aspect))
    );
    const thumb = document.createElement("div");
    thumb.draggable = true;
    thumb.dataset.cellIndex = String(cellIndex);
    thumb.dataset.setIndex = String(setIdx);
    thumb.dataset.zone = zone;
    Object.assign(thumb.style, {
        width: `${thumbW}px`,
        height: `${THUMB_SIZE}px`,
        borderRadius: "3px",
        overflow: "hidden",
        cursor: "grab",
        border: isCropped(ui, setIdx, cellIndex)
            ? `2px solid ${SET_COLORS[setIdx]}`
            : `1px solid ${zone === "used" ? SET_COLORS[setIdx] : "#555"}`,
        position: "relative",
        flexShrink: "0",
        background: "#000",
        opacity: zone === "used" ? "1" : "0.5",
    });

    const canvas = document.createElement("canvas");
    Object.assign(canvas.style, {
        width: "100%",
        height: "100%",
        display: "block",
        pointerEvents: "none",
    });
    thumb.appendChild(canvas);
    drawCroppedToCanvas(ui, setIdx, cellIndex, canvas, thumbW * 2, THUMB_SIZE * 2);

    const tag = document.createElement("span");
    tag.textContent = String(cellIndex);
    Object.assign(tag.style, {
        position: "absolute",
        bottom: "1px",
        left: "2px",
        fontSize: "9px",
        color: "#fff",
        textShadow: "0 0 2px #000",
        pointerEvents: "none",
    });
    thumb.appendChild(tag);

    if (isCropped(ui, setIdx, cellIndex)) {
        const badge = document.createElement("span");
        badge.textContent = "✂";
        Object.assign(badge.style, {
            position: "absolute",
            top: "1px",
            left: "2px",
            fontSize: "10px",
            pointerEvents: "none",
        });
        thumb.appendChild(badge);
    }

    // Small × (top-right): remove this frame from ALL sets
    const del = document.createElement("span");
    del.textContent = "×";
    del.title = `Remove frame ${cellIndex} from all sets`;
    Object.assign(del.style, {
        position: "absolute",
        top: "0",
        right: "0",
        width: "14px",
        height: "14px",
        lineHeight: "13px",
        textAlign: "center",
        fontSize: "12px",
        color: "#fff",
        background: "rgba(0,0,0,0.6)",
        borderRadius: "0 3px 0 3px",
        cursor: "pointer",
    });
    del.addEventListener("mousedown", (e) => e.stopPropagation());
    del.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        removeFrameFromAll(node, cellIndex);
        onSelectionChanged(node);
    });
    thumb.appendChild(del);

    thumb.addEventListener("dragstart", (e) => {
        e.dataTransfer.setData(
            "application/x-vgs-frame",
            JSON.stringify({ setIndex: setIdx, cellIndex, fromZone: zone })
        );
        e.dataTransfer.effectAllowed = "move";
        thumb.style.opacity = "0.4";
    });
    thumb.addEventListener("dragend", () => {
        thumb.style.opacity = zone === "used" ? "1" : "0.5";
    });

    // Single click on used thumb → crop mode for this set+cell
    thumb.addEventListener("click", (e) => {
        e.stopPropagation();
        if (zone === "used") openCropFor(node, setIdx, cellIndex);
    });

    return thumb;
}

function applyDropToSet(ui, setIdx, cellIndex, toZone, beforeCellIndex) {
    if (!ui.pool.has(cellIndex)) return;
    if (toZone === "unused") {
        ui.sets[setIdx] = ui.sets[setIdx].filter((x) => x !== cellIndex);
        return;
    }
    let arr = ui.sets[setIdx].filter((x) => x !== cellIndex);
    if (beforeCellIndex != null && arr.includes(beforeCellIndex)) {
        const at = arr.indexOf(beforeCellIndex);
        arr.splice(at, 0, cellIndex);
    } else {
        arr.push(cellIndex);
    }
    ui.sets[setIdx] = arr;
}

function renderSetsTray(node) {
    const ui = ensurePreviewUI(node);
    if (!ui?.setsTray) return;
    const n = getNumSets(node);
    ui.setsTray.innerHTML = "";
    const poolList = Array.from(ui.pool).sort((a, b) => a - b);

    if (!poolList.length) {
        const hint = document.createElement("div");
        Object.assign(hint.style, {
            fontSize: "10px",
            color: "#666",
            textAlign: "center",
            padding: "4px",
        });
        hint.textContent =
            "Select frames in Grid or Playback Mode — they fill every set; drag right to exclude";
        ui.setsTray.appendChild(hint);
        return;
    }

    for (let s = 0; s < n; s++) {
        ui.sets[s] = ui.sets[s].filter((x) => ui.pool.has(x));
        const used = ui.sets[s];
        const unused = poolList.filter((x) => !used.includes(x));
        // Fluid flex: used grows; unused stays ~10% when empty, shares when filled
        const unusedFlex = unused.length === 0 ? "0 0 10%" : "0 1 28%";
        const usedFlex = "1 1 auto";

        const row = document.createElement("div");
        Object.assign(row.style, {
            display: "flex",
            alignItems: "center",
            gap: "4px",
            minHeight: `${THUMB_SIZE + 8}px`,
            padding: "3px 4px",
            borderRadius: "4px",
            border: `1px solid ${SET_COLORS[s]}33`,
            background: "#151515",
            boxSizing: "border-box",
        });

        const label = document.createElement("span");
        label.textContent = `Set ${s + 1}`;
        Object.assign(label.style, {
            fontSize: "10px",
            fontWeight: "bold",
            color: SET_COLORS[s],
            flexShrink: "0",
            width: "36px",
        });
        row.appendChild(label);

        const usedStrip = document.createElement("div");
        Object.assign(usedStrip.style, {
            display: "flex",
            gap: "4px",
            flexWrap: "wrap",
            alignItems: "center",
            minHeight: `${THUMB_SIZE}px`,
            minWidth: "48px",
            flex: usedFlex,
            padding: "2px",
            borderRadius: "3px",
        });
        usedStrip.dataset.zone = "used";

        const unusedStrip = document.createElement("div");
        Object.assign(unusedStrip.style, {
            display: "flex",
            gap: "4px",
            flexWrap: "wrap",
            alignItems: "center",
            minHeight: `${THUMB_SIZE}px`,
            minWidth: "24px",
            flex: unusedFlex,
            padding: "2px",
            borderRadius: "3px",
            background: "#0e0e0e",
        });
        unusedStrip.dataset.zone = "unused";

        const bindZone = (strip, zone) => {
            strip.addEventListener("dragover", (e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                strip.style.outline = `1px dashed ${SET_COLORS[s]}`;
            });
            strip.addEventListener("dragleave", () => {
                strip.style.outline = "none";
            });
            strip.addEventListener("drop", (e) => {
                e.preventDefault();
                strip.style.outline = "none";
                const raw = e.dataTransfer.getData("application/x-vgs-frame");
                if (!raw) return;
                let payload;
                try {
                    payload = JSON.parse(raw);
                } catch (_) {
                    return;
                }
                // Only accept drops for this set (or allow cross-set move of membership)
                const cellIndex = payload.cellIndex;
                if (cellIndex == null) return;
                const targetThumb = e.target.closest?.("[data-cell-index]");
                const before =
                    targetThumb && targetThumb.dataset.zone === zone
                        ? parseInt(targetThumb.dataset.cellIndex, 10)
                        : null;
                applyDropToSet(ui, s, cellIndex, zone, before);
                syncSelectedWidget(node);
                renderSetsTray(node);
            });
        };
        bindZone(usedStrip, "used");
        bindZone(unusedStrip, "unused");

        if (!used.length) {
            const empty = document.createElement("span");
            empty.textContent = "include";
            Object.assign(empty.style, { fontSize: "9px", color: "#444" });
            usedStrip.appendChild(empty);
        } else {
            for (const cellIndex of used) {
                usedStrip.appendChild(makeThumbEl(ui, node, cellIndex, s, "used"));
            }
        }

        if (!unused.length) {
            const empty = document.createElement("span");
            empty.textContent = "→";
            Object.assign(empty.style, {
                fontSize: "9px",
                color: "#333",
                padding: "0 4px",
            });
            unusedStrip.appendChild(empty);
        } else {
            for (const cellIndex of unused) {
                unusedStrip.appendChild(
                    makeThumbEl(ui, node, cellIndex, s, "unused")
                );
            }
        }

        const sep = document.createElement("div");
        Object.assign(sep.style, {
            width: "2px",
            alignSelf: "stretch",
            background: "#555",
            margin: "2px 2px",
            flexShrink: "0",
            borderRadius: "1px",
        });
        sep.title = "← used (output)  |  excluded →";

        row.appendChild(usedStrip);
        row.appendChild(sep);
        row.appendChild(unusedStrip);
        ui.setsTray.appendChild(row);
    }
    if (ui.viewMode === "playback") highlightTrayFrame(ui, currentPlaybackFrame(ui));
}

// --- Preview loading ---

function seekVideo(video, time) {
    return new Promise((resolve, reject) => {
        if (Math.abs(video.currentTime - time) < 0.04) {
            resolve();
            return;
        }
        const onSeeked = () => {
            video.removeEventListener("seeked", onSeeked);
            video.removeEventListener("error", onErr);
            setTimeout(resolve, 25);
        };
        const onErr = () => {
            video.removeEventListener("seeked", onSeeked);
            video.removeEventListener("error", onErr);
            reject(new Error("seek error"));
        };
        video.addEventListener("seeked", onSeeked);
        video.addEventListener("error", onErr);
        try {
            video.currentTime = time;
        } catch (e) {
            reject(e);
        }
    });
}

async function loadGridFromServerFrames(node, query) {
    const ui = ensurePreviewUI(node);
    const myGen = ++ui.loadGen;
    onVideoChanged(node);
    const gridSize = getWidget(node, "grid_size")?.value || 2;
    const threshold = getWidget(node, "grid_threshold")?.value ?? 5.0;

    ui.status.textContent = "Reading video info…";
    const qs = new URLSearchParams(query).toString();
    let info;
    try {
        const resp = await api.fetchApi(`/videogridsampler/info?${qs}`);
        info = await resp.json();
        if (!info.ok) {
            ui.status.textContent =
                `Preview failed: ${info.error || "info error"}` +
                (getOverride(node)
                    ? "  (looked in video_path_override, then ComfyUI/input)"
                    : "");
            return;
        }
    } catch (err) {
        console.error("[VideoGridSampler] info failed", err);
        ui.status.textContent = "Could not read video info";
        return;
    }
    if (myGen !== ui.loadGen) return;

    const totalFrames = Math.max(1, info.total_frames || 1);
    const fps = info.fps || 24;
    const durationSec = totalFrames / fps;
    const sampleCount = computeSampleCount(gridSize, durationSec, threshold);
    ui._fallbackNote = info.fallback
        ? "  ·  from ComfyUI/input (not under video_path_override)"
        : "";
    const videoKey = "q:" + (query.path || query.filename || "");
    rebuildGrid(node, gridSize, sampleCount, {
        keepSelection: ui._loadedVideoKey === videoKey,
    });
    ui._loadedVideoKey = videoKey;
    ui.fps = fps;
    ui.totalFrames = totalFrames;
    if (myGen !== ui.loadGen) return;

    setVideoStats(node, {
        width: info.width,
        height: info.height,
        fps: info.fps,
        totalFrames,
    });
    const indices = computeEvenIndices(totalFrames, sampleCount);
    ui.frameIndices = indices;
    updateAllCellStyles(node);
    ui.status.textContent = `Drawing ${indices.length} frames…`;

    for (let i = 0; i < indices.length; i++) {
        if (myGen !== ui.loadGen) return;
        const frameIdx = indices[i];
        const cell = ui.cells[i];
        if (!cell) continue;
        try {
            const frameQs = new URLSearchParams({
                ...query,
                index: String(frameIdx),
            }).toString();
            const url = api.apiURL(`/videogridsampler/frame?${frameQs}`);
            const img = await new Promise((resolve, reject) => {
                const im = new Image();
                im.onload = () => resolve(im);
                im.onerror = () => reject(new Error("frame load failed"));
                im.src = url;
            });
            if (myGen !== ui.loadGen) return;
            const size = 128;
            const canvas = cell.canvas;
            canvas.width = size;
            canvas.height = size;
            const ctx = canvas.getContext("2d");
            const scale = Math.min(size / img.width, size / img.height);
            const dw = img.width * scale;
            const dh = img.height * scale;
            ctx.fillStyle = "#000";
            ctx.fillRect(0, 0, size, size);
            ctx.drawImage(img, (size - dw) / 2, (size - dh) / 2, dw, dh);
            cell.label.textContent = String(frameIdx);
            if (!ui.frameStore[frameIdx]?.src) storeFrameImage(ui, frameIdx, { src: img });
        } catch (err) {
            console.warn("[VideoGridSampler] frame fetch failed", frameIdx, err);
        }
    }
    if (myGen !== ui.loadGen) return;
    renderSetsTray(node);
    recordCurrentVideo(node);
    ui.status.textContent =
        `${indices.length} frames  •  click to select` + (ui._fallbackNote || "");
    node.setDirtyCanvas(true, true);
}

async function loadGridFromCurrentVideo(node) {
    const ui = ensurePreviewUI(node);
    const myGen = ++ui.loadGen;
    onVideoChanged(node);
    const gridSize = getWidget(node, "grid_size")?.value || 2;
    const threshold = getWidget(node, "grid_threshold")?.value ?? 5.0;

    const video = ui.videoEl;
    if (!video.src) {
        clearVideoStats(node);
        ui.status.textContent = "Select or drop a video…";
        return;
    }
    ui.status.textContent = "Loading video…";
    try {
        await new Promise((resolve, reject) => {
            const onMeta = () => {
                cleanup();
                resolve();
            };
            const onErr = () => {
                cleanup();
                reject(new Error("load failed"));
            };
            const cleanup = () => {
                video.removeEventListener("loadedmetadata", onMeta);
                video.removeEventListener("error", onErr);
            };
            if (video.readyState >= 1) {
                cleanup();
                resolve();
                return;
            }
            video.addEventListener("loadedmetadata", onMeta);
            video.addEventListener("error", onErr);
            video.load();
        });
    } catch (e) {
        if (myGen !== ui.loadGen) return;
        ui.status.textContent = "Could not load video preview";
        return;
    }
    if (myGen !== ui.loadGen) return;

    const duration = video.duration || 1;
    const fps = 24;
    const totalFrames = Math.max(1, Math.round(duration * fps));
    const sampleCount = computeSampleCount(gridSize, duration, threshold);
    const videoKey = "b:" + (ui._blobUrl || video.src);
    rebuildGrid(node, gridSize, sampleCount, {
        keepSelection: ui._loadedVideoKey === videoKey,
    });
    ui._loadedVideoKey = videoKey;
    ui.fps = fps;
    ui.totalFrames = totalFrames;
    if (myGen !== ui.loadGen) return;

    setVideoStats(node, {
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
        fps,
        totalFrames,
    });
    const indices = computeEvenIndices(totalFrames, sampleCount);
    ui.frameIndices = indices;
    updateAllCellStyles(node);
    ui.status.textContent = `Drawing ${indices.length} frames…`;

    for (let i = 0; i < indices.length; i++) {
        if (myGen !== ui.loadGen) return;
        const frameIdx = indices[i];
        const t = Math.min(
            duration - 0.05,
            Math.max(0.05, (frameIdx / Math.max(1, totalFrames - 1)) * duration)
        );
        try {
            await seekVideo(video, t);
            if (myGen !== ui.loadGen) return;
            const cell = ui.cells[i];
            if (!cell) continue;
            const size = 128;
            const canvas = cell.canvas;
            canvas.width = size;
            canvas.height = size;
            const ctx = canvas.getContext("2d");
            const vw = video.videoWidth || size;
            const vh = video.videoHeight || size;
            const scale = Math.min(size / vw, size / vh);
            const dw = vw * scale;
            const dh = vh * scale;
            ctx.fillStyle = "#000";
            ctx.fillRect(0, 0, size, size);
            ctx.drawImage(video, (size - dw) / 2, (size - dh) / 2, dw, dh);
            cell.label.textContent = String(frameIdx);
            if (!ui.frameStore[frameIdx]?.src) {
                try {
                    storeFrameImage(ui, frameIdx, {
                        src: snapshotToCanvas(video, vw, vh),
                    });
                } catch (_) {}
            }
        } catch (err) {
            console.warn("[VideoGridSampler] seek failed", frameIdx, err);
        }
    }
    if (myGen !== ui.loadGen) return;
    renderSetsTray(node);
    recordCurrentVideo(node);
    ui.status.textContent = `${indices.length} frames  •  click to select`;
    node.setDirtyCanvas(true, true);
}

async function refreshPreview(node) {
    const ui = ensurePreviewUI(node);
    const myGen = ++ui.loadGen;
    const videoName = getWidget(node, "video")?.value;
    const override = (getWidget(node, "video_path_override")?.value || "").trim();

    if (ui._previewMode === "blob" && ui._blobUrl && ui.videoEl.src === ui._blobUrl) {
        ui.loadGen = myGen;
        await loadGridFromCurrentVideo(node);
        return;
    }

    if ((!videoName || String(videoName).startsWith("(no videos")) && !override) {
        clearVideoStats(node);
        ui.status.textContent = "Select or drop a video…";
        return;
    }

    revokeBlobUrl(node);
    let query = null;
    if (override) {
        const norm = override.replace(/\\/g, "/");
        const base = norm.split("/").pop();
        const looksLikeFile = /\.(mp4|webm|mov|mkv|avi|m4v|gif)$/i.test(base || "");
        if (looksLikeFile) {
            query = { path: override };
            ui._previewMode = "server-path";
            ui._absolutePath = override;
        } else if (videoName && !String(videoName).startsWith("(no videos")) {
            const joined = norm.replace(/\/+$/, "") + "/" + String(videoName).replace(/^\/+/, "");
            query = { path: joined, alt_filename: String(videoName) };
            ui._previewMode = "server-path";
            ui._absolutePath = joined;
        } else {
            ui.status.textContent = "Directory set — set a video name or press Random";
            return;
        }
    } else if (videoName && !String(videoName).startsWith("(no videos")) {
        query = { filename: videoName };
        ui._previewMode = "server";
        ui._absolutePath = null;
    }
    if (!query) {
        ui.status.textContent = "Select or drop a video…";
        return;
    }
    ui.loadGen = myGen - 1;
    await loadGridFromServerFrames(node, query);
}

/**
 * Widgets were added over time (crop_mode above crops, minimum_megapixels below
 * crops), which shifts the positions of later saved values in older workflows.
 * Detect the older layouts by how many values were saved and put each saved value
 * back on its own widget. This only restores saved data once, at load time; it is
 * never triggered by UI actions (video_path_override stays typing-only).
 */
const WIDGET_LAYOUT_CURRENT = [
    "video", "num_sets", "recursive_search", "grid_size", "grid_threshold",
    "selected_indices", "crop_mode", "crops", "minimum_megapixels", "video_path_override",
];
const WIDGET_DEFAULTS = { crop_mode: "zoom", minimum_megapixels: 0.0 };

function migrateSavedWidgets(node, info) {
    let vals = info?.widgets_values;
    if (!Array.isArray(vals)) return;
    vals = vals.slice();
    while (vals.length && (vals[vals.length - 1] === null || vals[vals.length - 1] === undefined)) vals.pop();
    let layout = null;
    if (vals.length === WIDGET_LAYOUT_CURRENT.length - 1) {
        // had crop_mode, predates minimum_megapixels
        layout = WIDGET_LAYOUT_CURRENT.filter((n) => n !== "minimum_megapixels");
    } else if (vals.length === WIDGET_LAYOUT_CURRENT.length - 2) {
        // predates crop_mode and minimum_megapixels
        layout = WIDGET_LAYOUT_CURRENT.filter((n) => n !== "crop_mode" && n !== "minimum_megapixels");
    }
    if (!layout) return;
    for (const name of WIDGET_LAYOUT_CURRENT) {
        const w = getWidget(node, name);
        if (!w) continue;
        const at = layout.indexOf(name);
        w.value = at >= 0 ? vals[at] : WIDGET_DEFAULTS[name];
    }
}

function setupNode(node) {
    if (node._vgsSetup) return;
    node._vgsSetup = true;
    ensurePreviewUI(node);

    const wrapCb = (widget, extra) => {
        if (!widget) return;
        const original = widget.callback;
        widget.callback = function (...args) {
            original?.apply(this, args);
            extra();
        };
    };

    wrapCb(getWidget(node, "video"), () => {
        const ui = node._vgsPreview;
        if (ui) {
            revokeBlobUrl(node);
            ui._previewMode = "server";
        }
        refreshPreview(node);
    });
    wrapCb(getWidget(node, "num_sets"), () => {
        const ui = node._vgsPreview;
        if (!ui) return;
        const n = getNumSets(node);
        const prev = ui._prevNumSets ?? n;
        for (let s = n; s < 3; s++) ui.sets[s] = [];
        // Every pooled frame must exist in every set: newly activated sets get
        // all of them (included). Existing sets are left alone so frames you
        // excluded stay excluded.
        for (let s = prev; s < n; s++) {
            ui.sets[s] = Array.from(ui.pool).sort((a, b) => a - b);
        }
        ui._prevNumSets = n;
        onSelectionChanged(node);
        node.setDirtyCanvas(true, true);
    });
    const reloadGrid = () => {
        const ui = node._vgsPreview;
        const mode = ui?._previewMode;
        if (mode === "blob") loadGridFromCurrentVideo(node);
        else if (mode === "server-path" && ui?._absolutePath) {
            loadGridFromServerFrames(node, resolveCurrentVideoQuery(node));
        } else refreshPreview(node);
    };
    wrapCb(getWidget(node, "crop_mode"), () => {
        const ui = node._vgsPreview;
        if (!ui) return;
        if (ui.viewMode === "crop") {
            ui.help.textContent = cropHelpText(node);
            refreshCropEditor(node);
        }
    });
    wrapCb(getWidget(node, "minimum_megapixels"), () => {
        const ui = node._vgsPreview;
        if (ui?.viewMode === "crop") refreshCropEditor(node);
    });
    wrapCb(getWidget(node, "grid_size"), () => {
        // Random Mode: the list is kept; only the number of cells shown changes
        const ui = node._vgsPreview;
        if (ui?.rnd.shown) fillShown(node);
        kickPump(node);
        if (ui?.viewMode === "random") renderRandomMode(node);
    });
    wrapCb(getWidget(node, "recursive_search"), () => syncRandomContext(node));
    wrapCb(getWidget(node, "grid_size"), reloadGrid);
    wrapCb(getWidget(node, "grid_threshold"), reloadGrid);
    wrapCb(getWidget(node, "video_path_override"), () => {
        const ui = node._vgsPreview;
        if (ui) {
            revokeBlobUrl(node);
            ui._previewMode = "server";
        }
        refreshPreview(node);
        syncRandomContext(node);
    });

    const prevDragOver = node.onDragOver;
    node.onDragOver = function (e) {
        if (e?.dataTransfer?.types?.includes?.("Files")) return true;
        return prevDragOver?.apply(this, arguments) ?? false;
    };
    const prevDrop = node.onDragDrop;
    node.onDragDrop = async function (e) {
        const files = e?.dataTransfer?.files;
        if (!files?.length) return prevDrop?.apply(this, arguments) ?? false;
        const file = files[0];
        const okType =
            file.type.startsWith("video/") ||
            /\.(mp4|webm|mov|mkv|avi|m4v|gif)$/i.test(file.name);
        if (!okType) return prevDrop?.apply(this, arguments) ?? false;
        await handleUploadedFile(this, file);
        return true;
    };

    restoreSearchText(node);
    setTimeout(() => refreshPreview(node), 120);
    // Start filling the random queue shortly after load, whatever view is open
    setTimeout(() => kickPump(node), 1500);
}

function restoreSearchText(node) {
    const ui = node._vgsPreview;
    if (!ui) return;
    const saved = node.properties?.vgs_search;
    const savedDirs = !!node.properties?.vgs_search_dirs;
    let changed = false;
    if (typeof saved === "string" && ui.searchInput.value !== saved) {
        ui.searchInput.value = saved;
        changed = true;
    }
    if (ui.searchDirsCb.checked !== savedDirs) {
        ui.searchDirsCb.checked = savedDirs;
        changed = true;
    }
    if (changed) syncRandomContext(node);
}

/**
 * Mouse wheel over the grid_threshold widget adjusts it (instead of zooming the
 * canvas). 0.5 per notch, Shift = 5, Alt = 0.1. Canvas (LiteGraph) widgets only;
 * the value applies immediately and the grid reload is debounced.
 */
function installThresholdWheel() {
    if (window.__vgsWheelInstalled) return;
    window.__vgsWheelInstalled = true;
    const timers = new WeakMap();
    window.addEventListener(
        "wheel",
        (e) => {
            try {
                const c = app.canvas;
                const el = c?.canvas;
                if (!el || e.target !== el) return;
                const pos = c.convertEventToCanvasOffset(e);
                const graph = c.graph || app.graph;
                const node = graph?.getNodeOnPos?.(pos[0], pos[1]);
                if (!node || (node.comfyClass !== NODE_CLASS && node.type !== NODE_CLASS)) return;
                const w = getWidget(node, "grid_threshold");
                if (!w) return;
                const top = node.pos[1] + (w.last_y ?? w.y ?? -1e9);
                const hgt = w.computedHeight ?? (window.LiteGraph?.NODE_WIDGET_HEIGHT || 20);
                if (pos[1] < top || pos[1] > top + hgt) return;
                if (pos[0] < node.pos[0] || pos[0] > node.pos[0] + node.size[0]) return;

                e.preventDefault();
                e.stopImmediatePropagation();
                const min = w.options?.min ?? 0;
                const max = w.options?.max ?? 60;
                const step = e.shiftKey ? 5 : e.altKey ? 0.1 : 0.5;
                let v = (Number(w.value) || 0) + (e.deltaY < 0 ? step : -step);
                v = Math.max(min, Math.min(max, Math.round(v * 10) / 10));
                if (v === w.value) return;
                w.value = v;
                c.setDirty(true, true);
                clearTimeout(timers.get(node));
                timers.set(
                    node,
                    setTimeout(() => w.callback?.(v, c, node, pos, e), 300)
                );
            } catch (err) {
                /* best effort */
            }
        },
        { capture: true, passive: false }
    );
}

app.registerExtension({
    name: "ComfyUI.VideoGridSampler",
    setup() {
        installThresholdWheel();
    },
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_CLASS) return;
        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = onNodeCreated?.apply(this, arguments);
            setupNode(this);
            return r;
        };
        const onConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function (info) {
            const r = onConfigure?.apply(this, arguments);
            migrateSavedWidgets(this, info);
            restoreSearchText(this);
            setTimeout(() => {
                if (!this._vgsSetup) setupNode(this);
                else refreshPreview(this);
            }, 150);
            return r;
        };
    },
});
