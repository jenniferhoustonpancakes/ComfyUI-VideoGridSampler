# ComfyUI-VideoGridSampler

Interactive video frame grid for ComfyUI.

Pick or drop a video → a square grid of evenly-spaced frames appears **inside the node** (before you press Run) → click the frames you want → only those frames are output when the workflow executes.

Built for finding multi-angle references for reference-to-video models.

## Features

- **Live grid preview** inside the node (no Queue Prompt needed first)
- **Click to select / deselect** frames — **defaults to none selected**
- Toolbar: **📂 Set path…** (folder chooser → `video_path_override`) · **🎲 Random video** · **📁 Choose video…**
- Wide format support: mp4, mov, mkv, webm, avi, wmv, m4v, mpg, mpeg, mpe, mpt, m2v, flv, f4v, 3gp, 3g2, m2ts, mts, vob, ogv, ogg, asf, divx, rm, rmvb, mxf, dv, qt (+ gif by explicit load only)
- **Playback Mode** – plays the current video **with audio** (volume slider + mute, lower right). A transparent **＋ / －** button in the top-right corner adds or removes the frame currently shown (its frame number is on the button). The set trays stay visible underneath, and the tray item matching the shown frame is outlined. Playback follows the current video when you pick a new one.
- **Random Mode** – a list of random frames from random videos in the path (or `video_path_override`). **Single-click** a cell to open that video in Grid Mode. See *Random Mode & the queue* below.

## Frame sets and multiple videos

*(Compact layout: buttons are ~25% shorter, gaps between areas are halved, and the crop editor is 75% of its former width, so the trays and the crop area fit on screen together.)*

Frames can come from **several videos** and **several grids**, in any combination; changing video never resets the sets.

- **Adding frames:** click a grid cell, or use the ＋ button in Playback Mode. A new frame is added to **every** set but starts **excluded**: drag it into the included (left) side of a set. (A newly activated set also starts with everything excluded.)
- **Included vs. excluded** is the only per-set difference besides the **crop**. Only included frames are output.
- **Changing `grid_size` / `grid_threshold`** rebuilds the grid but keeps your sets, even for frames that aren't cells of the new grid.
- **Video numbers:** a video gets its number (1, 2, 3, …) the first time one of its frames is added to the sets. Every set image shows its **frame number bottom-right** and its **video number bottom-left**; ✂-style crop state is the outline (below), and the small **×** (top-right) removes the frame from all sets.
- **Set trays are strictly one line tall.** The included and the excluded side each scroll sideways when they hold more images than fit. Moving an image between included and excluded (or removing one) keeps every tray's scroll position, so you stay where you were.
- **Outline:** always present: **red = uncropped, green = cropped**. The image selected in Crop Mode has the thicker (2 px) outline. The set colour (blue, magenta, green) stays on each set's row, label and drop strips.
- **Videos tray** (above the sets, named "Videos"; `set_names` doesn't apply): one image per numbered video, number bottom-left (same number as on the set images). The image shown is, in order of precedence: an included image, an excluded image, then a random frame of the video; within each tier a **cropped** image wins and is shown cropped. The tray is one line (scrolls sideways). **Click** a video to switch to it (the sets are untouched); **×** (top-right, shown on **every** video, even one with no frames in any set) removes all of that video's frames and the video from the tray.
- **↺ Reset frames** (right of *Choose video…*) empties every set, clears the Videos tray and restarts video numbering at 1 (asks for confirmation).
- **History (◀ ▶)** moves between videos without touching the sets.
- **Saved workflows** keep the videos, sets, excluded frames and crops; they are restored when the workflow loads (thumbnails of other videos' frames are re-fetched from their own files).
- `selected_indices` is managed JSON (`{"v": videos, "s": included frames per set, "p": pool}`); frames are identified by **frame id = video number × 10,000,000 + frame number**, also used in `crops` (`set:frameid:L,T,R,B`). Older workflows (`frames:12,40|12,40`, or grid-cell indices) still load and run.
- Run needs the files of every video referenced; the `video` field itself is only the video currently shown. `frame_indices` shows `video:frame` pairs when more than one video is used. `total_frames` is that of the first video used.

## Random Mode & the queue

- A background **queue** keeps freshly sampled random picks (a random video + one random frame, already decoded) ready at all times, **whatever view is open**. Requests are made two at a time so mechanical disks aren't thrashed; directory listing and decoding run in server worker threads and never block the UI.
- The Random Mode list is **kept**: switch to Grid/Crop/Playback and back and the same frames are there. It is only re-rolled by **🎲 Random video while in Random Mode**, or by **pressing Random Mode again while already in it**. The next list is already queued, so a re-roll is instant.
- Outside Random Mode, **🎲 Random video** takes a ready pick from the same queue, so Grid and Playback Mode get a new video immediately.
- **Search** (field above the grid, Random Mode only): only videos whose name contains *all* the words you type are used. Blank = the whole pool. **Include directory names** (checkbox above the field, off by default) also matches subfolder names (use with `recursive_search`). Changing the search, `video_path_override` or `recursive_search` starts a fresh list; changing `grid_size` just shows more or fewer cells of the same list.
- `.gif` files and Character ZIPs are never picked at random (they can still be loaded with *Choose video…* or drag-and-drop). Videos that produce no frames are dropped from the pool automatically.

## Frame spacing

Sample positions use floating-point spacing: the clip is split into equal segments and the middle of each is sampled, so the first sample is never frame 0 and the **end of the clip is represented** (a 296-frame clip on a 9×9 grid now reaches frame 294, not 241). The UI and the node use identical integer arithmetic. (Workflows saved with the legacy grid-cell format map to the new frames; the `frames:` format is unaffected.)

## Dragging in a video while `video_path_override` is set

A dropped or chosen video is uploaded to `ComfyUI/input`. If its name isn't found under `video_path_override`, the preview **and Run** use the copy in `ComfyUI/input`; the override field itself is never changed. Picking a video that exists under the override makes the override win again. (If a file with the same name exists under the override, that one is used.)

## Upscaling (`minimum_megapixels`)

`minimum_megapixels` (below `crops`, default **0.0 = off**) upscales every output image smaller than that many megapixels (1 MP = 1,000,000 px), **after cropping**, by the smallest **whole-number factor** (2×, 3×, …) that reaches it, in both dimensions.

Method: Lanczos‑4 resampling, then a gentle unsharp mask on luminance only with a noise "core" (skin texture and compression noise aren't boosted), clamped to the local range of the original pixels so **no halos or ringing** appear around faces and edges. It never invents detail. On portrait test images it beat bilinear/bicubic/plain Lanczos by PSNR and SSIM, including on JPEG-compressed sources, and costs about **0.03–0.05 s per output megapixel** on one CPU core (budget: 1 s). It is classical resampling, not an AI model, so it won't recover detail that isn't in the frame. The crop editor shows the resulting size (e.g. `×3 → 1998×1506`).

## Mouse wheel on `grid_threshold`

Scroll the mouse wheel over the `grid_threshold` widget to change it: 0.5 per notch, **Shift** = 5, **Alt** = 0.1 (reload is debounced). Works on canvas widgets; if your ComfyUI build draws widgets as DOM elements ("Nodes 2.0"), use the field's own arrows/typing.

## Set names (`set_names`)

A cosmetic field between `recursive_search` and `grid_size`: comma-separated names for the sets (`Alice, Bob`). They replace "Set 1", "Set 2" in the set trays and the crop editor. Blank, or a missing/empty slot, falls back to "Set N". Names are also stored in Character ZIPs.

Set thumbnails have an always-visible outline: **red = uncropped, green = cropped**. The set colour (blue, magenta, green) stays on each set's row, label and drop strips.

## Character ZIPs

**Save Character ZIP File 📦** (`video/grid`) takes the `character_zip` output and has the file name (`.zip` is added; saved in `ComfyUI/output`; a subfolder such as `chars/alice` works) and a toggle, **`rename_if_exists`**:

- **on (default):** if the file exists, save as `name_00001.zip`, `name_00002.zip`, … (continuing after the highest existing number, like ComfyUI's own saves);
- **off:** stop the run with a large error.

Existing files are **never overwritten** either way (writes use exclusive-create, so even a race can't overwrite).

A ZIP contains:

```
1/0.png 1/1.png 1/2.png …   lossless ORIGINAL (uncropped) images of output list 1, in order
2/0.png …                   output list 2 (only if set 2 has images), 3/ likewise
instructions.txt            order, source video + frame numbers, set names and crops (plain text)
```

Frames can come from several videos; `instructions.txt` lists `video N: name` and, per image, `video N | frame F | crop …`. (ZIPs from the earlier single-video version still load.)

**Loading one:** load the `.zip` like a video: **Choose video…**, drag-and-drop, or type its name into `video`. **It replaces the current sets and Videos tray** with the ZIP's: the sets are pre-loaded in order exactly as generated, with the ZIP's video numbers and original video names. You can still reorder, re-crop and move frames between included and excluded, but no other frames can be added from it (the grid shows only the frames in the ZIP). You can then load real videos and add frames from them (they get the next video numbers); the ZIP's frames keep being read from the ZIP. Returning to the ZIP later does not re-apply its instructions. Re-saving works. Frames excluded from *every* set aren't stored. ZIPs never appear in Random Mode, and Playback Mode is unavailable for them.

There is no separate "load ZIP" node: the main node already loads ZIPs through Choose video… / drag-and-drop, which is the same convenience.

## Empty sets and fallbacks

A set with nothing included outputs a list holding a single real **`None`** (`[None]`), **not** an empty list. ComfyUI crashes on an empty list feeding almost any node (`list index out of range`, even through a bypassed node), but a `None` flows through safely, and switch nodes treat it as "nothing here".

**With someone else's switch** (e.g. rgthree *Any Switch*, which picks the first non-`None` input): connect `frames3` straight to `any_01` and your fallback to `any_02`. If set 3 has images they pass through (as a list, different sizes are fine); if it is empty the fallback is used. *Get Image From List* with index 0 also returns `None` for an empty set. It still raises for an index that doesn't exist (e.g. index 1 on an empty set), which is why this pack has its own switch:

**Fallback Switch 🔀 (first non-empty)** (`video/grid`): up to four inputs of **any type**, tried in order; the first one that has something goes through.

- An input is **skipped, never an error**, when it is unconnected, `None`, an empty list, or (with **pick one element** on) has no element at that index.
- Per input: a boolean toggle (**whole input** / **pick one element**) and an integer **element** (0 = first, negative counts from the end; each picture of an image batch counts as one element).
- *Whole input* passes the batch or list through unchanged, so image batches and lists of images of different resolutions work; the output is a list, so it can continue downstream as a list.
- Only if **every** input is empty does it stop, with one clear error naming why each was skipped.

## Playback of unsupported codecs

Browsers can't decode many codecs or containers (DivX/Xvid "DX50", FLV, WMV, AVI, MPEG‑1/2, VOB…). For these, Playback Mode asks the server for a converted copy: H.264/AAC MP4, max 720p, fast preset, converted **once** and cached in ComfyUI's temp folder (4 GB cap, one conversion at a time). Needs `ffmpeg` on the PATH (or `imageio-ffmpeg`). Grid, crops and Run always read the original file. Other files are played directly and converted automatically if the browser reports a decode error.

If a video yields **no frames** (can't be opened, no frame readable, or unplayable even after conversion) it is **excluded from Random Mode and 🎲 picks** for the rest of the session.

## Cropping

Click a **used** item in a set tray to open **Crop Mode** for that set + frame. The `crop_mode` widget (above `crops`) picks how the editor behaves; it only affects the editor, never the output.

| `crop_mode` | Editor shows | Good for |
|---|---|---|
| **full** (default) | The **whole frame**, dimmed outside the crop box. | Seeing context, e.g. finding a head at the edge of the frame. |
| **zoom** | The **cropped result, enlarged** (from the full-resolution frame). The view zooms in as you crop. | Judging whether the crop is usable as a reference frame, and getting a good look at the frame. |

In both modes:

- Each side can be cropped almost all the way (up to 98%); at least 2% of the frame always remains in each dimension.
- Side bars are **red** when that side is uncropped and **green** when it is cropped.
- **Double-click a green bar** to reset just that side. This is the quick way back out of a tight zoom.
- In zoom mode, dragging a bar by N pixels crops what was N pixels wide *at the current zoom*, so steps get finer as you zoom in.
- Crops are **per set**: the same frame can be cropped differently in Set 1, 2 and 3. The set trays show the **cropped** result (at the cropped aspect ratio), updating live. ✂ marks cropped items; **Reset crop** clears all four sides.
- The node outputs exactly these crops, at full resolution.

Workflows saved before `crop_mode` existed are migrated on load (the new widget shifts later widget values; they are put back where they belong).

## `video_path_override`

It changes only when you **type or paste** into it, or choose a folder with **📂 Set path…**. No other button, history step, upload, Random video or Random Mode pick ever writes to it. When it is a directory, picks set the `video` field to the file's name relative to that directory. When it is a single file, Run keeps using that file (the UI shows a note).

**📂 Set path…** opens a **folder-only** chooser (files are never listed) that starts from the current override (a file path starts in its folder; blank starts in `ComfyUI/input`), with quick links (ComfyUI input, Home, `/` or drives, `/media`, `/mnt`), a path box, and **Select this folder**. It browses the machine ComfyUI runs on.

## How to use

1. Add **Video Grid Sampler 🎞️** (`video/grid`).
2. Load a video (Choose, Random, drag-drop, or type a name; **Set path…** picks a folder).
3. Set `grid_size` (2 = 2×2, 3 = 3×3, …).
4. **Click** the frames you want to keep (grid starts with nothing selected).
5. Queue the prompt. Only selected frames are extracted.

If you queue with nothing selected, the node raises a clear error asking you to select frames (or set `selected_indices` to `all`).

## Sampling rule

The clip is cut into `grid_size²` equal segments (more if `grid_threshold` asks for it) and the **middle of each segment** is sampled, using integer arithmetic so UI and node agree:

```
frame[i] = floor((2i + 1) * total_frames / (2 * samples))
```

Example: 100 frames, `grid_size=2` → **12, 37, 62, 87**; 296 frames, `grid_size=9` → 1 … **294**.

## Outputs

| Name            | Type          | Description |
|-----------------|---------------|-------------|
| frames1/2/3     | IMAGE (lists) | The images of each set, in set order, cropped (and upscaled if `minimum_megapixels` > 0). A set with no images outputs **`[None]`** (see *Empty sets and fallbacks*) |
| frame_indices   | STRING        | Actual frame numbers per set, `|`-separated |
| total_frames    | INT           | Total frames in the source (for a Character ZIP: highest frame number + 1) |
| character_zip   | CHARACTER_ZIP | The sets as a Character ZIP (see below). Built lazily: it costs nothing unless a **Save Character ZIP File** node is connected |

## Installation

```bash
cd ComfyUI/custom_nodes
# copy or clone this folder
pip install opencv-python
```

Restart ComfyUI after updating.

## Notes

- Preview uses HTML5 video (approximate seek). Final extraction uses OpenCV and is frame-accurate.
- Drag-and-drop / Choose always upload into `input/` and work everywhere (videos and Character ZIPs).
