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

function thunderbirdRoots() {
  // Returns [tbRoot, profilesDir] candidates. tbRoot is where profiles.ini
  // lives; profilesDir is where the per-profile folders live (usually
  // <tbRoot>/Profiles).
  const home = os.homedir();
  switch (process.platform) {
    case 'win32': {
      const root = path.join(process.env.APPDATA || home, 'Thunderbird');
      return [[root, path.join(root, 'Profiles')]];
    }
    case 'darwin': {
      const root = path.join(home, 'Library', 'Thunderbird');
      return [[root, path.join(root, 'Profiles')]];
    }
    default:
      // Linux: profiles.ini lives directly under <root>; profile dirs are
      // siblings of profiles.ini (no nested Profiles/ folder).
      return [
        [path.join(home, '.thunderbird'), path.join(home, '.thunderbird')],
        [path.join(home, '.var/app/org.mozilla.Thunderbird/.thunderbird'),
         path.join(home, '.var/app/org.mozilla.Thunderbird/.thunderbird')],
        [path.join(home, '.var/app/eu.betterbird.Betterbird/.thunderbird'),
         path.join(home, '.var/app/eu.betterbird.Betterbird/.thunderbird')],
      ];
  }
}

/**
 * Parse a Mozilla-style profiles.ini into sections.
 * Returns { sections: [{name, kv}] }.
 */
function parseIni(text) {
  const sections = [];
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const sect = line.match(/^\[(.+)\]$/);
    if (sect) {
      current = { name: sect[1], kv: {} };
      sections.push(current);
      continue;
    }
    const eq = line.indexOf('=');
    if (eq > 0 && current) {
      current.kv[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }
  }
  return { sections };
}

/**
 * Find the actual profile path Thunderbird is configured to use.
 *
 * Resolution order:
 *   1. The profile pinned by an [InstallXXXX] section with Locked=1 — this
 *      is what a running Thunderbird is most likely using right now.
 *   2. Any [Profile*] section with Default=1.
 *   3. A `*.default-release` directory (modern default).
 *   4. A `*.default` directory (legacy default).
 *   5. A `*.default-esr` directory (ESR builds).
 *
 * Returns { tbRoot, profileDir } or null.
 */
function findProfile() {
  for (const [tbRoot, profilesDir] of thunderbirdRoots()) {
    if (!fs.existsSync(tbRoot)) continue;

    // Try profiles.ini first.
    const iniPath = path.join(tbRoot, 'profiles.ini');
    if (fs.existsSync(iniPath)) {
      let ini;
      try { ini = parseIni(fs.readFileSync(iniPath, 'utf8')); }
      catch { ini = null; }
      if (ini) {
        const resolveRel = relPath => {
          // profiles.ini paths are POSIX-style and may start with "Profiles/"
          // (Windows/macOS) or just be the profile name (Linux).
          const norm = relPath.split('/').join(path.sep);
          if (path.isAbsolute(norm)) return norm;
          return path.join(tbRoot, norm);
        };

        // 1) [InstallXXXX] Locked=1 wins — this is the per-install pin.
        for (const s of ini.sections) {
          if (s.name.startsWith('Install') && s.kv.Locked === '1' && s.kv.Default) {
            const resolved = resolveRel(s.kv.Default);
            if (fs.existsSync(resolved)) return { tbRoot, profileDir: resolved };
          }
        }
        // 2) [ProfileN] Default=1.
        for (const s of ini.sections) {
          if (s.name.startsWith('Profile') && s.kv.Default === '1' && s.kv.Path) {
            const resolved = resolveRel(s.kv.Path);
            if (fs.existsSync(resolved)) return { tbRoot, profileDir: resolved };
          }
        }
      }
    }

    // 3-5) Fall back to directory-name conventions.
    if (!fs.existsSync(profilesDir)) continue;
    let entries;
    try { entries = fs.readdirSync(profilesDir); } catch { continue; }
    const pick = entries.find(e => e.endsWith('.default-release'))
              || entries.find(e => e.endsWith('.default'))
              || entries.find(e => e.endsWith('.default-esr'));
    if (pick) return { tbRoot, profileDir: path.join(profilesDir, pick) };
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

  const found = findProfile();
  if (!found) {
    console.error('No Thunderbird profile found in standard locations.');
    console.error('Roots checked:', thunderbirdRoots().map(r => r[0]).join(', '));
    process.exit(2);
  }
  const { profileDir } = found;
  console.log('Profile:', profileDir);
  const extDir = path.join(profileDir, 'extensions');
  fs.mkdirSync(extDir, { recursive: true });
  const dst = path.join(extDir, `${EXT_ID}.xpi`);
  fs.copyFileSync(DIST, dst);
  console.log('Installed:', dst);
  console.log('Restart Thunderbird (or disable + re-enable the add-on) to activate.');
}

main();
