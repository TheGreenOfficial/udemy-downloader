// helpers/widevine.js — optional Widevine CDM support.
//
// A CDM device file (device.wvd) is required.  It is NOT included: it is the
// private key + client id of a Widevine L3 device (normally extracted from an
// Android device/emulator that belongs to the user).  With that file, the
// tool can request a license from Udemy for the user's own account and get
// the content key, exactly like the browser's CDM does.
//
// Everything here is optional: without a CDM (or keys.json) encrypted lectures
// are still skipped instantly and non-DRM lectures download normally.

const fs     = require('fs');
const path   = require('path');
const https  = require('https');
const http   = require('http');
const { spawnSync } = require('child_process');

const ROOT   = path.resolve(__dirname, '..');
const WV_DIR = path.join(ROOT, '.wv');
const BIN    = path.join(WV_DIR, 'bin');
const IS_WIN = process.platform === 'win32';

let _py = null;
let _mp4decrypt = null;

// ───────────────────────────── locating files ─────────────────────────────

function firstExisting(list) {
  for (const p of list) {
    try { if (p && fs.statSync(p).isFile()) return p; } catch {}
  }
  return null;
}

function findWvd() {
  const env = process.env.UDL_WVD;
  return firstExisting([
    env,
    path.join(process.cwd(), 'device.wvd'),
    path.join(ROOT, 'device.wvd'),
    path.join(ROOT, 'cdm', 'device.wvd'),
    path.join(ROOT, 'widevine', 'device.wvd'),
    path.join(process.cwd(), 'cdm', 'device.wvd'),
  ]);
}

// KeyDive and similar extractors can also output just the two halves:
// a client ID blob and an RSA private key.  Accept those too.
function findKeyPair() {
  const dirs = [
    process.cwd(),
    ROOT,
    path.join(ROOT, 'cdm'),
    path.join(ROOT, 'widevine'),
    path.join(process.cwd(), 'cdm'),
  ];

  const pair = (a, b) => {
    for (const d of dirs) {
      const clientId = firstExisting([
        process.env.UDL_CLIENT_ID && path.join(process.env.UDL_CLIENT_ID),
        path.join(d, a),
      ]);
      const privateKey = firstExisting([
        process.env.UDL_PRIVATE_KEY && path.join(process.env.UDL_PRIVATE_KEY),
        path.join(d, b),
      ]);
      if (clientId && privateKey) return { clientId, privateKey };
    }
    return null;
  };

  return pair('client_id.bin', 'private_key.pem')
      || pair('device_client_id_blob', 'device_private_key')
      || null;
}

// Returns the first usable CDM source, or null.
function findDevice() {
  const wvd = findWvd();
  if (wvd) return { wvd };
  const pair = findKeyPair();
  if (pair) return pair;
  return null;
}

function describeDevice(dev) {
  if (!dev) return '';
  return dev.wvd ? path.basename(dev.wvd) : `${path.basename(dev.clientId)} + ${path.basename(dev.privateKey)}`;
}

function venvPython() {
  return IS_WIN
    ? path.join(WV_DIR, 'Scripts', 'python.exe')
    : path.join(WV_DIR, 'bin', 'python3');
}

function basePython() {
  for (const p of [process.env.UDL_PYTHON, 'python3', 'python']) {
    if (!p) continue;
    const r = spawnSync(p, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
    if (r.status === 0) return p;
  }
  return null;
}

function pythonHasDeps(py) {
  const r = spawnSync(py, ['-c', 'import pywidevine, curl_cffi'], { stdio: 'ignore' });
  return r.status === 0;
}

// Creates .wv and installs pywidevine + curl_cffi on first use.
function ensurePython(log = () => {}) {
  if (_py) return _py;

  const candidates = [process.env.UDL_PYTHON, venvPython(), 'python3', 'python'].filter(Boolean);
  for (const py of candidates) {
    if (pythonHasDeps(py)) { _py = py; return py; }
  }

  const base = basePython();
  if (!base) throw new Error('Python 3 not found. Install Python, then run again.');

  log('setting up Python Widevine helper (one time)…');
  if (!fs.existsSync(venvPython())) {
    const r = spawnSync(base, ['-m', 'venv', WV_DIR], { encoding: 'utf8', timeout: 120_000 });
    if (r.status !== 0) {
      throw new Error(`could not create ${WV_DIR}: ${(r.stderr || '').trim().split('\n').pop()}`);
    }
  }

  const py = venvPython();
  log('installing pywidevine + curl_cffi…');
  const pip = spawnSync(py, ['-m', 'pip', 'install', '--quiet', 'pywidevine', 'curl_cffi'], {
    encoding: 'utf8', timeout: 600_000,
  });
  if (pip.status !== 0) {
    throw new Error(`pip install failed: ${(pip.stderr || '').trim().split('\n').slice(-2).join(' ')}`);
  }
  if (!pythonHasDeps(py)) throw new Error('pywidevine/curl_cffi installed but cannot be imported');
  _py = py;
  return py;
}

// ───────────────────────────── mp4decrypt ─────────────────────────────

const BENTO = {
  linux:  'https://www.bok.net/Bento4/binaries/Bento4-SDK-1-6-0-641.x86_64-unknown-linux.zip',
  win32:  'https://www.bok.net/Bento4/binaries/Bento4-SDK-1-6-0-641.x86_64-microsoft-win32.zip',
  darwin: 'https://www.bok.net/Bento4/binaries/Bento4-SDK-1-6-0-641.universal-apple-macosx.zip',
};

function findMp4decrypt() {
  if (_mp4decrypt) return _mp4decrypt;
  const name = IS_WIN ? 'mp4decrypt.exe' : 'mp4decrypt';
  const local = path.join(BIN, name);
  const candidates = [process.env.UDL_MP4DECRYPT, local, name];
  for (const p of candidates) {
    if (!p) continue;
    if (p === name) {
      const r = spawnSync(name, [], { stdio: 'ignore' });
      if (r.error?.code !== 'ENOENT') { _mp4decrypt = name; return name; }
      continue;
    }
    try { if (fs.statSync(p).isFile()) { _mp4decrypt = p; return p; } } catch {}
  }
  return null;
}

function httpDownload(url, dest, hops = 0) {
  return new Promise((resolve, reject) => {
    if (hops > 6) return reject(new Error('too many redirects'));
    const req = (url.startsWith('https') ? https : http).get(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
    }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        return resolve(httpDownload(new URL(res.headers.location, url).href, dest, hops + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      const out = fs.createWriteStream(dest);
      res.pipe(out);
      out.on('finish', () => out.close(() => resolve()));
      out.on('error', reject);
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(120_000, () => { req.destroy(); reject(new Error('timeout')); });
  });
}

function extractZip(zip, dir) {
  fs.mkdirSync(dir, { recursive: true });
  let r = spawnSync('unzip', ['-o', '-q', zip, '-d', dir], { encoding: 'utf8' });
  if (r.status === 0) return true;
  // Windows 10+ ships tar, which also handles zip files.
  r = spawnSync('tar', ['-xf', zip, '-C', dir], { encoding: 'utf8' });
  return r.status === 0;
}

function findFileRecursive(dir, name) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name === name) return p;
    if (e.isDirectory()) {
      const found = findFileRecursive(p, name);
      if (found) return found;
    }
  }
  return null;
}

async function ensureDecryptor(log = () => {}) {
  const found = findMp4decrypt();
  if (found) return found;

  const url = BENTO[process.platform] || BENTO.linux;
  fs.mkdirSync(BIN, { recursive: true });
  const zip = path.join(WV_DIR, 'bento4.zip');
  log('downloading mp4decrypt (one time)…');
  await httpDownload(url, zip);
  const tmp = path.join(WV_DIR, 'bento');
  if (!extractZip(zip, tmp)) throw new Error('could not extract Bento4 zip (install unzip or tar)');
  const name = IS_WIN ? 'mp4decrypt.exe' : 'mp4decrypt';
  const src = findFileRecursive(tmp, name);
  if (!src) throw new Error('mp4decrypt not found inside Bento4 archive');
  const dst = path.join(BIN, name);
  fs.copyFileSync(src, dst);
  try { fs.chmodSync(dst, 0o755); } catch {}
  try { fs.unlinkSync(zip); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  _mp4decrypt = dst;
  return dst;
}

// ───────────────────────────── license / keys ─────────────────────────────

function getKeys({ wvd, clientId, privateKey, mpdUrl, licenseUrl, cookie, impersonate, log = () => {} }) {
  return new Promise((resolve, reject) => {
    let py;
    try { py = ensurePython(log); } catch (e) { return reject(e); }

    const { spawn } = require('child_process');
    const child = spawn(py, [path.join(__dirname, 'wv_keys.py')], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} reject(new Error('license request timed out')); }, 120_000);

    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      const line = out.trim().split('\n').filter(Boolean).pop() || '';
      let j;
      try { j = JSON.parse(line); } catch {}
      if (!j) {
        return reject(new Error((err || out || `helper exited ${code}`).trim().split('\n').slice(-2).join(' ')));
      }
      if (!j.ok) return reject(new Error(j.error || 'license failed'));
      resolve(j);
    });

    child.stdin.end(JSON.stringify({
      wvd, clientId, privateKey, mpdUrl, licenseUrl, cookie,
      impersonate: impersonate || 'chrome120',
    }));
  });
}

function decrypt(input, output, kid, key) {
  const bin = findMp4decrypt();
  if (!bin) throw new Error('mp4decrypt not available');
  const r = spawnSync(bin, ['--key', `${kid}:${key}`, input, output], {
    encoding: 'utf8', timeout: 600_000,
  });
  if (r.status !== 0) {
    throw new Error(`mp4decrypt failed: ${(r.stderr || r.stdout || '').trim().split('\n').slice(-2).join(' ')}`);
  }
  return true;
}

module.exports = {
  findWvd,
  findKeyPair,
  findDevice,
  describeDevice,
  ensurePython,
  ensureDecryptor,
  getKeys,
  decrypt,
  hasDecryptor: () => !!findMp4decrypt(),
};
