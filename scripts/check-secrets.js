const fs = require('fs');
const { execFileSync } = require('child_process');

let files = [];
try {
  files = execFileSync('git', ['ls-files'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
} catch (err) {
  console.error('Could not list tracked files:', err.message);
  process.exit(1);
}

const patterns = [
  { name: 'WhatsApp access token', regex: /EAA[A-Za-z0-9]{30,}/ },
];

let found = false;
for (const file of files) {
  if (!fs.existsSync(file)) continue;
  let content;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  for (const pattern of patterns) {
    if (pattern.regex.test(content)) {
      console.error(`${file}: possible ${pattern.name} committed - rotate it immediately`);
      found = true;
    }
  }
}

if (found) process.exit(1);
console.log('Secret scan passed.');
