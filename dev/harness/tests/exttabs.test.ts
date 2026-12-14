// Tabs that close or open without a tool asking, and a Firefox that exits on its own. An add-on's pages close when it
// unloads (every hot reload): as the window's last tabs that used to quit Firefox, and the next call relaunched it in
// silence. Handles of closed tabs, tabs an add-on opens, what a relaunch says, and the wording around those failures.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { McpClient, makeHome, startServer } from './helpers.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ID = 'exttabs@firefox-use';
const MANIFEST = { manifest_version: 3, name: 'exttabs', version: '1.0', browser_specific_settings: { gecko: { id: ID } }, background: { scripts: ['bg.js'] }, permissions: ['tabs'] };
const BG = `browser.runtime.onMessage.addListener(async (m, s) => {
  if (m === 'move') { await browser.tabs.create({ url: browser.runtime.getURL('other.html'), active: false }); await browser.tabs.remove(s.tab.id); }
  if (m === 'move-slow') { await browser.tabs.create({ url: browser.runtime.getURL('other.html'), active: false }); await new Promise((r) => setTimeout(r, 1500)); await browser.tabs.remove(s.tab.id); }
});
`;
// a script: only a page with an extension context closes with its add-on
const PAGE = '<!doctype html><title>page</title><script src="page.js"></script><h1>page</h1>';

describe('tabs closed or opened behind the tools, and a Firefox that exits', () => {
  let c: McpClient, h: ReturnType<typeof makeHome>, dir = '', url = '', other = '', generation = 0;
  const write = (f: string, s: string) => fs.writeFileSync(path.join(dir, f), s);
  const pid = async () => /pid (\d+)/.exec((await c.call('ff_status', {})).text)![1];
  const handles = (text: string) => [...text.matchAll(/tab (\d+)/g)].map((m) => Number(m[1]));
  /** Hot reload by saving a file; waits for the reload to be recorded. */
  const save = async () => {
    const before = ((await c.call('ext_dev_inspect', { extension: ID })).text.match(/files changed/g) ?? []).length;
    write('bg.js', `${BG}// ${++generation}\n`);
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      const r = await c.call('ext_dev_inspect', { extension: ID });
      if ((r.text.match(/files changed/g) ?? []).length > before) return r.text;
    }
    assert.fail('no hot reload recorded');
  };
  const load = async () => {
    const r = await c.call('ext_dev_load', { path: 'ext' });
    assert.ok(!r.isError, r.text);
    return r.text;
  };

  before(async () => {
    h = makeHome();
    c = await startServer({ ...h.env, FIREFOX_USE_ENFORCE_SCOPE: '1', FIREFOX_USE_TEST_LOGIN: '1' });
    dir = path.join(h.workspace, 'ext');
    fs.mkdirSync(dir, { recursive: true });
    write('manifest.json', JSON.stringify(MANIFEST));
    write('bg.js', BG);
    write('page.js', 'browser.runtime.getURL("x");\n');
    write('page.html', PAGE);
    write('other.html', PAGE);
    await c.call('ff_launch', {});
    const s = await c.call('scope_set', { description: 'exttabs', areas: ['addons', 'ext:*'], user_said: 'test' });
    assert.ok(!s.isError, s.text);
    await load();
    url = /"(moz-extension:[^"]+)"/.exec((await c.call('eval', { realm: { kind: 'extension', extension: ID }, code: "return browser.runtime.getURL('page.html')" })).text)![1];
    other = url.replace('page.html', 'other.html');
  });
  after(async () => { await c.close(); h.cleanup(); });

  it('a hot reload that closes the last tab: Firefox stays, the new tab is an agent tab, the old handle says what happened', async () => {
    const first = handles((await c.call('tabs_list', {})).text)[0];
    await c.call('navigate', { tab: first, url });
    const p = await pid();
    await save();
    const r = await c.call('tabs_list', { include_user: true });
    assert.equal(await pid(), p, 'the same Firefox');
    assert.doesNotMatch(r.text, /USER TAB/, r.text);
    assert.match(r.text, new RegExp(`tab ${first} closed without a tool asking`), r.text);
    assert.match(r.text, /now an agent tab and the current one/, r.text);
    const now = handles(/^\* tab \d+/m.exec(r.text)![0])[0];
    assert.notEqual(now, first);
    const gone = await c.call('navigate', { tab: first, url: 'about:blank' });
    assert.match(gone.text, /TAB_NOT_FOUND[\s\S]*was closed by its page or an add-on reload/, gone.text);
    // the group works as before, and the add-on is still loaded
    assert.ok(!(await c.call('navigate', { url })).isError);
    assert.match((await c.call('eval', { realm: { kind: 'extension', extension: ID }, code: 'return browser.runtime.getManifest().name' })).text, /exttabs/);
    await c.call('navigate', { url: 'about:blank' });
  });

  it('a rebuild that empties and rewrites the watched folder (vite build), with only the add-on\'s page open: Firefox stays', async () => {
    await c.call('navigate', { url });
    const p = await pid();
    for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f));
    await sleep(1500); // long enough for the watcher: a reload attempt finds no manifest
    write('page.js', 'browser.runtime.getURL("x");\n');
    write('page.html', PAGE);
    write('other.html', PAGE);
    write('bg.js', BG);
    await sleep(600);
    write('manifest.json', JSON.stringify(MANIFEST));
    let r = await c.call('ext_dev_inspect', { extension: ID });
    for (let i = 0; i < 40 && !/reloaded \(files changed[^\n]*manifest\.json/.test(r.text); i++) { await sleep(250); r = await c.call('ext_dev_inspect', { extension: ID }); }
    assert.match(r.text, /FAILED \(files changed[^\n]*not reloaded: the manifest is invalid/, r.text);
    assert.match(r.text, /reloaded \(files changed[^\n]*manifest\.json/, r.text);
    assert.equal(await pid(), p, 'the same Firefox');
    const tabs = await c.call('tabs_list', { include_user: true });
    assert.doesNotMatch(tabs.text, /USER TAB/, tabs.text);
    await c.call('navigate', { url: 'about:blank' });
  });

  it('a blank tab open too: only the add-on\'s page closes, and the next call says so', async () => {
    await c.call('tabs_create', { url });
    const before = (await c.call('tabs_list', {})).text;
    assert.equal(handles(before).length, 2, before);
    await save();
    const r = await c.call('tabs_list', {});
    assert.match(r.text, /closed without a tool asking/, r.text);
    assert.equal(handles(r.text.split('\nnote')[0]).length, 1, r.text);
  });

  it('an add-on page that moves itself (tabs.create, then closes): the new tab is an agent tab and calls follow it', async () => {
    await c.call('tabs_create', { url });
    await c.call('eval', { code: "browser.runtime.sendMessage('move'); return 1" });
    // the new tab is there before the page closes itself. Often it is still loading here: its title is the URL, its
    // address about:blank; the screenshot's call must still take it as the current tab (it used to fall back to tab 3)
    const moved = async () => { const t = (await c.call('tabs_list', { include_user: true })).text; return t.includes('other.html') && !t.includes(url); };
    for (let i = 0; i < 40 && !(await moved()); i++) await sleep(150);
    const shot = await c.call('screenshot', { scale: 0.2 });
    assert.ok(!shot.isError, shot.text);
    const r = await c.call('tabs_list', { include_user: true });
    assert.doesNotMatch(r.text, /USER TAB/, r.text);
    assert.match(r.text, /^\* tab \d+: "page" moz-extension:.*other\.html/m, r.text);
    assert.ok(r.text.includes(other), r.text);
    assert.ok(!(await c.call('tabs_close', { tab: handles(/^\* tab \d+/m.exec(r.text)![0])[0] })).isError);
  });

  it('a page that moves with a pause between the new tab and the close: calls still follow it', async () => {
    // the race above made certain: a call in between adopts the new tab while the old page is still the current one
    await c.call('tabs_create', { url });
    await c.call('eval', { code: "browser.runtime.sendMessage('move-slow'); return 1" });
    const list = async () => (await c.call('tabs_list', { include_user: true })).text;
    let t = await list();
    for (let i = 0; i < 40 && !t.includes('other.html'); i++) { await sleep(50); t = await list(); }
    assert.ok(t.includes('other.html') && t.includes(url), `adopted while the old page is open: ${t}`);
    assert.match(t, /^\* tab \d+: "page" moz-extension:.*page\.html/m, t);
    for (let i = 0; i < 60 && t.includes(url); i++) { await sleep(100); t = await list(); }
    assert.ok(!t.includes(url), t);
    const shot = await c.call('screenshot', { scale: 0.2 });
    assert.ok(!shot.isError, shot.text);
    const r = await c.call('tabs_list', { include_user: true });
    assert.doesNotMatch(r.text, /USER TAB/, r.text);
    assert.match(r.text, /^\* tab \d+: "page" moz-extension:.*other\.html/m, r.text);
    assert.ok(!(await c.call('tabs_close', { tab: handles(/^\* tab \d+/m.exec(r.text)![0])[0] })).isError);
  });

  it('errors logged at startup are not a failed load; an uncaught exception still is', async () => {
    write('bg.js', `${BG}try { (0, eval)('1'); } catch (e) {}\n`);
    let r = await until(/\(files changed: bg\.js\)[^\n]*\n\s+logged, not a load failure: Content-Security-Policy/);
    assert.match(r, /reloaded \(files changed: bg\.js\)[^\n]*\n\s+logged, not a load failure: Content-Security-Policy/);
    assert.doesNotMatch(r.slice(r.lastIndexOf('files changed')), /FAILED/);
    write('bg.js', `${BG}throw new Error('exttabs boom');\n`);
    r = await until(/FAILED \(files changed: bg\.js\)[^\n]*\n\s+Error: exttabs boom/);
    assert.match(r, /exttabs boom/);
    write('bg.js', BG);
    await until(/reloaded \(files changed: bg\.js\) in \d+ ms$/m);
  });
  const until = async (re: RegExp) => {
    let t = '';
    for (let i = 0; i < 40; i++) { t = (await c.call('ext_dev_inspect', { extension: ID })).text; if (re.test(t)) return t; await sleep(250); }
    assert.fail(`no ${re} in: ${t}`);
  };

  it('ff_handoff names the tab and warns about a blank one or a failed navigation', async () => {
    let r = await c.call('ff_handoff', { reason: 'check' });
    assert.match(r.text, /WARNING: this tab is blank \(about:[a-z]+\)/, r.text);
    await c.call('ff_handback', {});
    await c.call('navigate', { url });
    r = await c.call('ff_handoff', { reason: 'check' });
    assert.ok(r.text.includes(`(${url})`), r.text);
    assert.doesNotMatch(r.text, /WARNING/, r.text);
    await c.call('ff_handback', {});
    assert.ok((await c.call('navigate', { url: 'http://127.0.0.1:1/' })).isError);
    r = await c.call('ff_handoff', { reason: 'check' });
    assert.match(r.text, /WARNING: the last navigate on this tab failed \(http:\/\/127\.0\.0\.1:1\/:/, r.text);
    await c.call('ff_handback', {});
    await c.call('navigate', { url: 'about:blank' });
  });

  it('Firefox exits on its own: ff_status says so, the next call reports the relaunch, approvals stay, old handles fail', async () => {
    const before = (await c.call('tabs_list', {})).text;
    const old = handles(before);
    await c.call('navigate', { url });
    process.kill(Number(await pid()));
    for (let i = 0; i < 40; i++) { await sleep(250); if (/EXITED on its own/.test((await c.call('ff_status', {})).text)) break; }
    assert.match((await c.call('ff_status', {})).text, /EXITED on its own/);

    // the call that relaunches fails, and still carries the notice
    const nav = await c.call('navigate', { tab: old[0], url });
    assert.match(nav.text, /TAB_NOT_FOUND/, nav.text);
    assert.match(nav.text, /note: Firefox exited since the last call, without ff_quit/, nav.text);
    assert.match(nav.text, /exttabs from [^\n]*ext: ext_dev_load loads them again/, nav.text);
    assert.match(nav.text, /Approvals carried over: scope "exttabs"/, nav.text);
    assert.ok(fs.existsSync(path.join(h.home, 'run', fs.readdirSync(path.join(h.home, 'run')).find((f) => f.endsWith('.firefox.log.previous'))!)), 'the old log is kept');

    // the add-on went with it: said plainly
    const un = await c.call('navigate', { url });
    assert.match(un.text, /EXT_NOT_LOADED[\s\S]*ext_dev_load/, un.text);

    // scope survived: no SCOPE_REQUIRED; handles did not start over
    assert.match(await load(), /loaded exttabs/);
    const after = handles((await c.call('tabs_list', {})).text);
    assert.ok(after.every((n) => n > Math.max(...old)), `${after} after ${old}`);
  });

  it('ff_quit then a new launch is no surprise: no notice', async () => {
    await c.call('ff_quit', {});
    const r = await c.call('tabs_list', {});
    assert.doesNotMatch(r.text, /exited/, r.text);
  });
});
