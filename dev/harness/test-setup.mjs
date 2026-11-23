// npm run test:setup: puts the uBlock Origin, Violentmonkey and Stylus that the test profiles need into
// dev/harness/.test-addons/ (git-ignored), at AMO's current version of each (test-addons.json lists them, unpinned),
// checked against AMO's own SHA-256 for that file. A copy already there or a local copy with the same hash is used
// when there is one (the add-ons setup.ps1 staged from the user's Firefox); otherwise the file is downloaded from
// addons.mozilla.org. CI runs this every time, so it always tests the add-on versions users get.
// A contributor runs this; the plugin itself never downloads add-ons.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ADDONS, CLAUDE_DEV_HELP, TEST_ADDONS_DIR, claudeDevProfile, coreAddons, preflight, realConfig } from './env.mjs';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

fs.mkdirSync(TEST_ADDONS_DIR, { recursive: true });
for (const a of ADDONS.addons) {
  const r = await fetch(`https://addons.mozilla.org/api/v5/addons/addon/${a.slug}/`);
  if (!r.ok) throw new Error(`AMO: ${a.slug}: HTTP ${r.status}`);
  const v = (await r.json()).current_version;
  if (!v?.file?.url || !v.file.hash?.startsWith('sha256:')) throw new Error(`AMO: ${a.slug}: no file with a sha256 for ${v?.version}`);
  const want = v.file.hash.slice('sha256:'.length);
  const dest = path.join(TEST_ADDONS_DIR, `${a.id}.xpi`);
  const label = `${a.name} ${v.version}`;
  if (fs.existsSync(dest) && sha256(fs.readFileSync(dest)) === want) { console.log(`${label}: already there`); continue; }
  // a local copy of exactly this file (same hash) saves the download
  const local = [process.env.FIREFOX_USE_TEST_ADDONS, realConfig().addonsDir].filter(Boolean).map((d) => path.join(d, `${a.id}.xpi`))
    .find((f) => fs.existsSync(f) && sha256(fs.readFileSync(f)) === want);
  if (local) { fs.copyFileSync(local, dest); console.log(`${label}: copied from ${local}`); continue; }
  console.log(`${label}: downloading ${v.file.url}`);
  const d = await fetch(v.file.url);
  if (!d.ok) throw new Error(`${label}: HTTP ${d.status} from ${v.file.url}`);
  const buf = Buffer.from(await d.arrayBuffer());
  const got = sha256(buf);
  if (got !== want) throw new Error(`${label}: SHA-256 ${got} doesn't match AMO's ${want}; not saved`);
  fs.writeFileSync(dest, buf);
  console.log(`${label}: saved (${(buf.length / 1024 / 1024).toFixed(1)} MB, hash checked)`);
}

const src = coreAddons();
console.log(`\nTest profiles will use the add-ons ${src?.from ?? '(none found)'}${src ? ` (${src.dir})` : ''}.`);
if (preflight()) console.log('Ready: npm run test:core (fast), npm run test:integration (all).');
if (!claudeDevProfile()) console.log(`\nnpm run test:live is the one check that needs your real claude-dev profile: ${CLAUDE_DEV_HELP}`);
