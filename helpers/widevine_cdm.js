// helpers/widevine_cdm.js — Widevine decryption through Chrome's CDM.
//
// Udemy's DRM player uses Widevine L3.  A browser CDM will not hand out the
// content key, but it *will* decrypt sample data for a license the account is
// entitled to.  This module drives the Linux build of Chrome's
// libwidevinecdm.so through the public Chromium CDM interface:
//
//   PSSH ──► CDM challenge ──► Udemy license ──► CDM session ──► samples
//
// No keys are extracted and nothing is decrypted outside the CDM.  The Linux
// CDM does not carry the Windows VMP check that rejects Udemy licenses, which
// is why this path works where the Edge/Chrome DLL cannot.
//
// The helper (helpers/cdm/wvcdm.cc) is compiled on first use.  If Chrome is
// not installed, its CDM is extracted once from Google's .deb into the user
// cache (~/.cache/udl, override with UDL_CACHE).  Linux x64 only.

const fs    = require('fs');
const os    = require('os');
const path  = require('path');
const https = require('https');
const http  = require('http');
const { spawn, spawnSync } = require('child_process');

const ROOT       = path.resolve(__dirname, '..');
const CACHE_DIR  = process.env.UDL_CACHE || path.join(os.homedir(), '.cache', 'udl');
const CDM_DIR    = path.join(CACHE_DIR, 'cdm');
const BIN_DIR    = path.join(CACHE_DIR, 'bin');
const SO_NAME    = 'libwidevinecdm.so';
const HELPER_SRC = path.join(__dirname, 'cdm', 'wvcdm.cc');
const HELPER_BIN = path.join(BIN_DIR, 'wvcdm');

// The JWT in Udemy's license URL embeds this exact UA; any other value gets 401.
const LICENSE_UA = 'okhttp/4.9.2 UdemyAndroid 9.7.0(515) (phone)';

const SO_PATHS = [
  process.env.UDL_CDM_SO,
  path.join(CACHE_DIR, 'cdm', SO_NAME),
  path.join(ROOT, '.wv', 'cdm', SO_NAME),
  // Chrome / Chromium / Edge / Brave on Linux
  '/opt/google/chrome/WidevineCdm/_platform_specific/linux_x64/libwidevinecdm.so',
  '/opt/google/chrome-beta/WidevineCdm/_platform_specific/linux_x64/libwidevinecdm.so',
  '/opt/google/chrome-unstable/WidevineCdm/_platform_specific/linux_x64/libwidevinecdm.so',
  '/usr/lib/chromium/WidevineCdm/_platform_specific/linux_x64/libwidevinecdm.so',
  '/usr/lib/chromium-browser/WidevineCdm/_platform_specific/linux_x64/libwidevinecdm.so',
  '/usr/lib64/chromium/WidevineCdm/_platform_specific/linux_x64/libwidevinecdm.so',
  '/opt/microsoft/msedge/WidevineCdm/_platform_specific/linux_x64/libwidevinecdm.so',
  '/opt/brave.com/brave/WidevineCdm/_platform_specific/linux_x64/libwidevinecdm.so',
  path.join(os.homedir(), '.config/google-chrome/WidevineCdm/_platform_specific/linux_x64/libwidevinecdm.so'),
];

let _ready = null;

// ───────────────────────────── discovery ─────────────────────────────

function isElf(file) {
  try {
    if (fs.statSync(file).size < 1_000_000) return false;
    const fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(4);
    fs.readSync(fd, b, 0, 4, 0);
    fs.closeSync(fd);
    return b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46;
  } catch { return false; }
}

function findSo() {
  for (const p of SO_PATHS) if (p && isElf(p)) return p;
  return null;
}

function findCompiler() {
  for (const c of [process.env.CXX, 'g++', 'c++', 'clang++']) {
    if (!c) continue;
    const r = spawnSync(c, ['--version'], { stdio: 'ignore' });
    if (r.status === 0) return c;
  }
  return null;
}

// Can this machine use the Chrome-CDM path?  Does not download anything.
function available() {
  if (process.platform !== 'linux') {
    return { ok: false, reason: 'Chrome CDM decryption needs Linux (WSL is fine)' };
  }
  if (!findCompiler()) {
    return { ok: false, reason: 'needs g++ to build the CDM bridge (apt install g++)' };
  }
  if (findSo()) return { ok: true, reason: 'Chrome CDM found' };
  if (process.arch !== 'x64') {
    return { ok: false, reason: `no automatic Chrome CDM download for ${process.arch}` };
  }
  return { ok: true, reason: 'Chrome CDM will be set up on first DRM lecture' };
}

// ───────────────────────────── network ─────────────────────────────

function downloadFile(url, dest, onProgress, hops = 0) {
  if (hops > 6) return Promise.reject(new Error('too many redirects'));
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('https') ? https : http).get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 '
                    + '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': '*/*',
      },
    }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        return resolve(downloadFile(new URL(res.headers.location, url).href, dest, onProgress, hops + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const total = parseInt(res.headers['content-length'] || '0', 10);
      const out = fs.createWriteStream(dest);
      let bytes = 0, last = 0, done = false;
      res.on('data', c => {
        bytes += c.length;
        const now = Date.now();
        if (now - last > 400) { last = now; onProgress?.(bytes, total); }
      });
      res.pipe(out);
      out.on('finish', () => { if (!done) { done = true; resolve(bytes); } });
      out.on('error', e => { if (!done) { done = true; reject(e); } });
      res.on('error', e => { if (!done) { done = true; reject(e); } });
    });
    req.on('error', reject);
    req.setTimeout(120_000, () => { req.destroy(); reject(new Error('download timeout')); });
  });
}

function postLicense(url, body, cookie, hops = 0) {
  if (hops > 6) return Promise.reject(new Error('too many redirects'));
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Accept': '*/*',
        'Origin': 'https://www.udemy.com',
        'Referer': 'https://www.udemy.com/',
        'User-Agent': LICENSE_UA,
        'Cookie': cookie,
        'Content-Length': body.length,
      },
    }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        return resolve(postLicense(new URL(res.headers.location, url).href, body, cookie, hops + 1));
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const b = Buffer.concat(chunks);
        if (res.statusCode !== 200) {
          let msg = b.toString().slice(0, 160);
          try { msg = JSON.parse(b.toString()).errormsg || msg; } catch {}
          return reject(new Error(`license HTTP ${res.statusCode}: ${msg}`));
        }
        resolve(b);
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(60_000, () => { req.destroy(); reject(new Error('license timeout')); });
    req.end(body);
  });
}

// ───────────────────────────── one-time setup ─────────────────────────────

function findFileRecursive(dir, name) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name === name) return p;
    if (e.isDirectory()) {
      const r = findFileRecursive(p, name);
      if (r) return r;
    }
  }
  return null;
}

async function ensureSo(log = () => {}) {
  const found = findSo();
  if (found) return found;

  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw new Error('Chrome CDM download is only available on Linux x64');
  }

  fs.mkdirSync(CDM_DIR, { recursive: true });
  const deb = path.join(CACHE_DIR, 'chrome.deb');
  const tmp = path.join(CACHE_DIR, 'chrome-extract');
  const url = 'https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb';

  try {
    log('Downloading Chrome CDM (one time, ~141 MB)…');
    await downloadFile(url, deb, (bytes, total) => {
      if (!total) return log(`Chrome CDM  ${(bytes / 1048576).toFixed(0)} MB`);
      log(`Chrome CDM  ${Math.round(bytes / total * 100)}%  (${(bytes / 1048576).toFixed(0)}/${(total / 1048576).toFixed(0)} MB)`);
    });

    log('Extracting Chrome CDM…');
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });

    let ok = false;
    const dpkg = spawnSync('dpkg-deb', ['-x', deb, tmp], { stdio: 'ignore' });
    if (dpkg.status === 0) ok = true;

    if (!ok) {
      // Minimal systems without dpkg-deb: ar + tar by hand.
      const cwd = process.cwd();
      try {
        process.chdir(tmp);
        const ar = spawnSync('ar', ['x', deb], { stdio: 'ignore' });
        if (ar.status !== 0) throw new Error('ar failed');
        const data = fs.readdirSync(tmp).find(n => n.startsWith('data.tar'));
        if (!data) throw new Error('data.tar missing');
        const tar = spawnSync('tar', ['-xf', data], { stdio: 'ignore' });
        if (tar.status !== 0) throw new Error('tar failed');
        fs.rmSync(path.join(tmp, data), { force: true });
        ok = true;
      } finally {
        process.chdir(cwd);
      }
    }
    if (!ok) throw new Error('could not unpack the Chrome package');

    const so = findFileRecursive(tmp, SO_NAME);
    if (!so) throw new Error('Chrome package did not contain the Widevine CDM');

    fs.copyFileSync(so, path.join(CDM_DIR, SO_NAME));
    if (!isElf(path.join(CDM_DIR, SO_NAME))) throw new Error('extracted CDM is not a Linux library');
    return path.join(CDM_DIR, SO_NAME);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(deb, { force: true });
  }
}

function ensureHelper(log = () => {}) {
  fs.mkdirSync(BIN_DIR, { recursive: true });
  let fresh = false;
  try {
    const src = fs.statSync(HELPER_SRC).mtimeMs;
    const bin = fs.statSync(HELPER_BIN);
    fresh = bin.isFile() && bin.mtimeMs >= src && bin.size > 10_000;
  } catch {}

  if (!fresh) {
    const cc = findCompiler();
    if (!cc) throw new Error('g++ not found — install it (apt install g++)');
    log('Building CDM bridge…');
    const r = spawnSync(cc, ['-std=c++17', '-O2', '-o', HELPER_BIN, HELPER_SRC, '-ldl'], {
      cwd: path.dirname(HELPER_SRC),
      encoding: 'utf8',
      timeout: 180_000,
    });
    if (r.status !== 0) {
      fs.rmSync(HELPER_BIN, { force: true });
      throw new Error(`CDM bridge build failed: ${(r.stderr || r.error?.message || '').split('\n')[0]}`);
    }
  }
  return HELPER_BIN;
}

function prepare(log = () => {}) {
  if (_ready) return _ready;
  _ready = (async () => {
    const so = await ensureSo(log);
    const helper = ensureHelper(log);
    return { so, helper };
  })().catch(e => { _ready = null; throw e; });
  return _ready;
}

// ───────────────────────────── CDM session ─────────────────────────────

function frame(type, payload) {
  const h = Buffer.alloc(5);
  h[0] = type.charCodeAt(0);
  h.writeUInt32BE(payload ? payload.length : 0, 1);
  return payload ? Buffer.concat([h, payload]) : h;
}

function normalizeCookie(raw) {
  if (!raw) return '';
  return String(raw).split(/;\s*/).map(part => {
    const i = part.indexOf('=');
    if (i < 0) return part;
    const name = part.slice(0, i);
    let value = part.slice(i + 1);
    if (value.length > 1 && value[0] === '"' && value[value.length - 1] === '"') {
      value = value.slice(1, -1);
    }
    return `${name}=${value}`;
  }).join('; ');
}

class CdmSession {
  constructor(child, stderrRef) {
    this.child = child;
    this._stderr = stderrRef;
    this._pending = [];
    this._buf = Buffer.alloc(0);
    this._closed = false;
    this._error = null;

    child.stdout.on('data', d => this._onData(d));
    child.stdout.on('error', e => this._fail(e));
    child.stderr.on('data', d => { stderrRef.text += d.toString(); });
    child.on('error', e => this._fail(e));
    child.on('close', code => {
      if (this._closed) return;
      this._closed = true;
      const tail = stderrRef.text.trim().split('\n').slice(-1)[0] || `CDM helper exited (${code})`;
      this._fail(new Error(tail));
    });
  }

  _onData(d) {
    this._buf = Buffer.concat([this._buf, d]);
    for (;;) {
      if (this._buf.length < 5) return;
      const type = String.fromCharCode(this._buf[0]);
      const len = this._buf.readUInt32BE(1);
      if (this._buf.length < 5 + len) return;
      const payload = this._buf.subarray(5, 5 + len);
      this._buf = this._buf.subarray(5 + len);
      const p = this._pending.shift();
      if (!p) continue;
      if (type === 'E') p.reject(new Error(payload.toString() || 'CDM error'));
      else p.resolve(payload);
    }
  }

  _fail(err) {
    this._error = err;
    while (this._pending.length) this._pending.shift().reject(err);
  }

  request(type, payload) {
    if (this._error) return Promise.reject(this._error);
    if (this._closed) return Promise.reject(new Error('CDM session closed'));
    return new Promise((resolve, reject) => {
      this._pending.push({ resolve, reject });
      this.child.stdin.write(frame(type, payload), err => { if (err) reject(err); });
    });
  }

  decrypt(request) { return this.request('S', request); }

  close() {
    try {
      if (!this._closed) this.child.stdin.write(frame('Q'));
    } catch {}
    setTimeout(() => { try { this.child.kill(); } catch {} }, 200).unref?.();
    this._closed = true;
  }
}

async function startSession({ pssh, licenseUrl, cookie, log = () => {} }) {
  if (!pssh || !pssh.length) throw new Error('missing Widevine PSSH');
  if (!licenseUrl) throw new Error('missing license URL');

  const { so, helper } = await prepare(log);

  const stderrRef = { text: '' };
  const child = spawn(helper, [so], { stdio: ['pipe', 'pipe', 'pipe'] });
  const session = new CdmSession(child, stderrRef);

  // The helper initialises the CDM before reading commands; wait for READY.
  await new Promise((resolve, reject) => {
    let settled = false;
    const check = () => {
      if (settled) return;
      if (stderrRef.text.includes('READY')) { settled = true; cleanup(); resolve(); }
    };
    const onClose = code => {
      if (settled) return;
      settled = true; cleanup();
      reject(new Error(stderrRef.text.trim().split('\n').slice(-1)[0] || `CDM failed to start (${code})`));
    };
    const timer = setInterval(check, 25);
    const to = setTimeout(() => {
      if (settled) return;
      settled = true; cleanup();
      reject(new Error('CDM start timed out'));
    }, 20_000);
    const cleanup = () => {
      clearInterval(timer); clearTimeout(to);
      child.stderr.off('data', check);
      child.off('close', onClose);
    };
    child.stderr.on('data', check);
    child.on('close', onClose);
    check();
  });

  try {
    const challenge = await session.request('C', pssh);
    const license = await postLicense(licenseUrl, challenge, normalizeCookie(cookie));
    await session.request('U', license);
    return session;
  } catch (e) {
    session.close();
    throw e;
  }
}

// A small pool of CDM sessions.  Chrome's CDM gets slower after ~30 decrypt
// requests in one session, so several sessions also keep long lectures quick.
class CdmPool {
  constructor(sessions) {
    this.free = [...sessions];
    this.waiters = [];
    this.closed = false;
  }

  async use(fn) {
    if (this.closed) throw new Error('CDM pool closed');
    const session = this.free.length
      ? this.free.pop()
      : await new Promise(resolve => this.waiters.push(resolve));
    if (!session) throw new Error('CDM pool closed');
    try {
      return await fn(session);
    } finally {
      const next = this.waiters.shift();
      if (next) next(session);
      else if (!this.closed) this.free.push(session);
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const s of this.free) s.close();
    this.free = [];
    while (this.waiters.length) this.waiters.shift()(null);
  }
}

async function startPool({ pssh, licenseUrl, cookie, count = 8, log = () => {} }) {
  const n = Math.max(1, Math.min(16, count | 0));
  // The first session must work; extra workers are best-effort so a license
  // rate limit degrades speed instead of disabling decryption.
  const sessions = [await startSession({ pssh, licenseUrl, cookie, log })];
  if (n > 1) {
    const rest = await Promise.allSettled(
      Array.from({ length: n - 1 }, () => startSession({ pssh, licenseUrl, cookie, log })));
    for (const r of rest) if (r.status === 'fulfilled') sessions.push(r.value);
  }
  return new CdmPool(sessions);
}

// Extract the Widevine PSSH from an HLS media playlist's EXT-X-KEY data URI.
function psshFromPlaylist(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!/^#EXT-X-KEY:/i.test(line)) continue;
    const fmt = /\bKEYFORMAT="([^"]*)"/i.exec(line)?.[1] || '';
    if (!/edef8ba9-79d6-4ace-a3c8-27dcd51d21ed/i.test(fmt)) continue;
    const uri = /\bURI="([^"]*)"/i.exec(line)?.[1] || '';
    const b64 = /^data:[^,]*,(.*)$/is.exec(uri)?.[1];
    if (!b64) continue;
    try {
      const buf = Buffer.from(b64, 'base64');
      if (buf.length > 8 && buf.toString('latin1', 4, 8) === 'pssh') return buf;
    } catch {}
  }
  return null;
}

function kidFromPlaylist(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!/^#EXT-X-KEY:/i.test(line)) continue;
    const m = /\bKEYID=0x([0-9a-f]{32})/i.exec(line) || /\bKEYID=0x([0-9a-f]{32})/i.exec(line);
    if (m) return m[1].toLowerCase();
  }
  return '';
}

module.exports = {
  available,
  prepare,
  startSession,
  startPool,
  psshFromPlaylist,
  kidFromPlaylist,
  normalizeCookie,
  _internal: { findSo, ensureSo, ensureHelper, findCompiler, isElf },
};
