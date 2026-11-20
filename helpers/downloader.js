// helpers/downloader.js — v8 FAST + ROBUST
//
// Key changes vs v6/v7:
//   • Streaming HLS fetch — segments fetched in a continuous pipeline (never
//     wait for a full batch to finish, which was killing throughput).
//   • Keep-alive HTTP agents — eliminates TCP handshake per segment (big win).
//   • Correct slot allocation — each concurrent worker owns a unique row.
//   • MAX_REQS sized to WORKERS × HLS_CONC × 2 so workers never stall on the
//     global semaphore.
//   • Audio retry with backoff — silent audio-loss no longer happens.
//   • GPU detection — NVENC probed and used only when a transcode is actually
//     needed (pure -c copy remux never touches GPU, which is correct).
//   • Pause handling: first Ctrl+C pauses after current lecture, second forces.
//   • State: ONE file per (course, outDir), atomic writes, recent-file verify.
//   • Display: completed lines print normally; worker block redraws in place,
//     throttled to ~15 fps to avoid terminal thrash.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const { green, red, yellow, cyan, dim, bold } = require('./ui');
const { loadState, saveState, markLecture, markComplete, isLectureDone } = require('./state');
const widevine = require('./widevine');
const widevineCdm = require('./widevine_cdm');
const mp4 = require('./mp4');

// ─────────────────────────────────────────────────────────────────────
// TUNING
// ─────────────────────────────────────────────────────────────────────

const UA             = 'okhttp/4.9.2 UdemyAndroid 9.7.0(515) (phone)';
const MIN_VIDEO_BYTES = 10_000;
const MAX_REDIRECTS  = 8;
const TTY            = !!process.stdout.isTTY;
const FILE_KEYS      = ['File', 'E-Book', 'Presentation', 'Audio', 'Image', 'Zip'];
const KIND_RANK      = { mp4: 0, hls: 1, dash: 2 };
const VERIFY_RECENT  = 25;

// Keep-alive agents — HUGE speedup for many small segment requests
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 384, maxFreeSockets: 128 });
const httpAgent  = new http.Agent({  keepAlive: true, maxSockets: 384, maxFreeSockets: 128 });

function calcWorkers() {
  if (process.env.UDL_WORKERS) return Math.max(1, parseInt(process.env.UDL_WORKERS, 10));
  try {
    const freeMB = Math.round(os.freemem()  / 1_048_576);
    const cpus   = os.cpus()?.length || 4;
    // HLS workers are I/O bound → oversubscribe CPU. Budget 90 MB each.
    const byRam = Math.floor(Math.max(0, freeMB - 1400) / 90);
    const byCpu = cpus * 2;
    return Math.max(6, Math.min(28, Math.min(byRam, byCpu)));
  } catch { return 8; }
}

const WORKERS    = calcWorkers();
const HLS_CONC   = Math.max(16, parseInt(process.env.UDL_HLS_CONC      || '40', 10));
const CDM_CONC   = Math.max(8,  parseInt(process.env.UDL_CDM_CONC      || '20', 10));
const CHUNK_W    = Math.max(4,  parseInt(process.env.UDL_CHUNK_WORKERS || '20', 10));
const CHUNK_SIZE = Math.max(1 << 20, parseInt(process.env.UDL_CHUNK_SIZE || String(8 << 20), 10));
const CDM_POOL   = Math.min(8,  Math.max(2, (os.cpus()?.length || 4) - 1));
const RAM_FLOOR  = parseInt(process.env.UDL_RAM_FLOOR || '1200', 10);

// Global request budget — must exceed WORKERS × HLS_CONC × 2 or workers stall.
const MAX_REQS = Math.max(256, parseInt(
  process.env.UDL_MAX_REQS || String(WORKERS * HLS_CONC * 2), 10
));

// ─────────────────────────────────────────────────────────────────────
// REQUEST SEMAPHORE
// ─────────────────────────────────────────────────────────────────────

let _reqSlots = MAX_REQS;
const _reqQueue = [];
function acquireReq() {
  if (_reqSlots > 0) { _reqSlots--; return Promise.resolve(); }
  return new Promise(r => _reqQueue.push(r));
}
function releaseReq() {
  if (_reqQueue.length) _reqQueue.shift()();
  else _reqSlots++;
}

// ─────────────────────────────────────────────────────────────────────
// CONCURRENCY PRIMITIVES
// ─────────────────────────────────────────────────────────────────────

function makeSem(n) {
  let s = n; const q = [];
  return {
    use(fn) {
      const run = () => {
        s--;
        return Promise.resolve().then(fn).finally(() => {
          if (q.length) { const nx = q.shift(); s++; nx(); } else s++;
        });
      };
      if (s > 0) return run();
      return new Promise((res, rej) => q.push(() => run().then(res, rej)));
    }
  };
}

async function pMap(items, fn, conc) {
  const sem = makeSem(conc);
  return Promise.all(items.map((x, i) => sem.use(() => fn(x, i))));
}

// ─────────────────────────────────────────────────────────────────────
// PAUSE HANDLING
// ─────────────────────────────────────────────────────────────────────

let _pausing = false;
let _pauseHandler = null;

function installPauseHandler(saveFn) {
  if (_pauseHandler) process.off('SIGINT', _pauseHandler);
  _pauseHandler = () => {
    if (_pausing) {
      try { saveFn(); } catch {}
      printLine(red('  ⏹ Force exit'));
      process.exit(1);
    }
    _pausing = true;
    printLine(yellow('  ⏸ Pausing after current lectures finish… (Ctrl+C again to force)'));
    try { saveFn(); } catch {}
  };
  process.on('SIGINT', _pauseHandler);
}

// ─────────────────────────────────────────────────────────────────────
// DISPLAY — completed lines above, live worker block below
// ─────────────────────────────────────────────────────────────────────

const _status = [];         // slot -> string
let   _statusLines = 0;     // how many lines the block occupies
let   _pendingRedraw = false;

function _eraseStatusBlock() {
  if (!TTY || _statusLines === 0) return;
  process.stdout.write(`\x1b[${_statusLines}A`);  // up to top
  for (let i = 0; i < _statusLines; i++) process.stdout.write('\x1b[2K\n');
  process.stdout.write(`\x1b[${_statusLines}A`);  // back to top
}

function _drawStatusBlock() {
  if (!TTY) return;
  const lines = _status.map(s => (s ? '  ' + s : '').slice(0, 120));
  for (const l of lines) process.stdout.write(l.padEnd(120).slice(0, 120) + '\n');
  _statusLines = lines.length;
}

function _redrawNow() {
  if (!TTY) return;
  _eraseStatusBlock();
  _drawStatusBlock();
}

function requestRedraw() {
  if (_pendingRedraw) return;
  _pendingRedraw = true;
  setImmediate(() => { _pendingRedraw = false; _redrawNow(); });
}

function setWorkerStatus(slot, text) {
  if (slot < 0 || slot >= _status.length) return;
  _status[slot] = text || '';
  requestRedraw();
}

// Print a completed line above the worker block.
function printLine(text) {
  if (!TTY) { process.stdout.write(text + '\n'); return; }
  _eraseStatusBlock();
  _statusLines = 0;
  process.stdout.write(text + '\n');
  _drawStatusBlock();
}
const printDone = printLine;

// ─────────────────────────────────────────────────────────────────────
// GPU DETECTION (NVENC — only useful if we ever transcode)
// ─────────────────────────────────────────────────────────────────────

let _gpuEncoder = null;
function detectGpu() {
  if (_gpuEncoder !== null) return _gpuEncoder;
  try {
    const r = spawnSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'nullsrc', '-frames:v', '1',
      '-c:v', 'h264_nvenc', '-f', 'null', '-'
    ], { stdio: 'ignore', timeout: 5000 });
    _gpuEncoder = (r.status === 0) ? 'h264_nvenc' : null;
  } catch { _gpuEncoder = null; }
  return _gpuEncoder;
}

// ─────────────────────────────────────────────────────────────────────
// TEMP CLEANUP
// ─────────────────────────────────────────────────────────────────────

function cleanStaleTemps(dir) {
  try {
    (function walk(d) {
      let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const full = path.join(d, e.name);
        if (e.isDirectory() && (e.name.endsWith('.hls') || e.name.endsWith('.cdm'))) {
          try { fs.rmSync(full, { recursive: true, force: true }); } catch {}
        } else if (e.isFile() && (e.name.endsWith('.part') || /\.part\.\d+$/.test(e.name) || e.name.endsWith('.part.mp4'))) {
          try { fs.unlinkSync(full); } catch {}
        } else if (e.isDirectory()) {
          walk(full);
        }
      }
    })(dir);
  } catch {}
}

function removeEmptyDirs(dir) {
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const sub = path.join(dir, e.name);
      removeEmptyDirs(sub);
      try { if (!fs.readdirSync(sub).length) fs.rmdirSync(sub); } catch {}
    }
  } catch {}
}

// ─────────────────────────────────────────────────────────────────────
// STATE — verify recent done entries on resume
// ─────────────────────────────────────────────────────────────────────

function prepareState(course, outDir, chapters) {
  const state = loadState(course.id, outDir, course.title);

  const doneIds = Object.entries(state.lectures || {})
    .filter(([, v]) => v.status === 'done' && v.file)
    .map(([id]) => id);

  const toCheck = doneIds.slice(-VERIFY_RECENT);
  let invalidated = 0;
  for (const id of toCheck) {
    const info = state.lectures[id];
    const full = path.join(outDir, info.file);
    let size = 0;
    try { size = fs.statSync(full).size; } catch {}
    const minOk = info.file.endsWith('.mp4') ? MIN_VIDEO_BYTES : 1;
    if (size < minOk) {
      state.lectures[id] = { status: 'fail', reason: 'file missing on resume', file: '' };
      invalidated++;
    }
  }
  if (invalidated) {
    printLine(yellow(`  ⚠ ${invalidated} recent file(s) missing — will re-download`));
  }
  return state;
}

// ─────────────────────────────────────────────────────────────────────
// MAIN COURSE LOOP
// ─────────────────────────────────────────────────────────────────────

async function downloadCourse(client, course, outDir, opts = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  cleanStaleTemps(outDir);

  const gpuEnc = detectGpu();
  const haveFF = ffmpeg();

  if (!haveFF) {
    printLine(yellow('  ⚠ ffmpeg not in PATH — HLS will fall back to MP4'));
    printLine(dim('    Windows: winget install Gyan.FFmpeg   Linux: apt install ffmpeg'));
  }

  printLine(dim('  Fetching curriculum…'));
  let items;
  try { items = await client.getCurriculum(course.id); }
  catch (e) { printLine(red(`  Curriculum error: ${e.message}`)); return; }
  if (!items?.length) { printLine(yellow('  Empty curriculum.')); return; }

  const chapters  = buildChapters(items);
  const totalLecs = chapters.reduce((n, ch) => n + ch.lectures.length, 0);

  const chDirMap = new Map();
  for (const ch of chapters) {
    const d = path.join(outDir, san(`${pad(ch.index)} - ${ch.title}`));
    fs.mkdirSync(d, { recursive: true });
    chDirMap.set(ch.id, d);
  }

  const state = prepareState(course, outDir, chapters);
  state.totalLectures = totalLecs;
  saveState(state);

  installPauseHandler(() => saveState(state));

  const doneBefore = Object.values(state.lectures || {}).filter(v => v.status === 'done').length;
  const freeMB     = Math.round(os.freemem() / 1_048_576);

  printLine('');
  printLine(cyan(`  ╔══ ${course.title}`));
  printLine(cyan(`  ║   ${chapters.length} chapters · ${totalLecs} lectures · ${doneBefore} already done`));
  printLine(cyan(`  ║   Workers: ${WORKERS}  HLS: ${HLS_CONC}  CDM: ${CDM_CONC}  Chunks: ${CHUNK_W}×${Math.round(CHUNK_SIZE/1048576)}MB  Reqs: ${MAX_REQS}`));
  printLine(cyan(`  ║   RAM free: ${freeMB} MB · GPU encoder: ${gpuEnc || 'CPU only'}`));
  printLine(cyan(`  ╚${'═'.repeat(64)}`));
  printLine('');

  // DRM setup
  const encCount = items.filter(i => i._class === 'lecture' && i.asset?.course_is_drmed).length;
  const keys     = loadKeys();
  const keyCount = Object.keys(keys).length;
  const cdm      = widevine.findDevice();
  const native   = widevineCdm.available();
  const hasCdm   = !!cdm || native.ok;

  if (encCount) {
    printLine(yellow(`  ⚠ ${encCount}/${totalLecs} Widevine-encrypted`));
    if (cdm)            printLine(dim(`    CDM: ${widevine.describeDevice(cdm)}`));
    else if (native.ok) printLine(dim(`    Chrome CDM available`));
    else if (keyCount)  printLine(dim(`    keys.json: ${keyCount} key(s)`));
    else                printLine(dim(`    No CDM — DRM lectures will be skipped`));
    printLine('');
  }

  const cdmCtx = { enabled: native.ok, broken: false, fails: 0, cookie: client.cookieStr || '' };
  let cdmBroken = false;

  for (const ch of chapters) {
    for (const lec of ch.lectures) {
      const a = lec.asset || {};
      const isVid = (a.asset_type || '').toLowerCase() === 'video';
      lec._encrypted = isVid && !!a.course_is_drmed && !hasDirectVideo(a);
      lec._drmSkip   = lec._encrypted && !keyCount && !hasCdm && !isLectureDone(state, lec.id, outDir);
      if (lec._drmSkip) markLecture(state, lec.id, 'drm', 'Widevine DRM (no CDM)', '', false);
    }
  }

  const allWork    = chapters.flatMap(ch => ch.lectures.map(lec => ({ ch, lec, chDir: chDirMap.get(ch.id) })));
  const stateMutex = makeSem(1);
  const safeMarkLec = (...a) => stateMutex.use(() => markLecture(...a));

  // Free slot pool — one row per ACTIVE worker, no collisions
  const _freeSlots   = Array.from({ length: WORKERS }, (_, i) => i);
  const _slotWaiters = [];
  function acquireSlot() {
    if (_freeSlots.length) return Promise.resolve(_freeSlots.shift());
    return new Promise(r => _slotWaiters.push(r));
  }
  function releaseSlot(slot) {
    _status[slot] = '';
    requestRedraw();
    if (_slotWaiters.length) _slotWaiters.shift()(slot);
    else _freeSlots.push(slot);
  }

  for (let i = 0; i < WORKERS; i++) _status[i] = dim(`worker ${i + 1} — idle`);
  _redrawNow();

  let lastChId = null;
  let stateSaveCounter = 0;

  async function processLecture({ ch, lec, chDir }) {
    if (_pausing) return;
    const slot   = await acquireSlot();
    const prefix = `[${pad(ch.index)}.${pad(lec.index)}] ${clip(lec.title, 46)}`;
    const setStatus = t => setWorkerStatus(slot, `${prefix} — ${t}`);

    try {
      // Skip DRM
      const skipDrm = lec._drmSkip || (lec._encrypted && (cdmBroken || cdmCtx.broken));
      if (skipDrm) {
        const sups = lec.supplementary_assets || [];
        if (sups.length) {
          setStatus(yellow('⚠ encrypted — grabbing attachments…'));
          await downloadSupplements(sups, chDir, lec.index, setStatus);
        }
        if (!lec._drmSkip) await safeMarkLec(state, lec.id, 'drm', 'Widevine DRM (CDM failed)', '', false);
        setStatus(dim('⚠ encrypted (skipped)'));
        return;
      }

      // Skip done
      if (isLectureDone(state, lec.id, outDir)) {
        setStatus(dim('✓ cached'));
        return;
      }

      // Chapter header
      if (ch.id !== lastChId) {
        lastChId = ch.id;
        printLine('');
        printLine(cyan(`  ┌─ Chapter ${pad(ch.index)}: ${ch.title}`));
      }

      setStatus(dim('fetching lecture info…'));
      await waitForNet();
      await waitForRam(slot, prefix);

      // Fetch lecture
      let ld, lastErr;
      for (let attempt = 0; attempt < 3 && !ld; attempt++) {
        if (_pausing) return;
        if (attempt) await sleep(1500 * attempt);
        try { ld = await client.getLecture(course.id, lec.id); } catch (e) { lastErr = e; }
      }
      if (!ld) {
        const msg = lastErr?.message || 'request failed';
        printDone(red(`  ✗ ${prefix} — ${msg}`));
        await safeMarkLec(state, lec.id, 'fail', msg);
        return;
      }

      const asset = ld?.asset;
      const type  = (asset?.asset_type || '').toLowerCase();
      let result;

      // Widevine key fetch
      let lecKeys = keys;
      if (cdm && !cdmBroken && lec._encrypted && asset) {
        const dash  = (asset.media_sources || []).find(m => /dash\+xml/i.test(m.type || '') || /\.mpd(\?|$)/i.test(m.src || ''))?.src;
        const token = asset.media_license_token;
        if (dash && token) {
          setStatus(dim('🔑 fetching Widevine key…'));
          try {
            const res = await widevine.getKeys({
              wvd: cdm.wvd, clientId: cdm.clientId, privateKey: cdm.privateKey,
              mpdUrl: dash,
              licenseUrl: `https://www.udemy.com/media-license-server/validate-auth-token?drm_type=widevine&auth_token=${encodeURIComponent(token)}`,
              cookie: client.cookieStr, log: () => {},
            });
            lecKeys = { ...keys, ...res.keys };
          } catch {
            cdmCtx.fails++;
            if (cdmCtx.fails >= 2) { cdmBroken = true; cdmCtx.broken = true; }
          }
        }
      }

      if (!asset)                              result = { ok: false, label: 'skip (no asset)' };
      else if (type === 'video')               result = await handleVideo(asset, ld, lec, chDir, lecKeys, cdmCtx, setStatus, gpuEnc, haveFF);
      else if (type === 'article')             result = handleArticle(asset, ld, lec, chDir);
      else if (type === 'file')                result = await handleFile(asset, lec, chDir, setStatus);
      else if (type === 'quiz' || type === 'practice') result = { ok: false, label: `skip (${type})` };
      else                                     result = await handleGenericAsset(asset, lec, chDir, type, setStatus);

      if (result.cdmFatal && !cdmCtx.broken) {
        cdmCtx.fails++;
        if (cdmCtx.fails >= 2) { cdmBroken = true; cdmCtx.broken = true; }
      }

      const icon = result.ok ? green('✓') : (result.drm ? yellow('⚠') : red('✗'));
      printDone(`  ${icon} ${prefix} — ${result.label}`);

      const rel = result.file ? path.relative(outDir, result.file) : '';
      await safeMarkLec(state, lec.id,
        result.ok ? 'done' : (result.drm ? 'drm' : (result.retry ? 'fail' : 'skip')),
        result.reason || result.label, rel);

      // Supplementary
      const sups = ld?.supplementary_assets || lec.supplementary_assets || [];
      if (sups.length) {
        setStatus('⬇ attachments…');
        await downloadSupplements(sups, chDir, lec.index, setStatus);
      }

      // Periodic save
      if (++stateSaveCounter % 10 === 0) await stateMutex.use(() => saveState(state));

      setStatus(dim('✓ done'));
    } catch (e) {
      printDone(red(`  ✗ ${prefix} — error: ${clip(e.message, 60)}`));
      try { await safeMarkLec(state, lec.id, 'fail', e.message); } catch {}
    } finally {
      releaseSlot(slot);
    }
  }

  await pMap(allWork, processLecture, WORKERS);

  // Clear block
  for (let i = 0; i < WORKERS; i++) _status[i] = '';
  _redrawNow();

  if (cdmBroken || cdmCtx.broken) {
    for (const ch of chapters)
      for (const lec of ch.lectures)
        if (lec._encrypted && !isLectureDone(state, lec.id, outDir))
          await safeMarkLec(state, lec.id, 'drm', 'Widevine DRM (CDM failed)', '', false);
  }

  saveState(state);

  // Verify
  printLine('');
  printLine(cyan('  ── Verifying files ──────────────────────────────────────'));
  const verified = await verifyCourse(state, outDir, chapters);
  printLine(verified.allOk
    ? green(`  ✓ All ${verified.total} files OK`)
    : yellow(`  ⚠ ${verified.ok} OK · ${verified.missing} missing · ${verified.corrupt} corrupt`));

  if (!verified.allOk) {
    for (const item of verified.retryFiles)
      await safeMarkLec(state, item.id, 'fail', 'verify: missing/corrupt');
  }

  cleanStaleTemps(outDir);
  removeEmptyDirs(outDir);
  saveState(state);

  // Summary
  const drmLeft  = Object.values(state.lectures || {}).filter(l => l.status === 'drm').length;
  const failLeft = Object.values(state.lectures || {}).filter(l => l.status === 'fail').length;
  const counts   = [`${state.done || 0} downloaded`];
  if (state.skipped)   counts.push(`${state.skipped} skipped`);
  if (state.encrypted) counts.push(`${state.encrypted} encrypted`);
  if (state.failed)    counts.push(`${state.failed} failed`);

  printLine('');
  printLine(green(`  ✓ Done — ${counts.join(' · ')}`));
  printLine(dim(`  → ${path.resolve(outDir)}`));
  printLine('');

  if (drmLeft + failLeft) {
    if (drmLeft) {
      writeDrmReport(outDir, state);
      printLine(yellow(`  ⚠ ${drmLeft} need Widevine keys — see _DRM_KEYS_NEEDED.txt`));
    }
    if (failLeft) printLine(yellow(`  ⚠ ${failLeft} failed — re-run to retry`));
  } else {
    if (Object.keys(state.lectures || {}).length >= totalLecs) {
      markComplete(state);
      try { fs.unlinkSync(path.join(outDir, '_DRM_KEYS_NEEDED.txt')); } catch {}
    }
  }
}

// ─────────────────────────────────────────────────────────────────────
// VERIFICATION
// ─────────────────────────────────────────────────────────────────────

async function verifyCourse(state, outDir, chapters) {
  let total = 0, ok = 0, missing = 0, corrupt = 0;
  const retryFiles = [];
  for (const ch of chapters) {
    for (const lec of ch.lectures) {
      const info = state.lectures?.[String(lec.id)];
      if (!info || info.status !== 'done' || !info.file) continue;
      total++;
      const full = path.join(outDir, info.file);
      let size = 0; try { size = fs.statSync(full).size; } catch {}
      if (!size) {
        missing++; retryFiles.push({ id: lec.id });
        printLine(red(`    ✗ missing: ${info.file}`));
        continue;
      }
      if (info.file.endsWith('.mp4') && size > MIN_VIDEO_BYTES) {
        const v = verifyVideo(full);
        if (!v.ok) {
          corrupt++; retryFiles.push({ id: lec.id });
          printLine(red(`    ✗ corrupt: ${info.file} (${v.reason})`));
          try { fs.unlinkSync(full); } catch {}
          continue;
        }
      }
      ok++;
    }
  }
  return { total, ok, missing, corrupt, retryFiles, allOk: !missing && !corrupt };
}

// ─────────────────────────────────────────────────────────────────────
// VIDEO HANDLER
// ─────────────────────────────────────────────────────────────────────

async function handleVideo(asset, ld, lec, chDir, keys, cdmCtx, setStatus, gpuEnc, haveFF) {
  const dest = path.join(chDir, san(`${pad(lec.index)} - ${lec.title}`) + '.mp4');
  if (fileOK(dest)) return { ok: true, label: 'cached', file: dest };

  if (cdmCtx?.enabled && !cdmCtx.broken && asset.course_is_drmed &&
      asset.media_license_token && !hasDirectVideo(asset)) {
    const hls = findHlsUrl(asset);
    if (hls && haveFF) {
      const mpd = (asset.media_sources || []).find(m => /dash\+xml/i.test(m?.type||'') || /\.mpd(\?|$)/i.test(m?.src||''))?.src;
      setStatus('🔓 decrypting (Chrome CDM)…');
      const r = await hlsCdmDownload(hls, dest, {
        licenseUrl: `https://www.udemy.com/media-license-server/validate-auth-token?drm_type=widevine&auth_token=${encodeURIComponent(asset.media_license_token)}`,
        cookie: cdmCtx.cookie, mpdUrl: mpd, setStatus, gpuEnc,
      });
      if (r.ok) return { ok: true, label: `${r.height ? r.height + 'p' : 'video'} (CDM)`, file: dest };
      if (r.fatal) return { ok: false, retry: true, cdmFatal: true, label: `fail (${clip(r.err, 50)})` };
    }
  }

  const raw = collectSources(asset, ld?.view_html);
  if (!raw.length) return { ok: false, label: `skip (no streams)` };

  setStatus('🔍 probing streams…');
  const candidates = await pMap(raw, src => src.kind === 'mp4' ? Promise.resolve(src) : probeStream(src), 8);
  const valid = candidates.filter(Boolean).sort((a, b) =>
    (b.height||0) - (a.height||0) || KIND_RANK[a.kind] - KIND_RANK[b.kind]);

  let sawDrm = false, drmKid = '', triedKey = false;
  for (const c of valid) if (c.encrypted) { sawDrm = true; drmKid = drmKid || c.kid || ''; }

  for (const c of valid) {
    const q = c.height ? `${c.height}p` : (c.label ? String(c.label) : 'video');

    if (c.encrypted) {
      const kid = normKid(c.kid);
      const key = keys[kid] || (Object.keys(keys).length === 1 ? Object.values(keys)[0] : '');
      if (!key) continue;
      triedKey = true;
      setStatus(`🔓 decrypting ${q}…`);
      const hlsMaster = findHlsUrl(asset);
      const r = hlsMaster || c.kind === 'hls'
        ? await hlsDecryptDownload(hlsMaster || c.url, dest, { kid: kid || Object.keys(keys)[0], key }, q, c.duration, setStatus)
        : c.kind === 'dash' && haveFF
          ? await ffmpegDownload(c.url, dest, { key, cenc: true, duration: c.duration, label: `DASH ${q}`, setStatus, gpuEnc })
          : { ok: false, err: 'no source' };
      if (r.ok) return { ok: true, label: `${r.height ? r.height + 'p' : q} (decrypted)`, file: dest };
      continue;
    }

    if (c.kind === 'mp4') {
      setStatus(`⬇ ${q} MP4…`);
      for (let attempt = 0; attempt < 2; attempt++) {
        if (await dlFileParallel(c.url, dest, { minBytes: MIN_VIDEO_BYTES, label: q, setStatus })) {
          if (verifyVideo(dest).ok) return { ok: true, label: q, file: dest };
          cleanup(dest);
        }
      }
      continue;
    }

    if (!haveFF) continue;
    setStatus(`⬇ ${c.kind.toUpperCase()} ${q}…`);
    const r = await ffmpegDownload(c.url, dest, { duration: c.duration, audioUrl: c.audioUrl, label: `${c.kind.toUpperCase()} ${q}`, setStatus, gpuEnc });
    if (r.ok) return { ok: true, label: q, file: dest };
  }

  if (sawDrm && !triedKey) {
    const kid = normKid(drmKid);
    return { ok: false, drm: true, kid, reason: `Widevine KID ${kid||'unknown'}`, label: `encrypted — KID ${shortKid(kid)}` };
  }
  return { ok: false, retry: true, label: triedKey ? 'fail (decrypt)' : 'fail (all streams)' };
}

// ─────────────────────────────────────────────────────────────────────
// NON-VIDEO HANDLERS
// ─────────────────────────────────────────────────────────────────────

function handleArticle(asset, ld, lec, chDir) {
  let html = ld?.view_html || asset.body || '';
  if (!html) return { ok: false, label: 'skip (empty article)' };
  if (!/^\s*</.test(html)) html = `<html><body><pre>${html}</pre></body></html>`;
  const dest = path.join(chDir, san(`${pad(lec.index)} - ${lec.title}`) + '.html');
  fs.writeFileSync(dest, html);
  return { ok: true, label: 'article', file: dest };
}

async function handleFile(asset, lec, chDir, setStatus) {
  const url = firstDownloadUrl(asset);
  if (!url) return { ok: false, label: 'skip (no url)' };
  const fname = san(asset.filename || asset.file_name || `${pad(lec.index)} file`);
  const dest  = path.join(chDir, `${pad(lec.index)} - ${fname}`);
  if (fileCached(dest)) return { ok: true, label: 'file (cached)', file: dest };
  setStatus?.(`⬇ ${fname}`);
  return (await dlFileParallel(url, dest, { minBytes: 1, label: fname, setStatus }))
    ? { ok: true, label: 'file', file: dest }
    : { ok: false, retry: true, label: 'fail (file)' };
}

async function handleGenericAsset(asset, lec, chDir, type, setStatus) {
  const url = firstDownloadUrl(asset);
  if (!url) return { ok: false, label: `skip (${type||'?'})` };
  const fname = san(asset.filename || asset.file_name || `${pad(lec.index)} ${type}`);
  const dest  = path.join(chDir, `${pad(lec.index)} - ${fname}`);
  if (fileCached(dest)) return { ok: true, label: `${type} (cached)`, file: dest };
  setStatus?.(`⬇ ${fname}`);
  return (await dlFileParallel(url, dest, { minBytes: 1, label: fname, setStatus }))
    ? { ok: true, label: type, file: dest }
    : { ok: false, retry: true, label: `fail (${type})` };
}

function firstDownloadUrl(asset) {
  for (const k of FILE_KEYS) { const v = asset.download_urls?.[k]?.[0]?.file; if (v) return v; }
  return asset.external_url || '';
}

function hasDirectVideo(asset) {
  for (const b of [asset?.stream_urls?.Video, asset?.download_urls?.Video]) {
    if (Array.isArray(b) && b.some(s => s?.file && (/video\/mp4/i.test(s.type||'') || /\.mp4(\?|$)/i.test(s.file)))) return true;
  }
  return (asset?.media_sources||[]).some(m => /video\/mp4/i.test(m?.type||''));
}

function findHlsUrl(asset) {
  for (const m of asset?.media_sources||[])
    if (/x-mpegurl/i.test(m?.type||'') || /\.m3u8(\?|$)/i.test(m?.src||'')) return m.src;
  for (const b of [asset?.stream_urls?.Video, asset?.download_urls?.Video])
    for (const s of b||[])
      if (/x-mpegurl/i.test(s?.type||'') || /\.m3u8(\?|$)/i.test(s?.file||'')) return s.file;
  return '';
}

async function downloadSupplements(sups, dir, idx, setStatus) {
  await pMap(sups, async s => {
    try {
      const url = s.download_urls?.File?.[0]?.file || s.download_urls?.Presentation?.[0]?.file || firstDownloadUrl(s) || s.external_url;
      if (!url) return;
      const label = clip(s.filename || s.file_name || s.title || s.id, 42);
      const dest  = path.join(dir, san(`${pad(idx)}_attach_${s.filename || s.file_name || s.title || s.id}`));
      if (fileCached(dest)) return;
      setStatus?.(`⬇ attachment: ${label}`);
      await dlFileParallel(url, dest, { minBytes: 1, label }).catch(() => {});
    } catch {}
  }, 4);
}

// ─────────────────────────────────────────────────────────────────────
// STREAM ANALYSIS
// ─────────────────────────────────────────────────────────────────────

function collectSources(asset, viewHtml) {
  const out = [], seen = new Set();
  const push = s => { if (!s.url || seen.has(s.url)) return; seen.add(s.url); out.push(s); };
  const cls  = (url, type) => /x-mpegURL|\.m3u8/i.test(url+type) ? 'hls' : /dash\+xml|\.mpd/i.test(url+type) ? 'dash' : 'mp4';
  for (const brand of ['download_urls', 'stream_urls']) {
    for (const s of asset[brand]?.Video||[]) if (s?.file) push({ kind: cls(s.file, s.type||''), url: s.file, label: s.label });
  }
  for (const m of asset.media_sources||[]) if (m?.src) push({ kind: cls(m.src, m.type||''), url: m.src, label: m.label });
  if (asset.stream_url) push({ kind: cls(asset.stream_url, ''), url: asset.stream_url, label: 'stream' });
  if (viewHtml) for (const tag of viewHtml.match(/<source[^>]*>/gi)||[]) {
    const src = attr(tag,'src'); if (src) push({ kind: cls(src, attr(tag,'type')), url: src, label: attr(tag,'data-res') });
  }
  for (const s of out) if (s.kind === 'mp4') { const n = parseInt(String(s.label||'').replace(/\D/g,''),10); s.height = isFinite(n)?n:0; }
  return out;
}

async function probeStream(src) {
  if (src.kind === 'mp4') return src;
  try {
    const text = await fetchText(src.url);
    if (src.kind === 'hls') {
      const { variants, audio } = parseMaster(text, src.url);
      if (variants.length) {
        variants.sort((a,b) => (b.height-a.height)||(b.bandwidth-a.bandwidth));
        const best = variants[0];
        const media = await fetchText(best.url);
        let audioUrl = '';
        if (best.audioGroup && audio[best.audioGroup]?.length)
          audioUrl = (audio[best.audioGroup].find(t=>t.def)||audio[best.audioGroup][0]).url;
        return { ...src, url: best.url, height: best.height, audioUrl, duration: playlistDuration(media), ...hlsEncryption(media) };
      }
      return { ...src, height: 0, duration: playlistDuration(text), ...hlsEncryption(text) };
    }
    if (src.kind === 'dash') return { ...src, height: mpdHeight(text), duration: mpdDuration(text), ...mpdEncryption(text) };
  } catch {}
  return { ...src, height: 0 };
}

function parseMaster(text, baseUrl) {
  const lines = text.split(/\r?\n/), out = [], audio = {};
  for (let i = 0; i < lines.length; i++) {
    if (/^#EXT-X-MEDIA:/i.test(lines[i])) {
      const a = parseAttrs(lines[i]);
      if ((a.TYPE||'').toUpperCase()==='AUDIO' && a.URI && a['GROUP-ID'])
        (audio[a['GROUP-ID']]||=[]).push({ url: new URL(a.URI, baseUrl).href, def: (a.DEFAULT||'').toUpperCase()==='YES' });
      continue;
    }
    if (!/^#EXT-X-STREAM-INF:/i.test(lines[i])) continue;
    const a = parseAttrs(lines[i]);
    let uri = '';
    for (let j = i+1; j < lines.length; j++) { if (lines[j] && !lines[j].startsWith('#')) { uri = lines[j].trim(); break; } }
    if (!uri) continue;
    const res = /(\d+)x(\d+)/.exec(a.RESOLUTION||'');
    out.push({ url: new URL(uri, baseUrl).href, height: res?+res[2]:0, bandwidth: +(a.BANDWIDTH||0), audioGroup: a.AUDIO||'' });
  }
  return { variants: out, audio };
}

function hlsEncryption(text) {
  for (const line of text.split(/\r?\n/)) {
    if (!/^#EXT-X-KEY:/i.test(line)) continue;
    const a = parseAttrs(line), m = (a.METHOD||'').toUpperCase();
    if (m==='NONE'||m==='AES-128') continue;
    return { encrypted: true, kid: normKid(a.KEYID||''), method: m };
  }
  return { encrypted: false };
}
function mpdEncryption(text) { return { encrypted: /<ContentProtection\b/i.test(text), kid: normKid((/default_KID="([^"]+)"/i.exec(text)||[])[1]||'') }; }
function mpdHeight(text) { const h = [...text.matchAll(/(?:maxHeight|height)="(\d+)"/gi)].map(m=>+m[1]); return h.length?Math.max(...h):0; }
function mpdDuration(text) { const m = /mediaPresentationDuration="PT(?:(\d+)H)?(?:(\d+)M)?([\d.]+)S"/i.exec(text); return m?(+m[1]||0)*3600+(+m[2]||0)*60+(+m[3]||0):0; }
function playlistDuration(text) { let t=0; for (const m of text.matchAll(/#EXTINF:([\d.]+)/g)) t+=+m[1]; return t; }

// ─────────────────────────────────────────────────────────────────────
// NETWORK
// ─────────────────────────────────────────────────────────────────────

function netHeaders(extra={}) {
  return {
    'User-Agent': UA, 'Accept': '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Referer': 'https://www.udemy.com/',
    ...extra,
  };
}

function fetchText(url, hops=0) {
  if (hops > MAX_REDIRECTS) return Promise.reject(new Error('too many redirects'));
  return new Promise((res, rej) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { headers: netHeaders(), agent: url.startsWith('https') ? httpsAgent : httpAgent }, r => {
      if ([301,302,303,307,308].includes(r.statusCode) && r.headers.location) {
        r.resume(); return res(fetchText(new URL(r.headers.location, url).href, hops+1));
      }
      if (r.statusCode !== 200) { r.resume(); return rej(new Error(`HTTP ${r.statusCode}`)); }
      let d=''; r.setEncoding('utf8');
      r.on('data', c => { if (d.length<2_000_000) d+=c; });
      r.on('end', () => res(d)); r.on('error', rej);
    });
    req.on('error', rej);
    req.setTimeout(30_000, () => { req.destroy(); rej(new Error('timeout')); });
  });
}

function fetchBuf(url, hops=0) {
  if (hops > MAX_REDIRECTS) return Promise.reject(new Error('too many redirects'));
  return new Promise((res, rej) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { headers: netHeaders(), agent: url.startsWith('https') ? httpsAgent : httpAgent }, r => {
      if ([301,302,303,307,308].includes(r.statusCode) && r.headers.location) {
        r.resume(); return res(fetchBuf(new URL(r.headers.location, url).href, hops+1));
      }
      if (r.statusCode !== 200) { r.resume(); return rej(new Error(`HTTP ${r.statusCode}`)); }
      const chunks=[]; let bytes=0;
      r.on('data', c => {
        bytes += c.length;
        if (bytes > 32*1024*1024) { req.destroy(); rej(new Error('segment too large')); return; }
        chunks.push(c);
      });
      r.on('end', () => res(Buffer.concat(chunks)));
      r.on('error', rej);
    });
    req.on('error', rej);
    req.setTimeout(60_000, () => { req.destroy(); rej(new Error('timeout')); });
  });
}

async function fetchBufRetry(url) {
  let err;
  for (let i=0; i<3; i++) {
    await acquireReq();
    try { const r = await fetchBuf(url); releaseReq(); return r; }
    catch (e) { releaseReq(); err=e; await sleep(120*(i+1)); }
  }
  throw err;
}

function headRequest(url, hops=0) {
  if (hops > MAX_REDIRECTS) return Promise.reject(new Error('too many redirects'));
  return new Promise((res, rej) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.request(url, { method: 'HEAD', headers: netHeaders(), agent: url.startsWith('https') ? httpsAgent : httpAgent }, r => {
      if ([301,302,303,307,308].includes(r.statusCode) && r.headers.location) {
        r.resume(); return res(headRequest(new URL(r.headers.location, url).href, hops+1));
      }
      r.resume();
      res({
        status: r.statusCode,
        length: parseInt(r.headers['content-length']||'0',10),
        acceptRanges: (r.headers['accept-ranges']||'') !== 'none',
        finalUrl: url
      });
    });
    req.on('error', rej);
    req.setTimeout(15_000, () => { req.destroy(); rej(new Error('timeout')); });
    req.end();
  });
}

function dlRange(url, start, end, hops=0) {
  if (hops > MAX_REDIRECTS) return Promise.reject(new Error('too many redirects'));
  return new Promise((res, rej) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { headers: { ...netHeaders(), Range: `bytes=${start}-${end}` }, agent: url.startsWith('https') ? httpsAgent : httpAgent }, r => {
      if ([301,302,303,307,308].includes(r.statusCode) && r.headers.location) {
        r.resume(); return res(dlRange(new URL(r.headers.location, url).href, start, end, hops+1));
      }
      if (![200,206].includes(r.statusCode)) { r.resume(); return rej(new Error(`HTTP ${r.statusCode}`)); }
      const chunks=[];
      r.on('data', c => chunks.push(c));
      r.on('end', () => res(Buffer.concat(chunks)));
      r.on('error', rej);
    });
    req.on('error', rej);
    req.setTimeout(120_000, () => { req.destroy(); rej(new Error('timeout')); });
  });
}

async function dlFileParallel(url, dest, opts={}) {
  const { minBytes=1, label='', setStatus } = opts;
  let meta; try { meta = await headRequest(url); } catch { meta = { status:0, length:0, acceptRanges:false, finalUrl:url }; }
  const finalUrl  = meta.finalUrl || url;
  const totalSize = meta.length   || 0;
  const canRange  = meta.acceptRanges && totalSize > CHUNK_SIZE;

  if (!canRange || CHUNK_W <= 1 || !totalSize) return dlFileStream(finalUrl, dest, { minBytes, label, setStatus });

  const nChunks = Math.min(CHUNK_W, Math.ceil(totalSize/CHUNK_SIZE));
  const chunkSz = Math.ceil(totalSize/nChunks);
  const tmpBase = dest + '.part';
  const parts   = Array.from({ length: nChunks }, (_,i) => `${tmpBase}.${i}`);

  setStatus?.(`⬇ ${label||path.basename(dest)} 0% (${nChunks} chunks)`);
  let done=0;
  try {
    await Promise.all(parts.map((pf, i) => (async () => {
      const start = i*chunkSz, end = Math.min(start+chunkSz-1, totalSize-1);
      let buf;
      await acquireReq();
      try { buf = await dlRange(finalUrl, start, end); } finally { releaseReq(); }
      fs.writeFileSync(pf, buf);
      done++;
      setStatus?.(`⬇ ${label||path.basename(dest)} ${Math.round(done/nChunks*100)}%`);
    })()));
  } catch {
    for (const p of parts) cleanup(p);
    return dlFileStream(finalUrl, dest, { minBytes, label, setStatus });
  }

  const tmp = dest+'.part';
  try {
    const out = fs.createWriteStream(tmp);
    for (const p of parts) {
      const buf = fs.readFileSync(p);
      await new Promise((r, j) => out.write(buf) ? r() : out.once('drain', r));
      cleanup(p);
    }
    await new Promise((r,j) => out.end(e => e?j(e):r()));
  } catch {
    cleanup(tmp); for (const p of parts) cleanup(p);
    return dlFileStream(finalUrl, dest, { minBytes, label, setStatus });
  }

  let size; try { size = fs.statSync(tmp).size; } catch { return false; }
  if (size < minBytes) { cleanup(tmp); return false; }
  try { fs.renameSync(tmp, dest); return true; } catch { cleanup(tmp); return false; }
}

function dlFileStream(url, dest, opts={}, hops=0) {
  const { minBytes=1, label='', setStatus } = opts;
  if (hops > MAX_REDIRECTS) return Promise.resolve(false);
  return new Promise(resolve => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { headers: netHeaders(), agent: url.startsWith('https') ? httpsAgent : httpAgent }, res => {
      if ([301,302,303,307,308].includes(res.statusCode) && res.headers.location) {
        res.resume(); return resolve(dlFileStream(new URL(res.headers.location, url).href, dest, opts, hops+1));
      }
      if (res.statusCode !== 200) { res.resume(); return resolve(false); }
      const total = parseInt(res.headers['content-length']||'0',10);
      const tmp = dest+'.part', out = fs.createWriteStream(tmp);
      let bytes=0, lastPaint=0, settled=false;
      res.on('data', c => {
        bytes += c.length;
        if (setStatus && total > 500_000 && Date.now()-lastPaint > 300) {
          lastPaint = Date.now();
          setStatus(`⬇ ${label}  ${Math.round(bytes/total*100)}%  ${mb(bytes)}/${mb(total)}`);
        }
      });
      res.pipe(out);
      const done = ok => {
        if (settled) return; settled=true;
        if (!ok) { try { fs.unlinkSync(tmp); } catch {} return resolve(false); }
        try { fs.renameSync(tmp, dest); resolve(true); }
        catch { try { fs.unlinkSync(tmp); } catch {} resolve(false); }
      };
      out.on('finish', () => done(bytes>=minBytes && (!total||bytes>=total)));
      out.on('error', () => done(false));
      res.on('error', () => done(false));
    });
    req.on('error', () => resolve(false));
    req.setTimeout(180_000, () => { req.destroy(); resolve(false); });
  });
}

// ─────────────────────────────────────────────────────────────────────
// FFMPEG
// ─────────────────────────────────────────────────────────────────────

let _ffmpeg=null, _ffprobe=null;
function ffmpeg()  { if (_ffmpeg  ===null) _ffmpeg  = spawnSync('ffmpeg',  ['-version'],{stdio:'ignore'}).status===0; return _ffmpeg; }
function ffprobe() { if (_ffprobe ===null) _ffprobe = spawnSync('ffprobe', ['-version'],{stdio:'ignore'}).status===0; return _ffprobe; }

function ffmpegDownload(url, dest, opts={}) {
  return new Promise(resolve => {
    if (!ffmpeg()) return resolve({ ok:false, err:'ffmpeg not installed' });
    const tmp = dest+'.part.mp4';
    const headers = netHeaders({ Accept: 'application/vnd.apple.mpegurl,application/dash+xml,video/*,*/*' });
    const hdrStr  = Object.entries(headers).map(([k,v])=>`${k}: ${v}\r\n`).join('');
    const keyOpt  = opts.key ? [opts.cenc?'-cenc_decryption_key':'-decryption_key', opts.key] : [];

    const args = [
      '-hide_banner','-loglevel','error','-nostdin','-nostats','-y',
      '-progress','pipe:1','-headers',hdrStr,
      '-protocol_whitelist','file,http,https,tcp,tls,crypto',
      ...keyOpt,'-i',url,
      ...(opts.audioUrl?[...keyOpt,'-i',opts.audioUrl]:[]),
      '-map','0:v:0?',
      '-map',opts.audioUrl?'1:a:0?':'0:a:0?',
      '-c','copy','-shortest','-movflags','+faststart','-f','mp4',tmp,
    ];
    const p = spawn('ffmpeg', args, { stdio:['ignore','pipe','pipe'] });
    let err='', lastPct=-1;
    p.stdout.on('data', d => {
      if (!opts.duration) return;
      const m = /out_time_(?:us|ms)=(\d+)/.exec(String(d)); if (!m) return;
      const pct = Math.min(100, Math.round(+m[1]/1e6/opts.duration*100));
      if (pct===lastPct) return; lastPct=pct;
      opts.setStatus?.(`⬇ ${opts.label||'stream'} ${bar(pct)} ${pct}%`);
    });
    p.stderr.on('data', d => { err=(err+d).slice(-4000); });
    p.on('error', e => { cleanup(tmp); resolve({ ok:false, err:e.message }); });
    p.on('close', code => {
      if (code!==0) { cleanup(tmp); return resolve({ ok:false, err }); }
      const v = verifyVideo(tmp);
      if (!v.ok) { cleanup(tmp); return resolve({ ok:false, err:`verify: ${v.reason}` }); }
      try { fs.renameSync(tmp, dest); resolve({ ok:true }); }
      catch { cleanup(tmp); resolve({ ok:false, err:'rename' }); }
    });
  });
}

function cleanup(p)     { try { fs.unlinkSync(p); } catch {} }
function cleanupDir(p)  { try { fs.rmSync(p, { recursive:true, force:true }); } catch {} }

// ─────────────────────────────────────────────────────────────────────
// HLS — STREAMING FETCH (the big speed win)
// ─────────────────────────────────────────────────────────────────────

// Fetch segments continuously — keep `conc` requests in flight at all times.
// Write in order. Bounded RAM (maxAhead × segmentSize).
async function fetchSegmentsStream(segs, outStream, conc, onProgress) {
  const buffers   = new Array(segs.length);
  let nextFetch   = 0;
  let nextWrite   = 0;
  let completed   = 0;
  const maxAhead  = Math.max(conc * 2, 32);
  let abortErr    = null;

  async function fetcher() {
    while (true) {
      if (abortErr) return;
      const i = nextFetch++;
      if (i >= segs.length) return;
      // Backpressure: don't fetch too far ahead of writer
      while (i >= nextWrite + maxAhead) {
        if (abortErr) return;
        await sleep(20);
      }
      try {
        buffers[i] = await fetchBufRetry(segs[i]);
        completed++;
        onProgress?.(completed, segs.length);
      } catch (e) {
        abortErr = e;
        return;
      }
    }
  }

  async function writer() {
    for (let i = 0; i < segs.length; i++) {
      while (!buffers[i]) {
        if (abortErr) throw abortErr;
        await sleep(10);
      }
      await writeChunk(outStream, buffers[i]);
      buffers[i] = null;
      nextWrite = i + 1;
    }
  }

  await Promise.all([
    ...Array.from({ length: conc }, () => fetcher()),
    writer()
  ]);
}

async function hlsDecryptDownload(masterUrl, dest, drm, label, duration, setStatus) {
  if (!ffmpeg()) return { ok:false, err:'ffmpeg not installed' };
  let master; try { master = await fetchText(masterUrl); } catch (e) { return { ok:false, err:`playlist: ${e.message}` }; }
  const { variants, audio } = parseMaster(master, masterUrl);
  if (!variants.length) return { ok:false, err:'no HLS variants' };
  variants.sort((a,b)=>(b.height||0)-(a.height||0)||(b.bandwidth||0)-(a.bandwidth||0));
  const best = variants[0];
  let audioUrl = '';
  if (best.audioGroup && audio[best.audioGroup]?.length)
    audioUrl = (audio[best.audioGroup].find(t=>t.def)||audio[best.audioGroup][0]).url||'';

  const tmp=dest+'.hls', vEnc=path.join(tmp,'v.enc.mp4'), aEnc=path.join(tmp,'a.enc.mp4');
  const vDec=path.join(tmp,'v.dec.mp4'), aDec=path.join(tmp,'a.dec.mp4'), oTmp=dest+'.part.mp4';
  cleanupDir(tmp); fs.mkdirSync(tmp,{recursive:true});
  try {
    try { await widevine.ensureDecryptor(()=>{}); }
    catch (e) { return { ok:false, err:`mp4decrypt: ${e.message}` }; }
    setStatus?.('⬇ video+audio…');
    const [v,a] = await Promise.all([
      dlHlsTrack(best.url, vEnc, (d,t) => setStatus?.(`⬇ ${label||'video'} ${Math.round(d/t*100)}%`)),
      audioUrl ? dlHlsTrack(audioUrl, aEnc) : Promise.resolve({ ok:true, empty:true }),
    ]);
    if (!v.ok) return { ok:false, err:v.err };
    const hasAudio = !a.empty && a.ok;
    if (audioUrl && !hasAudio) setStatus?.('⚠ audio failed — muxing video only');
    setStatus?.('🔓 decrypting…');
    try {
      widevine.decrypt(vEnc, vDec, drm.kid, drm.key);
      if (hasAudio) widevine.decrypt(aEnc, aDec, drm.kid, drm.key);
    } catch (e) { return { ok:false, err:e.message }; }
    const mux = await muxTracks(vDec, hasAudio?aDec:'', oTmp);
    if (!mux.ok) return { ok:false, err:`mux: ${mux.err}` };
    if (!verifyVideo(oTmp).ok) return { ok:false, err:'verify failed' };
    if (!verifyDecoded(oTmp).ok) return { ok:false, err:'wrong key' };
    try { fs.rmSync(dest,{force:true}); } catch {}
    try { fs.renameSync(oTmp,dest); } catch { return { ok:false, err:'rename' }; }
    return { ok:true, height:best.height };
  } finally { cleanupDir(tmp); cleanup(oTmp); }
}

async function hlsCdmDownload(masterUrl, dest, opts={}) {
  if (!ffmpeg()) return { ok:false, err:'ffmpeg not installed' };
  let master; try { master = await fetchText(masterUrl); } catch (e) { return { ok:false, err:`playlist: ${e.message}` }; }
  const { variants, audio } = parseMaster(master, masterUrl);
  if (!variants.length) return { ok:false, fatal:true, err:'no variants' };
  variants.sort((a,b)=>(b.height||0)-(a.height||0)||(b.bandwidth||0)-(a.bandwidth||0));
  const best=variants[0];
  let audioUrl='';
  if (best.audioGroup && audio[best.audioGroup]?.length)
    audioUrl=(audio[best.audioGroup].find(t=>t.def)||audio[best.audioGroup][0]).url||'';

  let vText; try { vText=await fetchText(best.url); } catch (e) { return { ok:false, err:`video playlist: ${e.message}` }; }
  let pssh = widevineCdm.psshFromPlaylist(vText);
  if (!pssh && opts.mpdUrl) { try { pssh = await psshFromMpd(opts.mpdUrl); } catch {} }
  if (!pssh) return { ok:false, fatal:true, err:'no PSSH' };

  let pool;
  try { pool = await widevineCdm.startPool({ pssh, licenseUrl:opts.licenseUrl, cookie:opts.cookie, count:CDM_POOL, log:()=>{} }); }
  catch (e) { return { ok:false, fatal:true, err:`CDM: ${clip(e.message,70)}` }; }

  const tmp=dest+'.cdm', vOut=path.join(tmp,'video.mp4'), aOut=path.join(tmp,'audio.mp4'), oTmp=dest+'.part.mp4';
  cleanupDir(tmp); fs.mkdirSync(tmp,{recursive:true});
  try {
    let aText=''; if (audioUrl) { try { aText = await fetchText(audioUrl); } catch {} }
    const [v,a] = await Promise.all([
      decryptHlsTrack(pool, vText, best.url, vOut, pct => opts.setStatus?.(`⬇ video ${pct}%`)),
      aText ? decryptHlsTrack(pool, aText, audioUrl, aOut, pct => opts.setStatus?.(`⬇ audio ${pct}%`)) : Promise.resolve({ ok:true, empty:true }),
    ]);
    if (!v.ok) return { ok:false, err:v.err };
    const hasAudio = !a.empty && a.ok;
    if (audioUrl && !hasAudio) opts.setStatus?.('⚠ audio failed — muxing video only');
    const mux = await muxTracks(vOut, hasAudio?aOut:'', oTmp);
    if (!mux.ok) return { ok:false, err:`mux: ${mux.err}` };
    if (!verifyVideo(oTmp).ok) return { ok:false, err:'verify failed' };
    if (!verifyDecoded(oTmp).ok) return { ok:false, err:'decrypt check failed' };
    try { fs.rmSync(dest,{force:true}); } catch {}
    try { fs.renameSync(oTmp,dest); } catch { return { ok:false, err:'rename' }; }
    return { ok:true, height:best.height };
  } finally { pool.close(); cleanupDir(tmp); cleanup(oTmp); }
}

async function decryptHlsTrack(pool, text, mediaUrl, outFile, onProgress) {
  const lines   = text.split(/\r?\n/);
  const mapLine = lines.find(l => /^#EXT-X-MAP:/i.test(l));
  const initUri = mapLine ? (parseAttrs(mapLine).URI || '') : '';
  const segs    = lines.map(l=>l.trim()).filter(l => l && !l.startsWith('#')).map(l => new URL(l, mediaUrl).href);
  if (!segs.length) return { ok:false, err:'empty playlist' };

  let init = Buffer.alloc(0);
  if (initUri) {
    try { init = await fetchBufRetry(new URL(initUri, mediaUrl).href); }
    catch (e) { return { ok:false, err:`init: ${e.message}` }; }
  }

  let tenc=null; try { tenc = init.length ? mp4.parseTenc(init) : null; } catch {}

  const out = fs.createWriteStream(outFile);
  try {
    if (init.length) await writeChunk(out, tenc?.protected ? mp4.patchInit(init) : init);

    // Stream with continuous concurrency (no batching stalls)
    const buffers = new Array(segs.length);
    let nextFetch = 0, nextWrite = 0, done = 0;
    const maxAhead = Math.max(CDM_CONC * 2, 16);
    let abortErr = null;

    async function fetcher() {
      while (true) {
        if (abortErr) return;
        const i = nextFetch++;
        if (i >= segs.length) return;
        while (i >= nextWrite + maxAhead) {
          if (abortErr) return;
          await sleep(20);
        }
        try {
          const raw = await fetchBufRetry(segs[i]);
          if (!tenc?.protected) { buffers[i] = raw; }
          else {
            const samples = mp4.parseSegment(raw, tenc);
            if (!samples.length) { buffers[i] = raw; }
            else {
              buffers[i] = await pool.use(async session => {
                const clear = await session.decrypt(mp4.buildRequest(tenc, samples, raw));
                let total = 0; for (const s of samples) total += s.size;
                if (clear.length !== total) throw new Error('CDM size mismatch');
                const patched = Buffer.from(raw);
                let o = 0;
                for (const s of samples) { clear.copy(patched, s.offset, o, o + s.size); o += s.size; }
                return patched;
              });
            }
          }
          done++;
          onProgress?.(Math.round(done / segs.length * 100));
        } catch (e) { abortErr = e; return; }
      }
    }

    async function writer() {
      for (let i = 0; i < segs.length; i++) {
        while (!buffers[i]) {
          if (abortErr) throw abortErr;
          await sleep(10);
        }
        await writeChunk(out, buffers[i]);
        buffers[i] = null;
        nextWrite = i + 1;
      }
    }

    await Promise.all([
      ...Array.from({ length: CDM_CONC }, () => fetcher()),
      writer()
    ]);

    await new Promise((r, j) => out.end(e => e ? j(e) : r()));
    return { ok:true };
  } catch (e) {
    try { out.destroy(); } catch {}
    return { ok:false, err:e.message };
  }
}

async function psshFromMpd(url) {
  const text = await fetchText(url);
  const b64 = /<cenc:pssh[^>]*>\s*([^<]+?)\s*<\/cenc:pssh>/i.exec(text)?.[1];
  if (!b64) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.length > 8 ? buf : null;
}

async function dlHlsTrack(mediaUrl, outFile, onProgress) {
  let text; try { text = await fetchText(mediaUrl); } catch (e) { return { ok:false, err:`playlist: ${e.message}` }; }
  const lines = text.split(/\r?\n/);
  const mapLine = lines.find(l => /^#EXT-X-MAP:/i.test(l));
  const initUri = mapLine ? (parseAttrs(mapLine).URI || '') : '';
  const segs = lines.map(l=>l.trim()).filter(l => l && !l.startsWith('#')).map(l => new URL(l, mediaUrl).href);
  if (!segs.length) return { ok:false, err:'empty playlist' };

  const out = fs.createWriteStream(outFile);
  try {
    if (initUri) {
      const initBuf = await fetchBufRetry(new URL(initUri, mediaUrl).href);
      await writeChunk(out, initBuf);
    }
    await fetchSegmentsStream(segs, out, HLS_CONC, (d,t) => onProgress?.(d, t));
    await new Promise((r, j) => out.end(e => e ? j(e) : r()));
    return { ok:true };
  } catch (e) {
    try { out.destroy(); } catch {}
    return { ok:false, err:e.message };
  }
}

function writeChunk(stream, buf) {
  return new Promise((res, rej) => {
    const onErr = e => { stream.off('error', onErr); rej(e); };
    stream.once('error', onErr);
    if (stream.write(buf)) { stream.off('error', onErr); res(); }
    else stream.once('drain', () => { stream.off('error', onErr); res(); });
  });
}

function muxTracks(video, audio, out) {
  return new Promise(resolve => {
    const args = ['-hide_banner','-loglevel','error','-nostdin','-y','-i',video];
    if (audio) args.push('-i', audio);
    args.push('-map', '0:v:0');
    if (audio) args.push('-map', '1:a:0?');
    args.push('-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', out);
    const p = spawn('ffmpeg', args, { stdio:['ignore','ignore','pipe'] });
    let err='';
    p.stderr.on('data', d => { err = (err + d).slice(-2000); });
    p.on('error', e => resolve({ ok:false, err:e.message }));
    p.on('close', code => resolve(code === 0 ? { ok:true } : { ok:false, err: err.trim().split('\n').slice(-2).join(' ') }));
  });
}

function verifyDecoded(file) {
  const r = spawnSync('ffmpeg', ['-v','error','-nostdin','-i',file,'-frames:v','3','-an','-f','null','-'], { encoding:'utf8', timeout:60_000 });
  const err = (r.stderr||'').trim();
  return {
    ok: !/error while decoding|Invalid NAL|decode_slice_header error|no frame decoded|Invalid data found/i.test(err) && r.status === 0,
    err
  };
}

function verifyVideo(file) {
  let size; try { size = fs.statSync(file).size; } catch { return { ok:false, reason:'missing' }; }
  if (size < MIN_VIDEO_BYTES) return { ok:false, reason:`too small (${size})` };
  if (!ffprobe()) {
    let head = '';
    try {
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(12);
      fs.readSync(fd, buf, 0, 12, 0);
      fs.closeSync(fd);
      head = buf.toString('latin1');
    } catch {}
    return { ok: /ftyp|moov/.test(head), reason:'size only' };
  }
  const r = spawnSync('ffprobe',
    ['-v','error','-show_entries','format=duration:stream=codec_type','-of','json',file],
    { encoding:'utf8', timeout:30_000 });
  if (r.status !== 0) return { ok:false, reason:'ffprobe rejected' };
  let j; try { j = JSON.parse(r.stdout||'{}'); } catch { return { ok:false, reason:'parse' }; }
  if (!(j.streams||[]).some(s => s.codec_type === 'video')) return { ok:false, reason:'no video stream' };
  const dur = parseFloat(j.format?.duration||'0');
  if (!(dur > 0.5)) return { ok:false, reason:`bad duration (${dur})` };
  return { ok:true };
}

// ─────────────────────────────────────────────────────────────────────
// KEYS / DRM
// ─────────────────────────────────────────────────────────────────────

function loadKeys() {
  for (const name of ['keys.json','keyfile.json']) {
    const f = path.join(process.cwd(), name);
    if (!fs.existsSync(f)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
      const out = {};
      for (const [k,v] of Object.entries(raw||{})) {
        const kid = normKid(k), key = normKid(v);
        if (kid && key) out[kid] = key;
      }
      if (Object.keys(out).length) { printLine(dim(`  keys: ${name} (${Object.keys(out).length})`)); return out; }
    } catch { printLine(yellow(`  ⚠ ${name} invalid JSON`)); }
  }
  return {};
}

function normKid(s)  { return String(s||'').toLowerCase().replace(/^0x/,'').replace(/[^0-9a-f]/g,''); }
function shortKid(k) { return k ? `${k.slice(0,8)}…` : 'unknown'; }

function writeDrmReport(outDir, state) {
  const rows=[];
  for (const [id,info] of Object.entries(state.lectures || {})) {
    if (info.status !== 'drm') continue;
    const kid = (/([0-9a-f]{32})/i.exec(info.reason||[])||[])[1];
    if (kid) rows.push(`${kid}  lecture ${id}`);
  }
  if (!rows.length) return;
  try {
    fs.writeFileSync(path.join(outDir, '_DRM_KEYS_NEEDED.txt'),
      ['# Widevine-encrypted lectures', '# Add KID:KEY to keys.json, then re-run.', '', ...rows].join('\n')+'\n');
  } catch {}
}

// ─────────────────────────────────────────────────────────────────────
// UTILITIES
// ─────────────────────────────────────────────────────────────────────

function buildChapters(items) {
  const chs=[]; let cur=null, ci=0, li=0;
  for (const it of items) {
    if (it._class === 'chapter') {
      ci++; li=0;
      cur = { id: it.id, title: it.title||`Chapter ${ci}`, index: ci, lectures: [] };
      chs.push(cur);
    } else if (['lecture','practice'].includes(it._class)) {
      if (!cur) { ci++; li=0; cur = { id: 0, title:'Introduction', index: ci, lectures: [] }; chs.push(cur); }
      li++;
      cur.lectures.push({
        id: it.id, title: it.title||`Lecture ${li}`, index: li,
        asset: it.asset||null, supplementary_assets: it.supplementary_assets||[]
      });
    }
  }
  return chs;
}

async function waitForRam(slot, prefix) {
  let warned = false;
  while (true) {
    const freeMB = Math.round(os.freemem()/1_048_576);
    if (freeMB >= RAM_FLOOR) break;
    if (!warned) { setWorkerStatus(slot, yellow(`${prefix} — ⏸ RAM low (${freeMB}/${RAM_FLOOR} MB)`)); warned = true; }
    await sleep(2000);
  }
}

let _netWaiting = false;
async function waitForNet() {
  while (!(await isOnline())) {
    if (!_netWaiting) { printLine(yellow('  ⚡ No internet — waiting…')); _netWaiting = true; }
    await sleep(5000);
  }
  if (_netWaiting) { printLine(green('  ✓ Back online')); _netWaiting = false; }
}

function isOnline() {
  return new Promise(r => {
    const q = https.get('https://www.udemy.com', { headers: { 'User-Agent': UA }, agent: httpsAgent }, res => { res.resume(); r(res.statusCode < 500); });
    q.on('error', () => r(false));
    q.setTimeout(5000, () => { q.destroy(); r(false); });
  });
}

function fileCached(p) { try { return fs.statSync(p).size > 0; } catch { return false; } }
function fileOK(p)     { try { return fs.statSync(p).size > MIN_VIDEO_BYTES; } catch { return false; } }
function san(s)        { return (s||'x').replace(/[<>":/\\|?*\x00-\x1f]/g,'').replace(/\s+/g,' ').trim().replace(/[. ]+$/g,'').slice(0,120); }
function pad(n)        { return String(n).padStart(2,'0'); }
function clip(s,n)     { s = String(s||'').replace(/\s+/g,' ').trim(); return s.length>n ? s.slice(0,n-1)+'…' : s; }
function sleep(ms)     { return new Promise(r => setTimeout(r, ms)); }
function attr(tag, name) { const m = new RegExp(`\\b${name}="([^"]*)"`, 'i').exec(tag); return m ? m[1] : ''; }
function parseAttrs(line) {
  const out={}, body = line.slice(line.indexOf(':')+1);
  for (const m of body.matchAll(/([A-Z0-9-]+)=("([^"]*)"|([^,]*))/gi))
    out[m[1].toUpperCase()] = m[3] !== undefined ? m[3] : m[4];
  return out;
}
function bar(pct) { const w=12, f=Math.round(w*Math.max(0,Math.min(100,pct))/100); return '█'.repeat(f)+'░'.repeat(w-f); }
function mb(b)    { return `${(b/1_048_576).toFixed(1)}MB`; }

module.exports = { downloadCourse, hlsDecryptDownload, hlsCdmDownload };