#!/usr/bin/env node
// UDL — Udemy Downloader v4.4

const fs   = require('fs');
const path = require('path');
const { UdemyClient }    = require('./helpers/client');
const { prompt, cyan, green, yellow, red, dim, bold, magenta } = require('./helpers/ui');
const { downloadCourse } = require('./helpers/downloader');
const { listIncomplete } = require('./helpers/state');

const COOKIE_FILE = path.join(process.cwd(), 'cookie.txt');

async function main() {
  console.clear();
  banner();

  process.on('SIGINT', () => {
    console.log(yellow('\n\n  Stopped. Progress is saved — choose option 4 to resume.\n'));
    process.exit(0);
  });

  if (!fs.existsSync(COOKIE_FILE)) {
    console.log(yellow('\n  cookie.txt not found.\n'));
    console.log(dim('  1. Install "Cookie Editor" extension'));
    console.log(dim('  2. Go to udemy.com while logged in'));
    console.log(dim('  3. Cookie Editor → Export → Export as JSON'));
    console.log(dim('  4. Save as cookie.txt in this folder\n'));
    process.exit(0);
  }

  let cookies;
  try { cookies = JSON.parse(fs.readFileSync(COOKIE_FILE,'utf8').trim()); if(!Array.isArray(cookies))throw 0; }
  catch { console.log(red('\n  cookie.txt is not valid JSON.\n')); process.exit(1); }

  const tokenC  = cookies.find(c=>c.name==='access_token');
  const clientC = cookies.find(c=>c.name==='client_id');
  const csrfC   = cookies.find(c=>c.name==='csrftoken');

  if (!tokenC) { console.log(red('\n  No access_token in cookie.txt — log out/in and re-export.\n')); process.exit(1); }

  if (tokenC.expirationDate) {
    const days = Math.round((tokenC.expirationDate*1000 - Date.now()) / 86400000);
    if (days < 0)  { console.log(red('\n  ⚠  Cookies EXPIRED — re-export cookie.txt.\n')); process.exit(1); }
    if (days < 3)  console.log(yellow(`\n  ⚠  Cookies expire in ${days} day(s) — re-export soon.\n`));
  }

  const token  = tokenC.value.replace(/^"|"$/g,'');
  const client = new UdemyClient(token, clientC?.value, csrfC?.value, cookies);

  console.log(cyan('\n  cookie.txt found'));
  process.stdout.write(dim('  Verifying account...    '));
  let me;
  try { me = await client.getMe(); }
  catch(e) {
    process.stdout.write('\n');
    console.log(red(`  ✗ ${e.message.includes('401')||e.message.includes('403') ? 'Cookies expired — re-export cookie.txt' : e.message}\n`));
    process.exit(1);
  }
  console.log(green('OK'));
  console.log(green(`  Logged in as: ${me.display_name} (${me.email})\n`));

  while (true) await mainMenu(client);
}

async function mainMenu(client) {
  const incomplete = listIncomplete();
  console.log(bold(cyan('  ┌──────────────────────────────────┐')));
  console.log(bold(cyan('  │      Udemy Downloader (UDL)      │')));
  console.log(bold(cyan('  └──────────────────────────────────┘')));
  console.log(dim('\n  What do you want to do?\n'));
  console.log('  1) Download from My Lists');
  console.log('  2) Download a course by URL');
  console.log('  3) Browse all my courses');
  console.log(incomplete.length ? yellow(`  4) Resume interrupted downloads  (${incomplete.length} pending)`) : dim('  4) Resume interrupted downloads'));
  console.log('  5) Exit\n');
  const c = (await prompt('  Enter choice [1-5]: ')).trim();
  console.log();
  if      (c==='1') await menuMyLists(client);
  else if (c==='2') await menuByUrl(client);
  else if (c==='3') await menuBrowse(client);
  else if (c==='4') await menuResume(client, incomplete);
  else if (c==='5') { console.log(dim('  Bye!\n')); process.exit(0); }
  else console.log(yellow('  Invalid choice.\n'));
}

async function menuMyLists(client) {
  process.stdout.write(dim('  Fetching your lists... '));
  let lists;
  try { lists = await client.getMyLists(); }
  catch(e) { console.log(red(`\n  Failed: ${e.message}\n`)); return; }
  console.log(green(`OK (${lists.length} lists)\n`));
  if (!lists.length) { console.log(yellow('  No lists found.\n')); return; }

  lists.forEach((l,i)=>console.log(`  ${i+1}) ${l.title}  ${dim(`(${l.courses_count} courses)`)}`));
  console.log();

  const raw = (await prompt('  Pick list(s) (e.g. 1 or 1,2 or "all"): ')).trim().toLowerCase();
  let idxs = raw==='all' ? lists.map((_,i)=>i)
    : raw.split(/[, ]+/).map(x=>parseInt(x,10)-1).filter(i=>!isNaN(i)&&i>=0&&i<lists.length);
  if (!idxs.length) { console.log(yellow('  No valid selection.\n')); return; }

  const loaded = [];
  for (const i of idxs) {
    process.stdout.write(dim(`  Loading "${lists[i].title}"... `));
    try {
      const cs = await client.getListCourses(lists[i]);
      console.log(green(`${cs.length} courses`));
      loaded.push({list:lists[i], courses:cs});
    } catch(e) { console.log(red(`Failed: ${e.message}`)); }
  }
  if (!loaded.length) return;

  console.log();
  let total=0;
  for (const {list,courses} of loaded) {
    console.log(cyan(`  ${list.title} (${courses.length}):`));
    courses.forEach((c,i)=>console.log(dim(`    ${String(i+1).padStart(3)}. ${c.title}`)));
    total+=courses.length;
  }
  console.log();

  const confirm = (await prompt(`  Download all ${total} courses? [Y/n]: `)).trim().toLowerCase();
  if (confirm==='n') { console.log(dim('  Cancelled.\n')); return; }

  let folderChoice = '1';
  if (loaded.length > 1) {
    console.log(dim('\n  Folder structure:'));
    console.log('  1) downloads/ListName/CourseName/  (one folder per list)');
    console.log('  2) downloads/CourseName/           (all in one folder)\n');
    folderChoice = (await prompt('  Choose [1/2]: ')).trim() || '1';
    console.log();
  }

  const baseRaw = (await prompt('  Base output dir [./downloads]: ')).trim();
  const baseDir = baseRaw || './downloads';

  for (const {list, courses} of loaded) {
    if (loaded.length>1) console.log(cyan(`\n  ══ List: ${list.title} ══`));
    for (const course of courses) {
      const dir = folderChoice==='2'
        ? path.join(baseDir, san(course.title))
        : path.join(baseDir, san(list.title), san(course.title));
      console.log(cyan(`\n  ► ${course.title}`));
      try { await downloadCourse(client, course, dir); }
      catch (e) { console.log(red(`  ✗ ${course.title}: ${e.message}\n`)); }
    }
  }
  console.log(green('\n  All lists done!\n'));
}

async function menuByUrl(client) {
  const url  = (await prompt('  Paste Udemy course URL: ')).trim();
  const slug = url.match(/udemy\.com\/course\/([^/?#]+)/)?.[1];
  if (!slug) { console.log(yellow('  Invalid URL\n')); return; }

  process.stdout.write(dim(`  Resolving "${slug}"... `));
  let course;
  try { course = await client.getCourseBySlug(slug); }
  catch(e) { console.log(red(`\n  Not found: ${e.message}\n`)); return; }
  console.log(green(`OK — ${course.title}`));

  const raw    = (await prompt(`  Save to [./downloads/${san(course.title)}]: `)).trim();
  const outDir = raw || `./downloads/${san(course.title)}`;
  try { await downloadCourse(client, course, outDir); }
  catch (e) { console.log(red(`  ✗ ${course.title}: ${e.message}\n`)); }
}

async function menuBrowse(client) {
  process.stdout.write(dim('  Fetching your courses... '));
  let p,s;
  try { [p,s]=await Promise.all([client.getSubscribedCourses().catch(()=>[]),client.getSubscriptionCourses().catch(()=>[])]); }
  catch(e) { console.log(red(`\n  Failed: ${e.message}\n`)); return; }
  const seen=new Set();
  const courses=[...p,...s].filter(c=>{if(seen.has(c.id))return false;seen.add(c.id);return true;})
    .map(c=>({id:c.id,title:c.title,slug:c.published_title}));
  console.log(green(`OK (${courses.length} courses)\n`));
  if (!courses.length) { console.log(yellow('  No courses.\n')); return; }
  await pickAndDownload(client, courses);
}

async function menuResume(client, incomplete) {
  if (!incomplete.length) { console.log(yellow('  No interrupted downloads.\n')); return; }
  console.log(magenta('  Interrupted downloads:\n'));
  incomplete.forEach((s,i)=>{
    const pct=s.totalLectures>0?Math.round(s.done/s.totalLectures*100)+'%':'?%';
    console.log(`  ${i+1}) ${s.courseTitle}`);
    console.log(dim(`       ${s.done}/${s.totalLectures||'?'} (${pct}) → ${s.outDir}`));
  });
  console.log();
  const raw=(await prompt('  Resume which? (number, 1,2 or "all"): ')).trim().toLowerCase();
  let idxs=raw==='all'?incomplete.map((_,i)=>i):raw.split(/[, ]+/).map(x=>parseInt(x,10)-1).filter(i=>!isNaN(i)&&i>=0&&i<incomplete.length);
  if (!idxs.length) { console.log(yellow('  No valid selection.\n')); return; }
  for (const i of idxs) {
    const s=incomplete[i];
    console.log(cyan(`\n  ► Resuming: ${s.courseTitle}`));
    try { await downloadCourse(client, {id:s.courseId,title:s.courseTitle}, s.outDir); }
    catch (e) { console.log(red(`  ✗ ${s.courseTitle}: ${e.message}\n`)); }
  }
  console.log(green('\n  All done!\n'));
}

async function pickAndDownload(client, courses) {
  const PAGE=50; let offset=0;
  while(true){
    courses.slice(offset,offset+PAGE).forEach((c,i)=>console.log(`  ${String(offset+i+1).padStart(3)}) ${c.title}`));
    console.log();
    if(offset+PAGE<courses.length) console.log(dim('  n) Next page'));
    if(offset>0) console.log(dim('  p) Prev page'));
    console.log();
    const raw=(await prompt('  Number(s) (e.g. 1 or 1,3 or "all"), n/p for pages: ')).trim().toLowerCase();
    if(raw==='n'&&offset+PAGE<courses.length){offset+=PAGE;console.log();continue;}
    if(raw==='p'&&offset>0){offset-=PAGE;console.log();continue;}
    let idxs=raw==='all'?courses.map((_,i)=>i):raw.split(/[, ]+/).map(x=>parseInt(x,10)-1).filter(i=>!isNaN(i)&&i>=0&&i<courses.length);
    if(!idxs.length){console.log(yellow('  No valid selection.\n'));return;}
    const baseRaw=(await prompt('  Base output dir [./downloads]: ')).trim();
    const baseDir=baseRaw||'./downloads';
    for (const i of idxs) {
      const c=courses[i];
      console.log(cyan(`\n  ► ${c.title}`));
      try { await downloadCourse(client, c, path.join(baseDir,san(c.title))); }
      catch (e) { console.log(red(`  ✗ ${c.title}: ${e.message}\n`)); }
    }
    console.log(green('\n  All done!\n'));
    return;
  }
}

function san(s){return(s||'course').replace(/[<>:"/\\|?*]/g,'').replace(/\s+/g,'_').slice(0,100);}

function banner(){
  console.log([
    '', cyan('  ██╗   ██╗██████╗ ██╗     '), cyan('  ██║   ██║██╔══██╗██║     '),
    cyan('  ██║   ██║██║  ██║██║     '), cyan('  ██║   ██║██║  ██║██║     '),
    cyan('  ╚██████╔╝██████╔╝███████╗'), cyan('   ╚═════╝ ╚═════╝ ╚══════╝'),
    dim ('    Udemy Downloader v4.4   '), '',
  ].join('\n'));
}

main().catch(e=>{console.error(red(`\n  Fatal: ${e.message}\n`));process.exit(1);});
