// Makes the one-paste server script from autotrade/server/boot.sh, for one exact version that is already on GitHub.
//   node dev/boot.js <commit> [out.sh]      (default: dev/out/payzone-server.sh)
// The fingerprints are worked out from the files in this folder, so it only works if they are the same as that version's.
'use strict';
const fs = require('fs'),
  path = require('path'),
  crypto = require('crypto');
const ROOT = path.join(__dirname, '..'),
  read = f => fs.readFileSync(path.join(ROOT, f)),
  sha = b => crypto.createHash('sha256').update(b).digest('hex');
function build(commit) {
  if (!/^[0-9a-f]{40}$/.test(commit || '')) throw new Error('give the full 40-character commit id');
  const files = /^files="([^"]+)"/m.exec(read('autotrade/server/update.sh'))[1].split(' '); // the same list, in the same order, as payzone-update
  const print = sha(files.map(f => `${sha(read(f))}  ${f}\n`).join('')).slice(0, 16);
  const sums = ['setup.sh', 'update.sh', 'keys.sh', 'env.example']
    .map(f => `${sha(read('autotrade/server/' + f))}  ${f}`)
    .join('\n');
  return {
    print,
    text: read('autotrade/server/boot.sh')
      .toString()
      .replace('# This is the template: dev/boot.js fills in the version and the fingerprints.\n', '')
      .replace('@COMMIT@', commit)
      .replace('@FINGERPRINT@', print)
      .replace('@SUMS@', sums)
  };
}
if (require.main === module) {
  const r = build(process.argv[2]),
    out = process.argv[3] || path.join(__dirname, 'out', 'payzone-server.sh');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, r.text);
  console.log('written:', out, r.text.length, 'characters, fingerprint', r.print);
}
module.exports = { build };
