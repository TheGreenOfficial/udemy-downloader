// helpers/mp4.js — minimal fragmented-MP4 reader for Udemy's HLS streams.
//
// Udemy serves cbcs-encrypted fMP4: an init segment (ftyp+moov) followed by
// moof+mdat fragments.  We only need enough of ISO-BMFF to find each sample,
// its IV/subsample ranges, and to remove the "this track is encrypted" markers
// after the CDM has decrypted the sample bytes.

const fs = require('fs');

function u32(b, o) { return b.readUInt32BE(o); }
function i32(b, o) { return b.readInt32BE(o); }
function u64(b, o) { return Number(b.readBigUInt64BE(o)); }

function* boxes(buf, start = 0, end = buf.length) {
  let i = start;
  while (i + 8 <= end) {
    let size = u32(buf, i);
    let hdr = 8;
    if (size === 1) {
      if (i + 16 > end) break;
      size = u64(buf, i + 8);
      hdr = 16;
    } else if (size === 0) {
      size = end - i;
    }
    if (size < hdr || i + size > end) break;
    yield { type: buf.toString('latin1', i + 4, i + 8), start: i, payload: i + hdr, end: i + size, size };
    i += size;
  }
}

function findBox(buf, type, start = 0, end = buf.length) {
  for (const b of boxes(buf, start, end)) {
    if (b.type === type) return b;
    const r = findBox(buf, type, b.payload, b.end);
    if (r) return r;
  }
  return null;
}

// Sample entries (encv/enca) contain fixed fields before their child boxes,
// so a normal recursive walk cannot reach tenc.  Validate the size field and
// scan for the box type instead.
function findRawBox(buf, type) {
  let i = 0;
  while ((i = buf.indexOf(type, i, 'latin1')) !== -1) {
    if (i >= 4) {
      const size = u32(buf, i - 4);
      if (size >= 8 && i - 4 + size <= buf.length) {
        return { start: i - 4, payload: i + 4, end: i - 4 + size, size };
      }
    }
    i += 4;
  }
  return null;
}

function parseTenc(init) {
  const box = findRawBox(init, 'tenc');
  if (!box) throw new Error('tenc box not found');

  let o = box.payload;
  const version = init[o];
  o += 4;               // version + flags
  o += 1;               // reserved
  const pat = init[o]; o += 1;
  const isProtected = init[o]; o += 1;
  const ivSize = init[o]; o += 1;
  const kid = init.subarray(o, o + 16); o += 16;

  let constIv = null;
  if (version === 1 && isProtected && ivSize === 0) {
    const n = init[o]; o += 1;
    constIv = init.subarray(o, o + n);
  }

  return {
    crypt: pat >> 4,
    skip: pat & 0x0f,
    protected: isProtected,
    ivSize,
    kid,
    iv: constIv && constIv.length ? constIv : kid,
  };
}

function parseTfhd(buf, b) {
  const flags = u32(buf, b.payload) & 0xffffff;
  let o = b.payload + 4;
  const trackId = u32(buf, o); o += 4;
  let base = null;
  if (flags & 0x1) { base = u64(buf, o); o += 8; }
  if (flags & 0x2) o += 4;
  let defDur = 0, defSize = 0, defFlags = 0;
  if (flags & 0x8) { defDur = u32(buf, o); o += 4; }
  if (flags & 0x10) { defSize = u32(buf, o); o += 4; }
  if (flags & 0x20) { defFlags = u32(buf, o); o += 4; }
  return {
    trackId, base, defDur, defSize, defFlags,
    moofBase: !!(flags & 0x020000),
  };
}

function parseTrun(buf, b, tfhd) {
  const flags = u32(buf, b.payload) & 0xffffff;
  let o = b.payload + 4;
  const count = u32(buf, o); o += 4;
  let dataOffset = null;
  if (flags & 0x1) { dataOffset = i32(buf, o); o += 4; }
  if (flags & 0x4) o += 4; // first_sample_flags

  const samples = [];
  for (let i = 0; i < count; i++) {
    let dur = tfhd.defDur;
    if (flags & 0x100) { dur = u32(buf, o); o += 4; }
    let size = tfhd.defSize;
    if (flags & 0x200) { size = u32(buf, o); o += 4; }
    if (flags & 0x400) o += 4; // sample_flags
    let cto = 0;
    if (flags & 0x800) {
      cto = (buf[o] & 0x80) ? buf.readInt32BE(o) : u32(buf, o);
      o += 4;
    }
    samples.push({ size, dur, cto });
  }
  return { samples, dataOffset };
}

function parseSenc(buf, b, ivSize) {
  const flags = u32(buf, b.payload) & 0xffffff;
  let o = b.payload + 4;
  const count = u32(buf, o); o += 4;
  const out = [];
  for (let i = 0; i < count; i++) {
    let iv = null;
    if (ivSize) {
      iv = buf.subarray(o, o + ivSize);
      o += ivSize;
    }
    let subs = [];
    if (flags & 0x2) {
      const n = buf.readUInt16BE(o); o += 2;
      for (let j = 0; j < n; j++) {
        const clear = buf.readUInt16BE(o);
        const cipher = u32(buf, o + 2);
        o += 6;
        subs.push([clear, cipher]);
      }
    }
    out.push({ iv, subs });
  }
  return out;
}

// Replace the sample-entry fourcc and hide sinf in place.  Sizes stay the
// same, so no parent box needs rewriting.
function patchInit(init) {
  const out = Buffer.from(init);
  for (const type of ['encv', 'enca']) {
    let i = 0;
    while ((i = out.indexOf(type, i, 'latin1')) !== -1) {
      if (i >= 4) {
        const size = u32(out, i - 4);
        if (size >= 8 && i - 4 + size <= out.length) {
          out.write(type === 'encv' ? 'avc1' : 'mp4a', i, 'latin1');
        }
      }
      i += 4;
    }
  }
  let i = 0;
  while ((i = out.indexOf('sinf', i, 'latin1')) !== -1) {
    if (i >= 4) {
      const size = u32(out, i - 4);
      if (size >= 8 && i - 4 + size <= out.length) out.write('free', i, 'latin1');
    }
    i += 4;
  }
  return out;
}

// Returns [{ offset, size, iv, subs }] for every sample in the fragment.
function parseSegment(seg, tenc) {
  const samples = [];
  for (const moof of boxes(seg)) {
    if (moof.type !== 'moof') continue;
    for (const traf of boxes(seg, moof.payload, moof.end)) {
      if (traf.type !== 'traf') continue;
      const tfhdB = findBox(seg, 'tfhd', traf.payload, traf.end);
      const trunB = findBox(seg, 'trun', traf.payload, traf.end);
      if (!tfhdB || !trunB) continue;
      const tfhd = parseTfhd(seg, tfhdB);
      const trun = parseTrun(seg, trunB, tfhd);
      const sencB = findBox(seg, 'senc', traf.payload, traf.end);
      const senc = sencB ? parseSenc(seg, sencB, tenc.ivSize) : [];

      const base = tfhd.moofBase ? moof.start : (tfhd.base != null ? tfhd.base : moof.start);
      let pos = base + (trun.dataOffset != null ? trun.dataOffset : (moof.end + 8 - base));
      for (let i = 0; i < trun.samples.length; i++) {
        const s = trun.samples[i];
        const info = senc[i] || { iv: null, subs: [] };
        samples.push({
          offset: pos,
          size: s.size,
          iv: info.iv && info.iv.length ? info.iv : tenc.iv,
          subs: info.subs,
        });
        pos += s.size;
      }
    }
  }
  return samples;
}

function buildRequest(tenc, samples, seg) {
  const head = Buffer.alloc(12);
  head.writeUInt32BE(tenc.crypt, 0);
  head.writeUInt32BE(tenc.skip, 4);
  head.writeUInt32BE(samples.length, 8);

  const table = [head];
  const data = [];
  for (const s of samples) {
    const iv = s.iv || tenc.iv;
    const row = Buffer.alloc(16 + 1 + iv.length + 4 + s.subs.length * 8 + 4);
    tenc.kid.copy(row, 0);
    row[16] = iv.length;
    Buffer.from(iv).copy(row, 17);
    let o = 17 + iv.length;
    row.writeUInt32BE(s.subs.length, o); o += 4;
    for (const [clear, cipher] of s.subs) {
      row.writeUInt32BE(clear, o);
      row.writeUInt32BE(cipher, o + 4);
      o += 8;
    }
    row.writeUInt32BE(s.size, o);
    table.push(row);
    data.push(seg.subarray(s.offset, s.offset + s.size));
  }
  return Buffer.concat([...table, ...data]);
}

// Decrypt every sample in every fragment and return a clear fMP4 file.
async function decryptTrack(init, segments, session) {
  const tenc = parseTenc(init);
  if (!tenc.protected) return Buffer.concat([init, ...segments]);

  const out = [patchInit(init)];
  for (const seg of segments) {
    const samples = parseSegment(seg, tenc);
    if (!samples.length) { out.push(seg); continue; }

    const clear = await session.decrypt(buildRequest(tenc, samples, seg));
    let total = 0;
    for (const s of samples) total += s.size;
    if (clear.length !== total) {
      throw new Error(`CDM returned ${clear.length} bytes, expected ${total}`);
    }

    const patched = Buffer.from(seg);
    let o = 0;
    for (const s of samples) {
      clear.copy(patched, s.offset, o, o + s.size);
      o += s.size;
    }
    out.push(patched);
  }
  return Buffer.concat(out);
}

// Split a concatenated init+fragments file (handy for tests).
function splitConcat(buf) {
  const init = [];
  const segments = [];
  let cur = null;
  for (const b of boxes(buf)) {
    if (b.type === 'moof') {
      cur = [buf.subarray(b.start, b.end)];
      segments.push(cur);
    } else if (cur && b.type === 'mdat') {
      cur.push(buf.subarray(b.start, b.end));
      cur = null;
    } else if (!segments.length) {
      init.push(buf.subarray(b.start, b.end));
    }
  }
  return {
    init: Buffer.concat(init),
    segments: segments.map(parts => Buffer.concat(parts)),
  };
}

module.exports = {
  parseTenc,
  parseSegment,
  patchInit,
  decryptTrack,
  splitConcat,
  buildRequest,
  _internal: { boxes, findBox, findRawBox },
};
