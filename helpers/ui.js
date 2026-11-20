const readline = require('readline');
const tty = process.stdout.isTTY;
const c   = (code, s) => tty ? `\x1b[${code}m${s}\x1b[0m` : s;
const cyan    = s => c('36',s);
const green   = s => c('32',s);
const yellow  = s => c('33',s);
const red     = s => c('31',s);
const dim     = s => c('2', s);
const bold    = s => c('1', s);
const magenta = s => c('35',s);
function prompt(q) {
  const rl = readline.createInterface({input:process.stdin,output:process.stdout});
  return new Promise(r => rl.question(q, a => { rl.close(); r(a); }));
}
module.exports = { prompt, cyan, green, yellow, red, dim, bold, magenta };
