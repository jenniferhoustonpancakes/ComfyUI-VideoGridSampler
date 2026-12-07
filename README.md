# ComfyUI-VideoGridSampler

Interactive video frame grid for ComfyUI.

Pick or drop a video → a square grid of evenly-spaced frames appears **inside the node** (before you press Run) → click the frames you want → only those frames are output when the workflow executes.

Built for finding multi-angle references for reference-to-video models.

## Features

- **Live grid preview** inside the node (no Queue Prompt needed first)
- **Click to select / deselect** frames — **defaults to none selected**
- Toolbar: **📂 Set path…** · **🎲 Random video** · **📁 Choose video…**
- **Playback Mode** – plays the current video **with audio** (volume slider + mute, lower right). A transparent **＋ / －** button in the top-right corner adds or removes the frame currently shown (its frame number is on the button). The set trays stay visible underneath, and the tray item matching the shown frame is outlined. Playback follows the current video when you pick a new one.
- **Random Mode** – a list of random frames from random videos in the path (or `video_path_override`). **Single-click** a cell to open that video in Grid Mode. See *Random Mode & the queue* below.

## Frame sets

Sets are built from **video frame numbers**, not grid positions.

- Frames can come from the current Grid Mode, an **earlier** Grid Mode, and Playback Mode, in any combination.
- **Changing `grid_size` or `grid_threshold` rebuilds the grid but keeps your sets**, even for frames that aren't cells of the new grid. Loading a *different video* clears them (frame numbers wouldn't mean anything).
- Every frame is present in **every** set. The only per-set differences are **included vs. excluded** (drag across the divider) and the **crop**.
- Each set item shows its **frame number** (bottom-left). Crop icon ✂ is top-left; the small **×** (top-right) removes the frame from all sets.
- `selected_indices` is written as `frames:12,40|12,40` (frame numbers per set) and `crops` as `set:frame:L,T,R,B`. Old workflows without the `frames:` prefix still load with the legacy grid-cell meaning.
- Increasing `num_sets` adds the new set with all frames included; existing sets keep their exclusions.

## Random Mode & the queue

- A background **queue** keeps freshly sampled random picks (a random video + one random frame, already decoded) ready at all times, **whatever view is open**. Requests are made two at a time so mechanical disks aren't thrashed; directory listing and decoding run in server worker threads and never block the UI.
- The Random Mode list is **kept**: switch to Grid/Crop/Playback and back and the same frames are there. It is only re-rolled by **🎲 Random video while in Random Mode**, or by **pressing Random Mode again while already in it**. The next list is already queued, so a re-roll is instant.
- Outside Random Mode, **🎲 Random video** takes a ready pick from the same queue, so Grid and Playback Mode get a new video immediately.
- **Search** (field above the grid, Random Mode only): only videos whose name contains *all* the words you type are used. Blank = the whole pool. **Include directory names** (checkbox above the field, off by default) also matches subfolder names (use with `recursive_search`). Changing the search, `video_path_override` or `recursive_search` starts a fresh list; changing `grid_size` just shows more or fewer cells of the same list.
- `.gif` files are never picked at random (they can still be loaded with *Choose video…* or drag-and-drop).

## Frame spacing

Sample positions use floating-point spacing: the clip is split into equal segments and the middle of each is sampled, so the first sample is never frame 0 and the **end of the clip is represented** (a 296-frame clip on a 9×9 grid now reaches frame 294, not 241). The UI and the node use identical integer arithmetic. (Workflows saved with the legacy grid-cell format map to the new frames; the `frames:` format is unaffected.)

## Dragging in a video while `video_path_override` is set

A dropped or chosen video is uploaded to `ComfyUI/input`. If its name isn't found under `video_path_override`, the preview **and Run** use the copy in `ComfyUI/input`; the override field itself is never changed. Picking a video that exists under the override makes the override win again. (If a file with the same name exists under the override, that one is used.)

## Upscaling (`minimum_megapixels`)

`minimum_megapixels` (below `crops`, default **0.0 = off**) upscales every output image smaller than that many megapixels (1 MP = 1,000,000 px), **after cropping**, by the smallest **whole-number factor** (2×, 3×, …) that reaches it, in both dimensions.

Method: Lanczos‑4 resampling, then a gentle unsharp mask on luminance only with a noise "core" (skin texture and compression noise aren't boosted), clamped to the local range of the original pixels so **no halos or ringing** appear around faces and edges. It never invents detail. On portrait test images it beat bilinear/bicubic/plain Lanczos by PSNR and SSIM, including on JPEG-compressed sources, and costs about **0.03–0.05 s per output megapixel** on one CPU core (budget: 1 s). It is classical resampling, not an AI model, so it won't recover detail that isn't in the frame. The crop editor shows the resulting size (e.g. `×3 → 1998×1506`).

## Mouse wheel on `grid_threshold`

Scroll the mouse wheel over the `grid_threshold` widget to change it: 0.5 per notch, **Shift** = 5, **Alt** = 0.1 (reload is debounced). Works on canvas widgets; if your ComfyUI build draws widgets as DOM elements ("Nodes 2.0"), use the field's own arrows/typing.

## Cropping

Click a **used** item in a set tray to open **Crop Mode** for that set + frame. The `crop_mode` widget (above `crops`) picks how the editor behaves; it only affects the editor, never the output.

| `crop_mode` | Editor shows | Good for |
|---|---|---|
| **zoom** (default) | The **cropped result, enlarged** (from the full-resolution frame). The view zooms in as you crop. | Judging whether the crop is usable as a reference frame, and getting a good look at the frame. |
| **full** | The **whole frame**, dimmed outside the crop box. | Seeing context, e.g. finding a head at the edge of the frame. |

In both modes:

- Each side can be cropped almost all the way (up to 98%); at least 2% of the frame always remains in each dimension.
- Side bars are **red** when that side is uncropped and **green** when it is cropped.
- **Double-click a green bar** to reset just that side. This is the quick way back out of a tight zoom.
- In zoom mode, dragging a bar by N pixels crops what was N pixels wide *at the current zoom*, so steps get finer as you zoom in.
- Crops are **per set**: the same frame can be cropped differently in Set 1, 2 and 3. The set trays show the **cropped** result (at the cropped aspect ratio), updating live. ✂ marks cropped items; **Reset crop** clears all four sides.
- The node outputs exactly these crops, at full resolution.

Workflows saved before `crop_mode` existed are migrated on load (the new widget shifts later widget values; they are put back where they belong).

## `video_path_override` is typing-only

No button, history step, or Random Mode pick ever writes to `video_path_override`. Only typing/pasting in the browser changes it. When it is a directory, picks set the `video` field to the file's name relative to that directory. When it is a single file, Run keeps using that file (the UI shows a note).

## How to use

1. Add **Video Grid Sampler 🎞️** (`video/grid`).
2. Load a video (dropdown, Choose, Random, drag-drop, or Set path).
3. Set `grid_size` (2 = 2×2, 3 = 3×3, …).
4. **Click** the frames you want to keep (grid starts with nothing selected).
5. Queue the prompt. Only selected frames are extracted.

If you queue with nothing selected, the node raises a clear error asking you to select frames (or set `selected_indices` to `all`).

## Sampling rule

For *N* frames and `grid_size = G`:

```
step   = N // (G*G)
offset = max(1, step // 2)
frames = [offset, offset+step, …]
```

Example: 100-frame video, `grid_size=2` → about **12, 37, 62, 87**.

## Outputs

| Name            | Type   | Description                                      |
|-----------------|--------|--------------------------------------------------|
| frames          | IMAGE  | Batch of the **selected** frames only            |
| frame_indices   | STRING | Comma-separated actual frame numbers             |
| total_frames    | INT    | Total frames in the source video                 |

## Installation

```bash
cd ComfyUI/custom_nodes
# copy or clone this folder
pip install opencv-python
```

Restart ComfyUI after updating.

## Notes

- Preview uses HTML5 video (approximate seek). Final extraction uses OpenCV and is frame-accurate.
- Drag-and-drop / Choose always upload into `input/` and work everywhere.
