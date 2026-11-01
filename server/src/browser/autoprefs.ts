// The remote agent's "recommended" automation prefs (RecommendedPreferences.sys.mjs: Safe Browsing off, no
// crash-session restore, ...). Before Firefox 159 they were set at startup as user values, only where the pref had
// none, tracked, and cleared at a clean shutdown. After a kill or crash they stayed behind as ordinary user values,
// and since they then had a user value the agent never tracked (or cleared) them again: claude-dev keeps them for
// good, also in a plain (login) window, where they make the browser look automated. Since 159 the agent sets them on
// the default branch, which is never saved, so a kill leaves nothing new; what an older Firefox left stays until
// cleared, and now hides the agent's own value. At each launch of a lasting profile, the ones that are stuck (value
// == the recommended one, and not the user's own choice in their main profile) are cleared.
import fs from 'node:fs';
import path from 'node:path';
import { detectMainProfile, loadConfig } from '../config.js';
import type { Browser } from './session.js';
import { RECOMMENDED } from './internals.js';

/** user_pref values of a profile's prefs.js (strings, numbers, booleans). */
export function readUserPrefs(dir: string | null | undefined): Map<string, unknown> {
  const m = new Map<string, unknown>();
  if (!dir) return m;
  let text = '';
  try { text = fs.readFileSync(path.join(dir, 'prefs.js'), 'utf8'); } catch { return m; }
  for (const x of text.matchAll(/^user_pref\("((?:[^"\\]|\\.)+)",\s*(.+)\);\s*$/gm)) {
    try { m.set(x[1], JSON.parse(x[2])); } catch { /* not a plain literal */ }
  }
  return m;
}

const UNSTICK = `async ({ keepIfMain, keepUserJs }) => {
  ${RECOMMENDED}
  const read = (k) => { const t = Services.prefs.getPrefType(k); return t === 32 ? Services.prefs.getStringPref(k) : t === 64 ? Services.prefs.getIntPref(k) : t === 128 ? Services.prefs.getBoolPref(k) : undefined; };
  // 159+: a Map of everything the agent set on the default branch, so being in it says nothing about a user value
  const defaultBranch = typeof RecommendedPreferences.alteredPrefs.get === "function";
  const stuck = recommended.filter(([k, v]) => Services.prefs.prefHasUserValue(k) && (defaultBranch || !RecommendedPreferences.alteredPrefs.has(k)) && read(k) === v && !(k in keepIfMain && keepIfMain[k] === v) && !keepUserJs.includes(k));
  for (const [k] of stuck) Services.prefs.clearUserPref(k);
  // compat(firefox < 159): hand them back to the tracker, which clears them at the next clean shutdown, like on a fresh start
  if (!defaultBranch) RecommendedPreferences.applyPreferences(new Map(stuck));
  return { stuck: stuck.map(([k]) => k), known: recommended.length, defaultBranch };
}`;

export async function unstickAutomationPrefs(b: Browser): Promise<string | null> {
  // the user's own choices (e.g. copied by profile_sync) stay theirs
  const main = readUserPrefs(loadConfig().mainProfile ?? detectMainProfile());
  const keepIfMain = Object.fromEntries(main);
  // prefs the profile's user.js sets (claude-dev's own startup prefs) are set again at every start: not leftovers
  let keepUserJs: string[] = [];
  try { keepUserJs = [...fs.readFileSync(path.join(b.state.profileDir, 'user.js'), 'utf8').matchAll(/user_pref\("([^"]+)"/g)].map((m) => m[1]); } catch { /* none */ }
  const r = await b.callChrome<{ stuck: string[]; known: number; defaultBranch: boolean }>(UNSTICK, { keepIfMain, keepUserJs });
  if (!r.known) return 'could not read the remote agent\'s recommended prefs (internals changed); leftover automation prefs not checked';
  return r.stuck.length ? `${r.stuck.length} automation pref(s) left behind by an unclean shutdown ${r.defaultBranch ? 'are cleared' : 'are tracked again and go away at the next clean quit'} (${r.stuck.slice(0, 6).join(', ')}${r.stuck.length > 6 ? ', …' : ''})` : null;
}
