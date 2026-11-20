# UDL v4.4 — Udemy Downloader (download DRM protected videos)

Node.js Udemy downloader with resume support, HLS 1080p and attachment downloads.
Built-in Widevine decryption through Chrome's CDM (Linux/WSL), plus optional
`device.wvd`, KeyDive key pairs and `keys.json`.

## Requirements

- **Node.js v16+** — https://nodejs.org
- **ffmpeg + ffprobe** — needed for HLS/DASH (1080p) and for verifying files
  - Windows: `winget install Gyan.FFmpeg`
  - macOS: `brew install ffmpeg`
  - Linux: `sudo apt install ffmpeg`
- **g++** — only for DRM on Linux/WSL (builds the small CDM bridge)
  - Debian/Kali/Ubuntu: `sudo apt install g++`
- **Python 3** — only when using a `device.wvd` / KeyDive key pair; UDL installs
  `pywidevine` + `curl_cffi` into `.wv/` automatically

Without ffmpeg the tool falls back to the direct MP4 streams (usually 720p).

## Setup

```
1. Put this folder anywhere.
2. Export cookies from udemy.com using "Cookie Editor" → Export as JSON.
3. Save as  cookie.txt  in this folder.
4. Run:  node udl.js
```

## Menu

```
1) Download from My Lists        — Your named lists from udemy.com/home/my-courses/lists/
2) Download a course by URL      — Paste any udemy.com/course/xxx link
3) Browse all my courses         — All 200+ courses, paginated, pick any
4) Resume interrupted downloads  — Auto-detects paused/crashed downloads
5) Exit
```

## How streams are handled

For every lecture the tool fetches the per-lecture asset and builds every candidate:
**HLS** (`media_sources` / `stream_urls.Video` `Auto`), **DASH** (`application/dash+xml`)
and **direct MP4** (`stream_urls.Video` / `download_urls.Video` labels `1080`, `720`, …).
It sorts them by real resolution (the HLS master playlist is parsed for variant
heights) and prefers the highest one; direct MP4 wins ties. HLS/DASH are remuxed
with ffmpeg, so you get **1080p** when Udemy has it.

Every finished video is checked with `ffprobe` (video stream present, duration > 0)
before it is kept, so truncated/HTML-error downloads never end up as `.mp4`.

## Output structure

```
downloads/
  List_Name/
    Course_Title/
      01 - Chapter_Name/
        01 - Lecture.mp4
        01_attach_slides.pdf      ← supplementary files
        01_attach_code.zip
      02 - Next_Chapter/
        ...
```

The console prints one header line per lecture, then one result line:

```
    [01] Meet your instructor
      ✓ 1080p
    [02] Next lecture
      ⚠ encrypted — Widevine KID 3f9feaa0…
```

DRM lectures with no key are skipped instantly (no per-lecture probing), while
their attachments still download. Progress bars update in place and are cleared
before the result line, so lectures never overwrite each other's output.

## Resume / crash recovery

- Every download is tracked in `.udl_state/<courseId>.json`
- If the internet drops, UDL pauses and waits — no data lost
- If you Ctrl+C, run `node udl.js` again and pick option 4
- Encrypted/failed lectures are retried on resume (only finished ones are skipped)
- A finished lecture is only skipped if its file still exists on disk, so
  deleting `downloads/` re-downloads the course instead of marking it complete
- Fully completed downloads clean up their state file automatically

## Encrypted (Widevine / DRM) lectures

Some courses (including any re-encoded by Udemy after ~2025) only expose
**Widevine-encrypted** streams: `cmaf/.../cbcs` HLS/DASH with `SAMPLE-AES`.
Those segments cannot be turned into a playable MP4 without the content key.

UDL detects this instead of silently pretending the lecture is missing, and prints:

```
⚠ encrypted — Widevine KID 3f9feaa0…
```

There are three ways to decrypt them, tried in this order:
**Chrome CDM** → `device.wvd` / KeyDive key pair → `keys.json`.

### 1. Chrome CDM (automatic, Linux/WSL)

On Linux — including WSL — UDL uses the Widevine CDM that ships with Chrome.
This is the path that works by default; nothing has to be extracted by hand.

```
node udl.js
  ⚠ 76/77 lectures are Widevine-encrypted (DRM).
    Chrome CDM: Chrome CDM will be set up on first DRM lecture — enabled.
```

On the first DRM lecture UDL:

1. looks for an installed Chrome/Chromium/Edge/Brave CDM;
2. if none exists, downloads Google's Chrome `.deb` once (~141 MB) and extracts
   `libwidevinecdm.so` (cached in `~/.cache/udl`, **not** in this folder);
3. compiles `helpers/cdm/wvcdm.cc` into `~/.cache/udl/bin/wvcdm` (needs `g++`);
4. requests a license from Udemy for your account;
5. decrypts the HLS video and audio samples inside the CDM and muxes a normal
   1080p MP4 with ffmpeg.

The CDM never exports the content key — it only decrypts sample buffers. The
Windows CDM cannot be used: Udemy rejects it with a VMP error, which is why the
Linux CDM is required (WSL is fine).

Environment overrides:

| Variable | Meaning |
| --- | --- |
| `UDL_CDM_SO` | path to an existing `libwidevinecdm.so` |
| `UDL_CACHE` | cache folder (default `~/.cache/udl`) |
| `UDL_CDM_WORKERS` | parallel CDM sessions (default up to 8) |

### 2. CDM device file (`device.wvd` / KeyDive)

If you already have a Widevine **L3** device file, put it in this folder:

```
udl/
  device.wvd                          ← single device file
  -- or --
  client_id.bin + private_key.pem     ← KeyDive / pywidevine pair
  cookie.txt
  udl.js
```

(`cdm/device.wvd`, `widevine/device.wvd`, `device_client_id_blob` +
`device_private_key` are accepted too.)

UDL requests the license, receives the content key, downloads the HLS segments,
decrypts them with `mp4decrypt` and muxes a normal 1080p MP4. If you have a
device file this path is used instead of the Chrome CDM.

The first DRM lecture installs the Python helper automatically:

- creates `.wv/` and installs `pywidevine` + `curl_cffi`
- downloads `mp4decrypt` (Bento4) into `.wv/bin/`

You need **Python 3** on PATH for this. Nothing else is required.

### 3. `keys.json` (manual keys)

If you already have the KID:KEY pairs for your own course, copy
`keys.json.example` to `keys.json` in this folder:

```json
{
  "3f9feaa0bcdc4a30b8a330290bbdcf97": "00112233445566778899aabbccddeeff"
}
```

(`keyfile.json` is also accepted.) UDL downloads the HLS segments and decrypts
them with `mp4decrypt` — no CDM needed.

### When decryption fails

Attachments, articles and non-DRM lectures still download. If a course exposes
a plain MP4 lecture, that lecture downloads normally even when the rest of the
course is DRM. If the license request is rejected (for example because the
Udemy session expired), UDL disables the CDM for that course and tells you to
re-export `cookie.txt`; run option 4 to retry afterwards.

> Downloading a course you are enrolled in is still subject to Udemy's Terms of
> Service. Bulk license requests or downloads can trigger rate limits or an
> account ban. Use a conservative pace.

## Notes

- Articles are saved as `.html`; attachments keep their original names.
- Cookies expire ~2 weeks — re-export if you get auth errors.


## Contributors
deepsheek, claude, chatgpt.. <br>
lol.. give it a start ig..
