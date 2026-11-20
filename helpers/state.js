const fs   = require('fs');
const path = require('path');
const DIR  = () => path.join(process.cwd(), '.udl_state');

function ensureDir() { try { const d = DIR(); if (!fs.existsSync(d)) fs.mkdirSync(d, {recursive:true}); } catch {} }
function stateFile(id) { ensureDir(); return path.join(DIR(), `${id}.json`); }

function loadState(courseId, outDir, courseTitle) {
  const f = stateFile(courseId);
  if (fs.existsSync(f)) {
    try {
      const s = JSON.parse(fs.readFileSync(f,'utf8'));
      if (String(s.courseId) === String(courseId)) {
        s.courseId = courseId;
        s.outDir = outDir;
        s.courseTitle = s.courseTitle || courseTitle;
        recount(s);
        saveState(s);
        return s;
      }
    } catch {}
  }
  return { courseId, courseTitle, outDir, startedAt:new Date().toISOString(), updatedAt:new Date().toISOString(),
           totalLectures:0, done:0, skipped:0, encrypted:0, failed:0, completed:false, lectures:{} };
}

function saveState(s) {
  s.updatedAt = new Date().toISOString();
  ensureDir();
  const f = stateFile(s.courseId);
  const data = JSON.stringify(s, null, 2);
  try { fs.writeFileSync(f, data); }
  catch { try { fs.writeFileSync(f, data); } catch {} } // OneDrive/AV can briefly lock the file
}

// Counts are always derived from the lecture map, never incremented blindly,
// so a retried lecture can move from "drm/fail" to "done" correctly.
function recount(s) {
  const all = Object.values(s.lectures || {});
  s.done      = all.filter(l => l.status === 'done').length;
  s.skipped   = all.filter(l => l.status === 'skip').length;
  s.encrypted = all.filter(l => l.status === 'drm').length;
  s.failed    = all.filter(l => l.status === 'fail').length;
}

function markLecture(state, lectureId, status, reason='', rel='', save=true) {
  const prev = state.lectures[lectureId] || {};
  state.lectures[lectureId] = {
    status, reason,
    rel: rel || prev.rel || '',
    at: new Date().toISOString(),
  };
  recount(state);
  if (save) saveState(state);
}

function markComplete(state) {
  state.completed = true; state.completedAt = new Date().toISOString();
  saveState(state);
  try { fs.unlinkSync(stateFile(state.courseId)); } catch {}
}

// Only finished lectures are skipped on resume.  A lecture also has to still
// exist on disk: if the user deletes downloads/ but keeps .udl_state/, the
// course is downloaded again instead of being silently marked as complete.
function isLectureDone(state, id, outDir) {
  const info = state.lectures[id];
  if (info?.status !== 'done') return false;
  // Legacy state files did not record the file path. Re-check them once
  // instead of trusting a "done" flag whose file may have been deleted.
  if (!info.rel) return false;
  try { return fs.statSync(path.join(outDir, info.rel)).size > 0; } catch { return false; }
}

function listIncomplete() {
  ensureDir();
  const dir = DIR();
  return fs.readdirSync(dir).filter(f=>f.endsWith('.json')).map(f=>{
    try {
      const s = JSON.parse(fs.readFileSync(path.join(dir,f),'utf8'));
      if (!s.completed) { recount(s); return s; }
    } catch {}
    return null;
  }).filter(Boolean);
}

module.exports = { loadState, saveState, markLecture, markComplete, isLectureDone, listIncomplete };
