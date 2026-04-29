#!/usr/bin/env node
/**
 * Cross-platform installer: copies the built XPI into the Thunderbird
 * profile's extensions directory. Build first if missing.
 *
 * Profile discovery is deliberately conservative: we look for the standard
 * profile roots on each OS and pick the first *.default-release / *.default
 * we find. If the user has multiple profiles they should install manually
 * instead.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const PROJECT_DIR = path.resolve(__dirname, '..');
const DIST = path.join(PROJECT_DIR, 'dist', 'thunderbird-work-buddy.xpi');
const EXT_ID = 'thunderbird-work-buddy@kadenmc';

function profileRoots() {
  const home = os.homedir();
  switch (process.platform) {
    case 'win32':
      return [path.join(process.env.APPDATA || home, 'Thunderbird', 'Profiles')];
    case 'darwin':
      return [path.join(home, 'Library', 'Thunderbird', 'Profiles')];
    default:
      return [
        path.join(home, '.thunderbird'),
        path.join(home, '.var/app/org.mozilla.Thunderbird/.thunderbird'),
        path.join(home, '.var/app/eu.betterbird.Betterbird/.thunderbird'),
      ];
  }
}

function findProfile() {
  for (const root of profileRoots()) {
    if (!fs.existsSync(root)) continue;
    let entries;
    try { entries = fs.readdirSync(root); } catch { continue; }
    let pick = entries.find(e => e.endsWith('.default-release'))
            || entries.find(e => e.endsWith('.default'));
    if (pick) return path.join(root, pick);
  }
  return null;
}

function build() {
  console.log('XPI not found — building first…');
  const r = spawnSync('node', [path.join(__dirname, 'build-xpi.cjs')], { stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status || 1);
}

function main() {
  if (!fs.existsSync(DIST)) build();

  const profile = findProfile();
  if (!profile) {
    console.error('No Thunderbird profile found in standard locations.');
    console.error('Roots checked:', profileRoots().join(', '));
    process.exit(2);
  }
  console.log('Profile:', profile);
  const extDir = path.join(profile, 'extensions');
  fs.mkdirSync(extDir, { recursive: true });
  const dst = path.join(extDir, `${EXT_ID}.xpi`);
  fs.copyFileSync(DIST, dst);
  console.log('Installed:', dst);
  console.log('Restart Thunderbird (or disable + re-enable the add-on) to activate.');
}

main();
