import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import { webcrypto } from 'node:crypto';
import { build } from 'esbuild';
import { Window } from 'happy-dom';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Storage } from '../src/storage.ts';
import { legacyPresetRules, sizePresetRules, formerSplitTypePreset, compileRules, routeFile } from '../src/routing.ts';

async function requestLocalChanges(state) {
  const button = state.view.contentEl.querySelector('[aria-label="查看本地改动"]');
  assert.ok(button);
  button.click();
  await delay(0);
}

async function visitSettingsSection(state, section) {
  const root = state.settingsRoot;
  const back = root.querySelector('.eg-settings-back');
  if (!back.hidden) back.click();
  root.querySelector(`[data-eg-settings-target="${section}"]`).click();
  await state.settingsTab.renderTask;
}

const pluginManifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
const compiled = await build({ entryPoints: ['src/main.ts'], bundle: true, platform: 'browser', format: 'cjs',
  target: 'es2022', external: ['obsidian'], inject: ['src/polyfill.ts'], write: false });

async function fixture(device = {}, savedData, desktop) {
  const window = new Window();
  const document = window.document;
  const platform = { isMobile: false, isPhone: false, isTablet: false, ...device };
  const events = new Map();
  const leaves = [];
  const factories = new Map();
  const commits = [];
  const notices = [];
  const commands = [];
  const modals = [];
  const requests = [];
  const secrets = new Map();
  let requestHandler = async () => { throw new Error('Unexpected network request'); };
  let transaction = null;
  let history = [];
  let changes = [{ path: 'note.md', kind: '修改' }];

  const prototype = window.HTMLElement.prototype;
  prototype.createEl = function (tag, options = {}) {
    const element = document.createElement(tag);
    if (options.text) element.textContent = options.text;
    if (options.cls) element.className = options.cls;
    for (const [name, value] of Object.entries(options.attr ?? {})) element.setAttribute(name, value);
    this.appendChild(element);
    return element;
  };
  prototype.createDiv = function (options) { return this.createEl('div', options); };
  prototype.createSpan = function (options) { return this.createEl('span', options); };
  prototype.empty = function () { this.replaceChildren(); };
  prototype.addClass = function (...names) { this.classList.add(...names); };
  prototype.setText = function (text) { this.textContent = text; };
  prototype.scrollIntoView = function () {};

  class Component {
    registerDomEvent(target, type, callback) { target.addEventListener(type, callback); }
    register() {}
  }
  const settingTabs = new Map();
  class Plugin extends Component {
    constructor(app, manifest) { super(); this.app = app; this.manifest = manifest; }
    async loadData() { return savedData ?? { settings: { repository: 'example/notes', autoSync: false, syncOnOpen: false } }; }
    async saveData() {}
    addStatusBarItem() { return document.body.createDiv(); }
    registerView(name, factory) { factories.set(name, factory); }
    addRibbonIcon() {}
    addCommand(command) { commands.push(command); }
    removeCommand(id) { const index = commands.findIndex(command => command.id === id); if (index >= 0) commands.splice(index, 1); }
    addSettingTab(tab) { settingTabs.set(this.manifest.id, tab); }
    registerEvent() {}
    registerInterval(handle) { window.clearInterval(handle); }
  }
  class ItemView extends Component {
    constructor(leaf) {
      super(); this.app = leaf.app;
      this.contentEl = document.body.createDiv(); this.containerEl = this.contentEl;
    }
  }
  class Setting {
    constructor(parent) { this.root = parent.createDiv({ cls: 'setting-item' }); this.settingEl = this.root; this.info = this.root.createDiv({ cls: 'setting-item-info' }); this.control = this.root.createDiv({ cls: 'setting-item-control' }); this.controlEl = this.control; }
    setName(text) { this.nameEl ??= this.info.createDiv({ cls: 'setting-item-name' }); this.nameEl.setText(text); return this; }
    setDesc(text) { this.descEl ??= this.info.createDiv({ cls: 'setting-item-description' }); this.descEl.setText(text); return this; }
    addText(callback) {
      const input = this.control.createEl('input');
      const control = {
        inputEl: input,
        setValue(value) { input.value = value; return this; },
        setPlaceholder(value) { input.placeholder = value; return this; },
        onChange(handler) { input.addEventListener('input', () => handler(input.value)); return this; },
      };
      callback(control); return this;
    }
    addDropdown(callback) {
      const select = this.control.createEl('select');
      const control = {
        selectEl: select,
        addOption(value, label) { select.createEl('option', { text: label, attr: { value } }); return this; },
        setValue(value) { select.value = value; return this; },
        onChange(handler) { select.addEventListener('change', () => handler(select.value)); return this; },
      };
      callback(control); return this;
    }
    addToggle(callback) {
      const input = this.control.createEl('input', { attr: { type: 'checkbox' } });
      callback({ toggleEl: input, setValue(value) { input.checked = value; return this; }, setDisabled(value) { input.disabled = value; return this; },
        onChange(handler) { input.addEventListener('change', () => handler(input.checked)); return this; } });
      return this;
    }
    addTextArea(callback) {
      const input = this.control.createEl('textarea');
      callback({ inputEl: input, setValue(value) { input.value = value; return this; }, onChange(handler) { input.addEventListener('input', () => handler(input.value)); return this; } });
      return this;
    }
  }
  class SettingGroup {
    constructor(parent) { this.heading = parent.createEl('h3', { cls: 'setting-group-heading' }); this.listEl = parent.createDiv({ cls: 'setting-items' }); }
    setHeading(text) { this.heading.textContent = text; return this; }
  }
  class Notice {
    constructor(text) { notices.push(text); this.noticeEl = document.body.createDiv(); this.noticeEl.setText(String(text)); }
    hide() { this.noticeEl.remove(); }
  }
  class PluginSettingTab { constructor(app) { this.app = app; this.containerEl = document.body.createDiv(); } }
  class Modal {
    constructor() { this.modalEl = document.createElement('div'); this.titleEl = this.modalEl.createEl('h2'); this.contentEl = this.modalEl.createDiv(); modals.push(this); }
    open() { document.body.appendChild(this.modalEl); }
    close() { this.modalEl.remove(); this.onClose?.(); }
  }
  class MarkdownView {}
  class TFile {}
  class TFolder {}
  const app = {
    vault: { getName: () => 'Test notes', adapter: { exists: async () => false }, configDir: '.obsidian', on(type, callback) { events.set(type, callback); return {}; } },
    workspace: { getLeavesOfType: type => leaves.filter(leaf => leaf.view.getViewType() === type),
      getLeaf(kind) {
        assert.equal(kind, 'tab');
        const leaf = { app, setViewState: async ({type}) => {
          leaf.view = factories.get(type)(leaf); leaves.push(leaf); await leaf.view.onOpen();
        } };
        return leaf;
      }, getActiveFile: () => null, revealLeaf: async () => {}, onLayoutReady(callback) { events.set('layout-ready', callback); }, iterateAllLeaves() {}, on(type, callback) { events.set(type, callback); return {}; } },
    metadataCache: { on(type, callback) { events.set(`metadata:${type}`, callback); return {}; } },
    setting: { open() {}, openTabById(id) { settingTabs.get(id)?.display(); } },
    secretStorage: { getSecret: key => secrets.get(key) ?? null, setSecret: (key, value) => secrets.set(key, value) },
  };
  const module = { exports: {} };
  const obsidian = { Plugin, ItemView, Setting, SettingGroup, Notice, PluginSettingTab, Modal, Platform: platform, MarkdownView, TFile, TFolder, addIcon() {},
    setIcon(element, name) {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('data-icon', name);
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', 'M4 7h16M4 12h16M4 17h16'); svg.appendChild(path); element.appendChild(svg);
    },
    requestUrl: async options => { requests.push(options); return requestHandler(options); } };
  vm.runInNewContext(compiled.outputFiles[0].text, {
    module, exports: module.exports, require: name => {
      assert.equal(name, 'obsidian'); return obsidian;
    }, window, self: window, document, navigator: window.navigator, crypto: webcrypto,
    TextEncoder, TextDecoder, AbortController, console, URL, URLSearchParams, Blob, btoa, setTimeout, clearTimeout,
    fetch: (...args) => window.fetch(...args),
  });
  const plugin = new module.exports.default(app, { ...pluginManifest });
  if (desktop) {
    window.require = name => ({ fs, path, process, child_process: { execFile: desktop.execFile } })[name];
    app.vault.adapter.getBasePath = () => desktop.vaultRoot;
  }
  await plugin.onload();
  const realEngine = plugin.engine;
  plugin.engine = {
    isHistoryBoundary: async () => false,
    enableRoutingEvents: () => realEngine.enableRoutingEvents(),
    transfers: realEngine.transfers, running: false, status: '尚未同步', transaction: async () => transaction,
    needsSync: async () => true,
    refreshRoutingIgnores: async () => {},
    routedTracked: async () => [],
    migrateTracked: async () => {},
    pendingCloudBases: async () => ({}),
    clearCloudBases: async () => {},
    pendingCloudOrigins: async () => ({}),
    clearCloudOrigins: async () => {},
    report(message) { this.status = message; },
    async exclusive(operation) {
      if (this.running) throw new Error('已有操作正在进行，请稍候');
      this.running = true;
      try { return await operation(); } finally { this.running = false; }
    },
    hasHistory: async () => plugin.engine.storage.adapter.exists('.easy-github/repo/HEAD'),
    existingRepository: async () => null,
    changes: async () => [...changes],
    reviewStatus: async files => new Map(files.map(file => [file.path, { fingerprint: 'before/after', reviewed: false }])),
    markReviewed: async () => {},
    state: async () => ({ localChanges: changes.length, outgoing: 0, incoming: null, remoteCheckedAt: 0 }),
    commitMessage: (title, body) => realEngine.commitMessage(title, body),
    commitLocal: async message => { commits.push(message); changes = []; return true; },
    head: async () => 'head',
    historyComparisonSizes: realEngine.historyComparisonSizes,
    historyFileSize: async ref => ref ? 4 : null,
    blob: async () => new TextEncoder().encode('old\n'),
    storage: { adapter: { exists: async () => true, stat: async () => ({ type: 'file', size: 4 }) }, json: async () => null, read: async () => new TextEncoder().encode('new\n') },
    historyPage: async (_file, limit) => ({ entries: history.slice(0, limit), hasMore: history.length > limit }),
    committedFiles: async () => ['note.md'], changedFiles: async () => ['note.md'],
    changedFileEntries: async (previous, current, filepath) => {
      const paths = filepath ? [filepath] : await plugin.engine.changedFiles(previous, current);
      return Promise.all(paths.map(async path => {
        const versions = await plugin.engine.comparison(path, previous, current);
        const identical = versions.previous === null && versions.current === null || versions.previous && versions.current && Buffer.from(versions.previous).equals(Buffer.from(versions.current));
        return { path, previousOid: versions.previous ? 'before' : null, currentOid: versions.current ? 'after' : null,
          kind: identical ? '内容相同' : !versions.current ? '删除' : !versions.previous ? '新增' : '修改' };
      }));
    },
    ignoreSources: async () => [], exclusionPreview: async () => [],
    comparison: async () => ({ previous: new TextEncoder().encode('old\n'), current: new TextEncoder().encode('new\n') }),
    conflictVersions: async () => ({ local: new TextEncoder().encode('local'), remote: new TextEncoder().encode('remote'), merged: null }),
    previewFileState(path) { return realEngine.previewFileState.call({ storage: this.storage,
      previewFileRevision: realEngine.previewFileRevision.bind(realEngine) }, path); },
  };
  plugin.records = { previewRecords: async () => [] }; plugin.recordError = '';
  const view = factories.get('easy-github')({ app });
  leaves.push({ view });
  view.tab = '同步';
  await view.onOpen();
  return {
    window, app, view, plugin, realEngine, platform, commands, modals, commits, notices, events, TFolder, TFile, requests, secrets,
    settingsTab: plugin.settingsTab, leaves,
    get settingsRoot() { return plugin.settingsTab.containerEl; },
    setRequestHandler: handler => { requestHandler = handler; },
    modify: () => events.get('modify')({ path: 'note.md' }),
    setChanges: value => { changes = value; },
    setTransaction: value => { transaction = value; },
    setHistory: value => { history = value; },
    async close() { plugin.onunload(); await window.happyDOM.close(); },
  };
}

function memoryAdapter(adapter) {
  const files = new Map(); const folders = new Set(['']); let time = 1;
  Object.assign(adapter, {
    exists: async name => files.has(name) || folders.has(name),
    stat: async name => files.has(name) ? { type: 'file', size: files.get(name).length, mtime: time, ctime: time } : folders.has(name) ? { type: 'folder', size: 0, mtime: 0, ctime: 0 } : null,
    list: async name => ({ files: [...files.keys()].filter(key => key.includes('/') ? key.slice(0, key.lastIndexOf('/')) === name : name === ''),
      folders: [...folders].filter(key => key && (key.includes('/') ? key.slice(0, key.lastIndexOf('/')) === name : name === '')) }),
    readBinary: async name => new Uint8Array(files.get(name)).buffer,
    writeBinary: async (name, bytes) => { files.set(name, new Uint8Array(bytes)); time++; },
    mkdir: async name => { folders.add(name); }, remove: async name => { files.delete(name); }, rmdir: async name => { folders.delete(name); },
    rename: async (from, to) => { if (files.has(to)) throw new Error('Destination file already exists!'); files.set(to, files.get(from)); files.delete(from); time++; },
  });
  return files;
}

test('routing updates an existing unindexed .gitignore and preserves unexpected edits', async () => {
  const state = await fixture();
  try {
    const storage = state.realEngine.storage;
    const files = memoryAdapter(storage.adapter);
    const before = new TextEncoder().encode('old rule');
    const after = new TextEncoder().encode('new rule');
    files.set('.gitignore', before);
    state.app.vault.getAbstractFileByPath = () => null;
    state.app.vault.createBinary = async () => { throw new Error('File already exists.'); };
    assert.equal(await storage.guardedUpdate('.gitignore', before, after), true);
    assert.deepEqual([...files.get('.gitignore')], [...after]);
    assert.equal(await storage.guardedUpdate('.gitignore', before, before), false);
    assert.deepEqual([...files.get('.gitignore')], [...after]);
  } finally { await state.close(); }
});

test('text updates compare and preserve UTF-8 signatures and line endings byte for byte', async () => {
  const state = await fixture();
  try {
    const file = new state.TFile();
    state.app.vault.getAbstractFileByPath = () => file;
    let current;
    state.app.vault.process = async (_, update) => { current = update(current); };
    const enc = new TextEncoder();
    for (const [before, after] of [
      ['\uFEFF旧\r\n', '\uFEFF新\r\n'], ['旧\n', '\uFEFF新\n'], ['\uFEFF旧', '新'],
    ]) {
      current = before;
      assert.equal(await state.realEngine.storage.guardedUpdate('note.md', enc.encode(before), enc.encode(after)), true);
      assert.equal(current, after);
    }
    current = '本地修改';
    assert.equal(await state.realEngine.storage.guardedUpdate('note.md', enc.encode('\uFEFF本地修改'), enc.encode('远程')), false);
    assert.equal(current, '本地修改');
  } finally { await state.close(); }
});

test('mobile attachments synchronize automatically and preserve the replaced version', async () => {
  const state = await fixture({ isMobile: true, isPhone: true });
  try {
    const files = memoryAdapter(state.realEngine.storage.adapter);
    const first = new Uint8Array([137, 80, 78, 71]); const next = new Uint8Array([137, 80, 78, 72]);
    assert.equal(await state.realEngine.storage.guardedUpdate('image.png', null, first), true);
    assert.equal(await state.realEngine.storage.guardedUpdate('image.png', first, next), true);
    assert.deepEqual([...files.get('image.png')], [...next]);
    const backup = [...files].find(([path]) => path.startsWith('.easy-github/mobile-recovery/') && path.endsWith('/image.png'));
    assert.deepEqual([...backup[1]], [...first]);
    assert.equal(await state.realEngine.storage.guardedUpdate('image.png', first, null), false);
    assert.deepEqual([...files.get('image.png')], [...next]);
  } finally { await state.close(); }
});

test('mobile attachment changes during staging are preserved for conflict handling', async () => {
  const state = await fixture({ isMobile: true, isPhone: true });
  try {
    const adapter = state.realEngine.storage.adapter; const files = memoryAdapter(adapter);
    const old = new Uint8Array([1, 2]); const incoming = new Uint8Array([3, 4]); const newer = new Uint8Array([5, 6]);
    files.set('image.png', old); const write = adapter.writeBinary; let changed = false;
    adapter.writeBinary = async (path, bytes) => { await write(path, bytes); if (!changed && path.endsWith('/payload')) { files.set('image.png', newer); changed = true; } };
    assert.equal(await state.realEngine.storage.guardedUpdate('image.png', old, incoming), false);
    assert.deepEqual([...files.get('image.png')], [...newer]);
  } finally { await state.close(); }
});

test('mobile conflict after backup can be resolved on the first user retry', async () => {
  const state = await fixture({ isMobile: true, isPhone: true });
  try {
    const adapter = state.realEngine.storage.adapter; const files = memoryAdapter(adapter);
    const old = new Uint8Array([1, 2]); const incoming = new Uint8Array([3, 4]); const newer = new Uint8Array([5, 6]);
    files.set('image.png', old); const rename = adapter.rename; let injected = false;
    adapter.rename = async (from, to) => {
      await rename(from, to);
      if (!injected && from === 'image.png' && to.startsWith('.easy-github/mobile-recovery/')) { files.set('image.png', newer); injected = true; }
    };
    assert.equal(await state.realEngine.storage.guardedUpdate('image.png', old, incoming), false);
    assert.deepEqual([...files.get('image.png')], [...newer]);
    assert.equal(await state.realEngine.storage.guardedUpdate('image.png', newer, incoming), true);
    assert.deepEqual([...files.get('image.png')], [...incoming]);
    const backups = [...files].filter(([path]) => path.startsWith('.easy-github/mobile-recovery/') && path.endsWith('/image.png')).map(([, bytes]) => [...bytes]);
    assert.ok(backups.some(bytes => bytes.join(',') === '1,2'));
    assert.ok(backups.some(bytes => bytes.join(',') === '5,6'));
  } finally { await state.close(); }
});

test('mobile large attachment picker returns the selected file and closes on unload', async () => {
  const state = await fixture({ isMobile: true, isPhone: true });
  try {
    state.plugin.engine.lfs = { objectPath: oid => `.easy-github/lfs/${oid}` };
    state.plugin.engine.lfsName = () => 'media/video.mp4';
    const selected = new state.window.File(['test'], 'video.mp4');
    const pending = state.plugin.pickLargeAttachment('abc', 4); await delay(10);
    const modal = state.modals.at(-1); assert.match(modal.contentEl.textContent, /media\/video.mp4/);
    assert.ok([...modal.contentEl.querySelectorAll('button')].some(item => item.textContent === '复制缓存位置'));
    const input = modal.contentEl.querySelector('input[type="file"]');
    Object.defineProperty(input, 'files', { configurable: true, value: [selected] });
    input.dispatchEvent(new state.window.Event('change')); assert.equal(await pending, selected);
    const cancelled = state.plugin.pickLargeAttachment('def', 4); await delay(10); state.plugin.onunload();
    assert.equal(await cancelled, null);
  } finally { await state.close(); }
});

test('note events prioritize missing attachments and update references after the dwell', async () => {
  const state = await fixture();
  const previousTimeout = state.window.setTimeout; let dwell;
  try {
    state.window.setTimeout = callback => { dwell = callback; return 77; };
    const note = new state.TFile(); note.path = 'notes/current.md';
    let links = [{ link: 'media/first.png' }];
    state.app.vault.getAbstractFileByPath = path => path === note.path ? note : null;
    state.app.metadataCache.getFileCache = () => ({ embeds: links });
    state.app.metadataCache.getFirstLinkpathDest = () => null;
    state.events.get('file-open')(note);
    assert.equal(state.realEngine.priority.rank('media/first.png'), 2);
    dwell();
    assert.equal(state.realEngine.priority.rank('media/first.png'), 1);
    links = [{ link: 'media/second.png' }];
    state.events.get('metadata:changed')(note);
    assert.equal(state.realEngine.priority.rank('media/first.png'), 2);
    assert.equal(state.realEngine.priority.rank('media/second.png'), 1);
  } finally { state.window.setTimeout = previousTimeout; await state.close(); }
});

test('file events refresh the changes page while retaining a drafted commit description', async () => {
  const state = await fixture();
  try {
    await requestLocalChanges(state);
    state.plugin.data.settings.refreshIntervalSeconds = 0.1;
    const input = state.view.contentEl.querySelector('input');
    input.value = 'draft description'; input.dispatchEvent(new state.window.Event('input'));
    state.setChanges([{ path: 'note.md', kind: '修改' }, { path: 'second.md', kind: '新增' }]);
    state.modify(); await delay(380);
    assert.match(state.view.contentEl.textContent, /2 个文件有修改/);
    assert.equal(state.view.contentEl.querySelector('input').value, 'draft description');
  } finally { await state.close(); }
});

test('a pending refresh preserves input focus and allows a save click after focus moves to the button', async () => {
  const state = await fixture();
  try {
    await requestLocalChanges(state);
    const input = state.view.contentEl.querySelector('input');
    input.focus(); input.value = 'save this description'; input.dispatchEvent(new state.window.Event('input'));
    state.modify(); await delay(380);
    assert.equal(state.window.document.activeElement, input);
    assert.ok(input.isConnected);
    const save = [...state.view.contentEl.querySelectorAll('button')].find(button => button.textContent === '仅保存到本地历史');
    save.focus(); await delay(20);
    assert.ok(save.isConnected, 'focusout must keep the button available for the upcoming click');
    save.click(); await delay(30);
    assert.deepEqual(state.commits, ['save this description']);
    assert.equal(state.view.contentEl.querySelector('input').value, '');
    assert.deepEqual(state.notices, []);
  } finally { await state.close(); }
});

test('commit form keeps both drafts after an aborted sync and separates title and body on retry', async () => {
  const state = await fixture();
  try {
    const root = state.view.contentEl;
    const field = label => root.querySelector(`[aria-label="${label}"]`);
    const edit = (label, value) => { field(label).value = value; field(label).dispatchEvent(new state.window.Event('input')); };
    edit('标题', '更新笔记'); edit('说明', '第一段\n\n第二段');
    state.plugin.engine.existingRepository = async () => { throw new Error('read failed'); };
    field('保存并同步').click(); await delay(40);
    assert.equal(field('标题').value, '更新笔记');
    assert.equal(field('说明').value, '第一段\n\n第二段');
    state.plugin.engine.existingRepository = async () => null;
    let saved;
    state.plugin.engine.sync = async message => { saved = message; };
    state.plugin.records.save = async () => {};
    field('保存并同步').click(); await delay(40);
    assert.equal(saved, '更新笔记\n\n第一段\n\n第二段');
    assert.equal(field('标题').value, '');
    assert.equal(field('说明').value, '');
    edit('说明', '只写正文');
    const commitLocal = state.plugin.engine.commitLocal;
    state.plugin.engine.commitLocal = async () => false;
    field('仅保存到本地历史').click(); await delay(30);
    assert.equal(field('说明').value, '只写正文');
    state.plugin.engine.commitLocal = commitLocal;
    field('仅保存到本地历史').click(); await delay(30);
    assert.match(state.commits.at(-1), /^easynotessync-[^\n]+\n\n只写正文$/);
    let complete;
    let started;
    const syncing = new Promise(resolve => { started = resolve; });
    state.plugin.engine.sync = async message => {
      saved = message;
      started();
      await new Promise(resolve => { complete = resolve; });
    };
    edit('标题', '本次提交');
    field('保存并同步').click();
    await syncing;
    edit('标题', '下次提交');
    edit('说明', '同步期间填写');
    complete();
    await state.plugin.currentSync;
    await delay(0);
    assert.equal(saved, '本次提交');
    assert.equal(field('标题').value, '下次提交');
    assert.equal(field('说明').value, '同步期间填写');
  } finally { await state.close(); }
});

test('leaving the commit input resumes a deferred file refresh', async () => {
  const state = await fixture();
  try {
    await requestLocalChanges(state);
    state.plugin.data.settings.refreshIntervalSeconds = 0.1;
    const input = state.view.contentEl.querySelector('input');
    input.focus(); state.setChanges([]); state.modify(); await delay(380);
    assert.ok(input.isConnected);
    input.blur(); await delay(30);
    assert.match(state.view.contentEl.textContent, /本地修改已保存/);
  } finally { await state.close(); }
});

test('changes page puts save controls before grouped files and exposes file history', async () => {
  const state = await fixture();
  try {
    state.setChanges([{ path: 'new.md', kind: '新增' }, { path: 'old.md', kind: '删除' }, { path: 'note.md', kind: '修改' }]);
    await requestLocalChanges(state);
    const root = state.view.contentEl;
    assert.equal(root.querySelector('.eg-view-title').textContent, 'EasyNotesSync');
    assert.deepEqual([...root.querySelectorAll('.eg-change-group summary')].map(item => item.textContent), ['修改 · 1', '新增 · 1', '删除 · 1']);
    assert.ok(root.querySelector('.eg-commit').compareDocumentPosition(root.querySelector('.eg-change-group')) & state.window.Node.DOCUMENT_POSITION_FOLLOWING);
    assert.equal([...root.querySelectorAll('button')].filter(item => item.textContent === '文件历史').length, 3);
    assert.ok([...root.querySelectorAll('.eg-change-group')].every(item => item.open));
    const changeList = root.querySelector('.eg-change-list');
    assert.equal(changeList.querySelector('summary').textContent, '3 个文件有修改');
    changeList.open = false;
    await state.view.render();
    assert.equal(root.querySelector('.eg-change-list').open, false);
  } finally { await state.close(); }
});

test('local changes fingerprint only displayed batches and skip collapsed lists on refresh', async () => {
  const state = await fixture();
  try {
    const paths = Array.from({ length: 45 }, (_, i) => ({ path: i + '.md', kind: '新增' }));
    state.setChanges(paths);
    const batches = [];
    state.plugin.engine.reviewStatus = async files => {
      batches.push(files.length);
      return new Map(files.map(file => [file.path, { reviewed: false, fingerprint: file.path }]));
    };
    await requestLocalChanges(state);
    const root = state.view.contentEl;
    const more = root.querySelector('.eg-change-group [aria-label="更多"]');
    assert.deepEqual(batches, [20]);
    more.click(); await delay(20);
    more.click(); await delay(20);
    assert.deepEqual(batches, [20, 20, 5]);
    assert.equal(root.querySelectorAll('.eg-change-group input').length, 45);
    assert.ok(more.hidden);
    root.querySelector('.eg-change-list').open = false;
    await state.view.render();
    assert.deepEqual(batches, [20, 20, 5]);
    assert.equal(root.querySelectorAll('.eg-change-group input').length, 0);
  } finally { await state.close(); }
});

test('file history loads more, filters loaded entries and returns to the previous list position', async () => {
  const state = await fixture();
  try {
    state.setHistory(Array.from({ length: 51 }, (_, index) => ({ oid: `commit-${index}`,
      commit: { message: `revision ${index}`, author: { name: index === 50 ? 'Target Author' : 'Author', timestamp: index + 1 }, parent: [`parent-${index}`] } })));
    await state.view.showPage('历史与恢复', 'note.md');
    assert.match(state.view.contentEl.textContent, /已加载的 20 个版本/);
    const load = [...state.view.contentEl.querySelectorAll('button')].find(item => item.textContent === '继续加载 20 个版本');
    assert.match(state.view.contentEl.querySelector('.eg-history-entry').textContent, /revision 19/);
    const firstSearch = state.view.contentEl.querySelector('input[type="search"]');
    const scope = firstSearch.parentElement.querySelector('[role="status"]');
    assert.equal(scope.hidden, true);
    firstSearch.value = 'Target Author'; firstSearch.dispatchEvent(new state.window.Event('input'));
    assert.equal(scope.hidden, false);
    assert.match(scope.textContent, /已加载的 20 个版本，匹配 0 个/);
    load.getClientRects = () => [{ top: 0 }];
    state.view.contentEl.scrollTop = 100;
    state.view.contentEl.dispatchEvent(new state.window.Event('scroll'));
    await delay(120);
    assert.match(state.view.contentEl.textContent, /已加载的 40 个版本/);
    [...state.view.contentEl.querySelectorAll('button')].find(item => item.textContent === '继续加载 20 个版本').click(); await delay(30);
    assert.match(state.view.contentEl.textContent, /已加载的 51 个版本/);
    const search = state.view.contentEl.querySelector('input[type="search"]');
    search.value = 'Target Author'; search.dispatchEvent(new state.window.Event('input'));
    assert.equal(state.view.contentEl.querySelectorAll('.eg-history-entry').length, 1);
    state.view.contentEl.scrollTop = 128;
    const blurOnDisable = control => Object.defineProperty(control, 'disabled', {
      get: () => control.hasAttribute('disabled'),
      set: disabled => {
        control.toggleAttribute('disabled', disabled);
        if (disabled) control.blur();
      },
    });
    const version = state.view.contentEl.querySelector('.eg-history-entry');
    blurOnDisable(version);
    version.focus(); version.click(); await delay(30);
    assert.ok(state.view.contentEl.querySelector('.eg-detail-pane'));
    assert.match(state.view.contentEl.textContent, /Target Author/);
    const back = [...state.view.contentEl.querySelectorAll('button')].find(item => item.textContent === '返回历史列表');
    assert.ok(state.window.document.activeElement === back, 'opening a version should move keyboard focus to its Back button');
    blurOnDisable(back);
    back.click(); await delay(30);
    assert.equal(state.view.contentEl.querySelector('input[type="search"]').value, 'Target Author');
    assert.equal(state.view.contentEl.scrollTop, 128);
    assert.ok(state.window.document.activeElement === state.view.contentEl.querySelector('.eg-history-entry'), 'returning should focus the opened version');
  } finally { await state.close(); }
});

test('transfer scroll position survives switching between different history revisions', async () => {
  const state = await fixture();
  try {
    state.setHistory(['first', 'second'].map(oid => ({ oid, commit: { message: oid, author: { name: 'Writer', timestamp: 1 }, parent: [] } })));
    await state.view.showPage('历史与恢复', '', 'first');
    state.plugin.engine.transfers.list = async () => [{ id: 'transfer', path: 'note.md', connection: 'cloud', status: '上传中' }];
    await state.view.showPage('传输');
    const channel = state.view.contentEl.querySelector('[data-eg-group="transfer/active/cloud"]');
    channel.open = true;
    await state.view.refreshTransfers();
    assert.equal(state.view.transferRowSignatures.length, 1);
    state.view.contentEl.scrollTop = 76;
    await state.view.showPage('历史与恢复', '', 'second');
    assert.equal(state.view.transferList, undefined);
    assert.equal(state.view.transferRowSignatures.length, 0);
    await state.view.showPage('传输');
    assert.equal(state.view.contentEl.scrollTop, 76);
    await state.view.onClose();
    assert.equal(state.view.scrollPositions.size, 0);
    assert.equal(state.view.groupStates.size, 0);
  } finally { await state.close(); }
});

test('unsupported Desktop merge shows recovery even without per-file conflicts', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.repositoryMode = 'existing';
    state.setTransaction({ phase: 'merge', externalMerge: true, conflicts: [] });
    await state.view.showPage('需要处理');
    const body = state.view.contentEl;
    assert.match(body.textContent, /GitHub Desktop/);
    assert.doesNotMatch(body.textContent, /处理已完成|目前没有需要处理/);
    assert.ok(body.querySelector('[aria-label="继续同步"]'));
  } finally { await state.close(); }
});

test('interrupted synchronization with no conflicts is shown as unfinished', async () => {
  const state = await fixture();
  try {
    state.setTransaction({ phase: 'merge', conflicts: [], resolved: [] });
    await state.view.showPage('需要处理');
    const body = state.view.contentEl;
    assert.match(body.textContent, /上次同步尚未完成/);
    assert.doesNotMatch(body.textContent, /处理已完成/);
    assert.ok(body.querySelector('[aria-label="继续同步"]'));
  } finally { await state.close(); }
});
test('file picker loads one comparison on demand and keeps each file draft', async () => {
  const state = await fixture();
  try {
    const reads = [];
    const versions = state.plugin.engine.conflictVersions;
    state.plugin.engine.conflictVersions = async path => { reads.push(path); return versions(path); };
    state.plugin.cloud = { conflicts: async () => [{ path: 'cloud.md' }], versions: async () => { throw Error('unexpected cloud preview'); } };
    state.setTransaction({ phase: 'conflict', conflicts: ['one.md', 'two.md'] });
    await state.view.showPage('需要处理');
    const root = state.view.contentEl;
    const control = text => [...root.querySelectorAll('button')].find(item => item.textContent === text);
    assert.equal(root.querySelectorAll('.eg-conflict-picker button').length, 3);
    assert.deepEqual(reads, []);
    control('one.md').click(); await delay(20);
    assert.deepEqual(reads, ['one.md']);
    root.querySelector('label.eg-conflict-option').click();
    control('two.md').click(); await delay(20);
    assert.equal(control('应用选择').disabled, true);
    control('one.md').click(); await delay(20);
    assert.equal(root.querySelector('input[data-eg-conflict-choice]').checked, true);
    assert.deepEqual(reads, ['one.md', 'two.md', 'one.md']);
    root.querySelector('[aria-label="one.md 远程"]').click();
    let applied;
    state.plugin.engine.resolveConflicts = async selections => { applied = selections; state.setTransaction({ conflicts: ['two.md'] }); };
    control('应用选择').click(); await delay(30);
    assert.equal(applied.length, 1);
    assert.equal(applied[0].path, 'one.md');
    assert.equal(applied[0].choice, 'remote');
    assert.equal(applied[0].edited, undefined);
  } finally { await state.close(); }
});

test('oversize Git merge shows sizes and waits for an explicit whole-file choice', async () => {
  const state = await fixture();
  try {
    const txn = { phase: 'conflict', ours: 'left', theirs: 'right', conflicts: ['large.md'] };
    state.setTransaction(txn);
    const engine = state.plugin.engine;
    engine.historyFileSize = async ref => (ref === 'left' ? 101 : 100) * 1048576;
    engine.conflictVersions = async () => { throw Error('unexpected conflict read'); };
    let choice;
    engine.resolveMergeSide = async (path, side, expected) => { choice = [path, side, expected.ours]; state.setTransaction(null); };
    await state.view.showPage('需要处理');
    const root = state.view.contentEl;
    assert.match(root.textContent, /101\.00 MiB/);
    const apply = root.querySelector('[aria-label="应用选择"]');
    assert.equal(apply.disabled, true);
    const select = root.querySelector('select');
    select.value = 'remote'; select.dispatchEvent(new select.ownerDocument.defaultView.Event('change'));
    apply.click(); await delay(30);
    assert.deepEqual(choice, ['large.md', 'remote', 'left']);
  } finally { await state.close(); }
});

test('whole-file conflict selection locks for the full sync and retains its draft', async () => {
  const state = await fixture();
  try {
    const p = state.plugin;
    state.setTransaction({ phase: 'conflict', ours: 'left', theirs: 'right', conflicts: ['large.md'] });
    p.engine.historyFileSize = async () => 101 * 1048576;
    await p.openPage('需要处理');
    const editor = state.app.workspace.getLeavesOfType('easynotessync-conflicts')[0].view;
    const root = editor.contentEl;
    const select = root.querySelector('[aria-label="整份文件选择"]');
    const apply = root.querySelector('[aria-label="应用选择"]');
    select.value = 'remote';
    select.dispatchEvent(new state.window.Event('change'));
    assert.equal(apply.disabled, false);
    p.currentSync = Promise.resolve();
    editor.updateSyncControls();
    assert.equal([select.disabled, apply.disabled].every(Boolean), true);
    select.dispatchEvent(new state.window.Event('change'));
    assert.equal(apply.disabled, true);
    p.currentSync = undefined;
    editor.updateSyncControls();
    assert.equal(select.value, 'remote');
    assert.equal(select.disabled || apply.disabled, false);
  } finally { await state.close(); }
});

test('opening an oversize working file conflict reads metadata only and defers the local choice', async () => {
  const state = await fixture();
  try {
    const txn = { id: 'one', phase: 'apply', conflicts: ['recording.wav'] };
    state.setTransaction(txn);
    const engine = state.plugin.engine;
    const stat = { type: 'file', size: 101 * 1048576, mtime: 100, ctime: 10 };
    engine.historyFileSize = async () => null;
    engine.storage.adapter.stat = async () => stat;
    engine.conflictVersions = engine.blob = engine.storage.read = async () => { throw Error('unexpected content read'); };
    let choice;
    engine.resolveApplySide = async (...args) => { choice = args; state.setTransaction(null); };
    await state.view.showPage('需要处理');
    const root = state.view.contentEl;
    assert.match(root.textContent, /101\.00 MiB/);
    assert.equal(choice, undefined);
    const select = root.querySelector('select');
    assert.match(root.textContent, /远程 · 此版本中没有该文件/);
    assert.equal(select.querySelector('[value="remote"]').textContent, '采用远程删除');
    assert.equal(select.querySelector('[value="both"]'), null);
    select.value = 'local'; select.dispatchEvent(new select.ownerDocument.defaultView.Event('change'));
    root.querySelector('[aria-label="应用选择"]').click(); await delay(30);
    assert.deepEqual(choice, ['recording.wav', 'local', txn, 'head', (await engine.previewFileState('recording.wav')).signature]);
  } finally { await state.close(); }
});

test('a stale whole-file choice refreshes the sizes and requires a new selection', async () => {
  const state = await fixture();
  try {
    state.setTransaction({ id: 'one', phase: 'apply', conflicts: ['recording.wav'] });
    const engine = state.plugin.engine;
    let sizeMiB = 101;
    engine.storage.adapter.stat = async () => ({ type: 'file', size: sizeMiB * 1048576, mtime: sizeMiB, ctime: 1 });
    engine.conflictVersions = async () => { throw Error('unexpected preview'); };
    engine.resolveApplySide = async () => { throw Error('冲突内容已发生变化，请刷新页面后重新选择'); };
    await state.view.showPage('需要处理');
    const root = state.view.contentEl;
    const select = root.querySelector('select');
    select.value = 'remote'; select.dispatchEvent(new select.ownerDocument.defaultView.Event('change'));
    sizeMiB = 103;
    root.querySelector('[aria-label="应用选择"]').click(); await delay(30);
    assert.match(root.textContent, /103\.00 MiB/);
    assert.match(root.textContent, /远程 · 4 B/);
    assert.equal(root.querySelector('select').value, '');
    assert.equal(root.querySelector('[aria-label="应用选择"]').disabled, true);
  } finally { await state.close(); }
});

test('cloud conflict metadata shows small attachments in bytes', async () => {
  const state = await fixture();
  try {
    const conflict = { path: 'note.md', local: 'a', remote: 'b', reason: '不同' };
    state.plugin.cloud = {
      conflicts: async () => [conflict],
      versions: async () => ({ conflict, local: null, remote: null, attachments: {
        local: { oid: 'a', size: 1048577 }, remote: { oid: 'b', size: 11 },
      } }),
    };
    await state.plugin.openPage('需要处理');
    const editor = state.app.workspace.getLeavesOfType('easynotessync-conflicts')[0].view;
    assert.match(editor.contentEl.textContent, /大小 11 B/);
    assert.match(editor.contentEl.textContent, /大小 1\.00 MiB/);
  } finally { await state.close(); }
});

test('cloud conflict comparison renders only the changed text hunks', async () => {
  const state = await fixture();
  try {
    const conflict = { path: 'one.md', local: 'a', remote: 'b', reason: '不同' };
    const encode = text => new TextEncoder().encode(text);
    state.plugin.cloud = {
      conflicts: async () => [conflict],
      versions: async () => ({
        conflict, local: encode('shared header\nlocal1\nshared paragraph\nlocal2'),
        remote: encode('shared header\nremote1\nshared paragraph\nremote2'),
      }),
    };
    await state.view.showPage('需要处理');
    const view = state.view.contentEl.querySelector('.eg-cloud-conflict');
    assert.equal(view.querySelectorAll('.eg-cloud-difference').length, 2);
    assert.doesNotMatch(view.textContent, /shared header|shared paragraph/);
    assert.deepEqual([...view.querySelectorAll('pre')].map(item => item.textContent), ['local1\n', 'remote1\n', 'local2', 'remote2']);
    await state.plugin.openSettings(); state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(40);
    assert.ok(state.view.contentEl.querySelector('[aria-label="one.md Local"]'));
    assert.ok(state.view.contentEl.querySelector('[aria-label="one.md Remote"]'));
  } finally { await state.close(); }
});

test('switching cloud files during a preview keeps the latest file and applies mixed hunks', async () => {
  const state = await fixture();
  try {
    const records = ['first.md', 'second.md'].map(path => ({ path, local: 'a', remote: 'b', reason: '不同' }));
    const reads = [];
    let release, started;
    const waiting = new Promise(resolve => { release = resolve; });
    const hasStarted = new Promise(resolve => { started = resolve; });
    const bytes = text => new TextEncoder().encode(text);
    let resolved;
    state.plugin.cloud = {
      conflicts: async () => records,
      versions: async path => {
        reads.push(path);
        if (path === 'first.md') { started(); await waiting; }
        return { conflict: records.find(record => record.path === path), local: bytes('left1\nshared\nleft2'),
          remote: bytes('right1\nshared\nright2') };
      },
      resolve: async (path, choice, expected, edited) => { resolved = [path, choice, expected, new TextDecoder().decode(edited)]; },
    };
    await state.view.showPage('需要处理');
    const root = state.view.contentEl;
    const control = text => [...root.querySelectorAll('button')].find(item => item.textContent === text);
    control('first.md').click(); await hasStarted;
    control('second.md').click(); release(); await delay(25);
    assert.deepEqual(reads, ['first.md', 'second.md']);
    assert.equal(root.querySelector('.eg-cloud-conflict summary').textContent, 'second.md');
    const rows = root.querySelectorAll('.eg-cloud-difference');
    rows[0].querySelector('input[value=remote]').click();
    rows[1].querySelector('input[value=local]').click();
    control('保存处理结果').click(); await delay(25);
    assert.deepEqual(resolved, ['second.md', 'edited', records[1], 'right1\nshared\nleft2']);
  } finally { await state.close(); }
});

test('large picker reveals files in batches and skips superseded Git previews', async () => {
  const state = await fixture();
  try {
    const paths = Array.from({ length: 1000 }, (_, i) => 'change-' + i + '.md');
    state.setTransaction({ conflicts: paths });
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const reads = [];
    const original = state.plugin.engine.conflictVersions;
    state.plugin.engine.conflictVersions = async path => {
      reads.push(path);
      if (path === paths[20]) await pending;
      return original(path);
    };
    await state.view.showPage('需要处理');
    const root = state.view.contentEl;
    const picker = () => root.querySelector('.eg-conflict-picker');
    assert.equal(picker().querySelectorAll('button').length, 21);
    assert.deepEqual(reads, []);
    picker().querySelector('[aria-label="更多"]').click(); await delay(5);
    assert.equal(picker().querySelectorAll('button').length, 41);
    const choose = index => picker().querySelector('[aria-label="' + paths[index] + '"]').click();
    choose(20); await delay(10);
    choose(21); await delay(10);
    choose(22); await delay(10);
    assert.deepEqual(reads, [paths[20]]);
    release(); await delay(15);
    assert.deepEqual(reads, [paths[20], paths[22]]);
    assert.match(root.querySelector('.eg-conflict-file-heading').textContent, /change-22/);
    assert.equal(picker().querySelectorAll('button').length, 41);
  } finally { await state.close(); }
});

test('failed parent scan shows its diagnostic alongside independent cloud choices', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.parentBinding = { root: 'parent' };
    state.plugin.parentConflicts = async () => { throw Error('parent offline'); };
    const conflict = { path: 'cloud.md', local: 'a', remote: 'b' };
    const bytes = text => new TextEncoder().encode(text);
    state.plugin.cloud = { conflicts: async () => [conflict], versions: async () => ({
      conflict, local: bytes('mine'), remote: bytes('theirs'),
    }) };
    conflict.reason = '不同';
    await state.view.showPage('需要处理');
    const root = state.view.contentEl;
    assert.match(root.querySelector('[role=alert]').textContent, /parent offline/);
    assert.equal(root.querySelector('.eg-cloud-conflict summary').textContent, 'cloud.md');
  } finally { await state.close(); }
});

test('editor isolates unavailable inventories and only reports completion after all succeed', async () => {
  const state = await fixture();
  try {
    const records = [{ path: 'cloud.md', reason: '不同', local: 'a', remote: 'b' }];
    state.setTransaction({ conflicts: ['git.md'] });
    state.plugin.cloud = { conflicts: async () => { throw Error('cloud offline'); } };
    await state.plugin.openPage('需要处理');
    const editor = state.app.workspace.getLeavesOfType('easynotessync-conflicts')[0].view;
    const root = editor.contentEl;
    assert.match(root.querySelector('[role=alert]').textContent, /cloud offline/);
    assert.match(root.querySelector('.eg-conflict-file-heading').textContent, /git.md/);
    root.querySelector('[data-eg-conflict-choice]').click();
    const transaction = state.plugin.engine.transaction;
    state.plugin.engine.transaction = async () => { throw Error('journal offline'); };
    state.plugin.cloud = { conflicts: async () => records, versions: async () => ({
      conflict: records[0], local: new TextEncoder().encode('local'), remote: new TextEncoder().encode('remote'),
    }) };
    await editor.render();
    assert.match(root.querySelector('[role=alert]').textContent, /journal offline/);
    assert.match(root.querySelector('.eg-cloud-conflict summary').textContent, /cloud.md/);
    records.pop(); await editor.render();
    assert.doesNotMatch(root.textContent, /没有需要处理的冲突|处理已完成|继续同步/);
    state.plugin.engine.transaction = transaction;
    await editor.render();
    assert.equal(root.querySelector('[data-eg-conflict-choice]').checked, true);
    state.setTransaction({ conflicts: [], resolved: ['git.md'] }); await editor.render();
    assert.match(root.textContent, /处理已完成/);
  } finally { await state.close(); }
});

test('apply and rename failures reload changed versions, retain valid drafts and surface the error', async () => {
  const state = await fixture();
  try {
    let revision = 0;
    let reads = 0;
    const bytes = text => new TextEncoder().encode(text);
    state.plugin.engine.conflictVersions = async () => { reads++; return { local: bytes('mine-' + revision), remote: bytes('theirs'), merged: null }; };
    state.setTransaction({ conflicts: ['note.md'] });
    await state.view.showPage('需要处理');
    const root = state.view.contentEl;
    const choice = () => root.querySelector('[data-eg-conflict-choice]');
    const apply = () => root.querySelector('[aria-label="应用选择"]');
    choice().click();
    state.plugin.engine.resolveConflicts = async () => { throw Error('storage unavailable'); };
    apply().click(); await delay(20);
    assert.equal(reads, 2);
    assert.equal(choice().checked, true);
    assert.ok(state.notices.some(item => item.includes('storage unavailable')));
    state.plugin.engine.keepLocalConflictCopy = async () => { revision++; throw Error('stale revision'); };
    root.querySelector('[aria-label="重命名本机，保留两份"]').click(); await delay(20);
    assert.equal(reads, 3);
    assert.match(root.querySelector('.eg-conflict-file').textContent, /mine-1/);
    assert.equal(choice().checked, false);
    assert.equal(apply().disabled, true);
    assert.ok(state.notices.some(item => item.includes('stale revision')));
  } finally { await state.close(); }
});

test('large comparisons mount the next group of hunks on demand', async () => {
  const state = await fixture();
  try {
    state.setTransaction({ conflicts: ['large.md'] });
    const bytes = side => new TextEncoder().encode(Array.from({ length: 90 }, (_, index) =>
      side + index + '\nshared' + index + '\n').join(''));
    state.plugin.engine.conflictVersions = async () => ({ local: bytes('A'), remote: bytes('B'), merged: null });
    await state.view.showPage('需要处理');
    const root = state.view.contentEl;
    assert.equal(root.querySelectorAll('.eg-conflict-row').length, 40);
    root.querySelector('[data-eg-conflict-all=local]').click();
    const more = root.querySelector('[aria-label="更多"]');
    more.click(); await delay(5);
    assert.equal(root.querySelectorAll('.eg-conflict-row').length, 80);
    assert.equal(root.querySelectorAll('[data-eg-conflict-choice]:checked').length, 80);
    more.click(); await delay(5);
    assert.equal(root.querySelectorAll('.eg-conflict-row').length, 90);
    assert.equal(more.hidden, true);
  } finally { await state.close(); }
});

test('English conflict and comparison views preserve literal file names', async () => {
  const state = await fixture();
  try {
    const conflict = { path: '图片', local: 'a', remote: 'b', reason: '双方内容不同' };
    state.plugin.cloud = { conflicts: async () => [conflict], versions: async () => ({
      conflict, local: new TextEncoder().encode('local'), remote: new TextEncoder().encode('remote'),
    }) };
    await state.plugin.openSettings();
    state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(30);
    await state.view.showPage('需要处理');
    assert.equal(state.view.contentEl.querySelector('.eg-cloud-conflict summary').textContent, '图片');
    state.view.compare('图片', new Uint8Array(), new Uint8Array());
    assert.equal(state.modals.at(-1).titleEl.textContent, '图片');
  } finally { await state.close(); }
});

test('a sync conflict quietly presents one action on the home page', async () => {
  const state = await fixture();
  try {
    state.plugin.engine.sync = async () => {
      state.setTransaction({ phase: 'apply', conflicts: ['image.png'] });
      throw new Error('需要处理冲突');
    };
    state.plugin.records.save = async () => {};
    await state.plugin.synchronize(true);
    await state.view.render();
    assert.equal(state.modals.length, 0);
    const home = state.view.contentEl;
    assert.match(home.textContent, /1 个文件需要处理冲突/);
    const actions = home.querySelectorAll('[aria-label="处理"]');
    assert.equal(actions.length, 1);
    let opened;
    state.plugin.openPage = async page => { opened = page; };
    actions[0].click();
    await delay(10);
    assert.equal(opened, '需要处理');
    assert.equal(home.querySelector('[aria-label="继续同步"]'), null);
  } finally { await state.close(); }
});

test('home keeps the resolution action when another conflict source fails to load', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.parentBinding = { root: 'root', prefix: '' };
    state.plugin.cloud = { conflicts: async () => { throw new Error('cloud offline'); } };
    state.plugin.parentConflicts = async () => ['parent.md'];
    await state.view.render();
    const root = state.view.contentEl;
    assert.match(root.textContent, /网盘冲突读取失败 · .*cloud offline/);
    assert.match(root.textContent, /1 个文件需要处理冲突/);
    assert.equal(root.querySelectorAll('[aria-label="处理"]').length, 1);

    state.plugin.data.settings.parentBinding.root = 'another';
    state.plugin.parentConflicts = async () => { throw new Error('parent unavailable'); };
    state.plugin.cloud.conflicts = async () => [{ path: 'cloud.md' }];
    state.setTransaction({ conflicts: ['git.md'] });
    await state.view.render();
    assert.match(root.textContent, /上级仓库冲突读取失败 · .*parent unavailable/);
    assert.match(root.textContent, /2 个文件需要处理冲突/);
    assert.equal(root.querySelectorAll('[aria-label="处理"]').length, 1);
  } finally { await state.close(); }
});

test('home reads cloud and parent conflicts concurrently', async () => {
  const state = await fixture();
  try {
    let releaseCloud, parentStarted = false;
    state.plugin.cloud = { conflicts: () => new Promise(resolve => { releaseCloud = resolve; }) };
    state.plugin.data.settings.parentBinding = { root: 'root', prefix: '' };
    state.plugin.parentConflicts = async () => { parentStarted = true; return ['parent.md']; };
    const rendering = state.view.render();
    await delay(0);
    const startedBeforeCloudFinished = parentStarted;
    releaseCloud([{ path: 'cloud.md' }]);
    await rendering;
    assert.equal(startedBeforeCloudFinished, true);
    assert.match(state.view.contentEl.textContent, /2 个文件需要处理冲突/);
  } finally { await state.close(); }
});

test('home combines conflict sources and distinguishes an unfinished sync from an external merge', async () => {
  const state = await fixture();
  try {
    const actions = label => state.view.contentEl.querySelectorAll(`[aria-label="${label}"]`).length;
    state.plugin.cloud = { connection: 'drive', conflicts: async () => [{ path: 'shared.md' }, { path: 'cloud.md' }] };
    state.plugin.data.settings.parentBinding = { root: 'root', prefix: '' };
    state.plugin.parentConflicts = async () => ['parent.md'];
    state.setTransaction({ conflicts: ['git.md', 'shared.md'] });
    await state.view.render();
    assert.match(state.view.contentEl.textContent, /4 个文件需要处理冲突/);
    assert.equal(actions('处理'), 1);
    assert.equal(actions('保存并同步') + actions('继续同步'), 0);

    state.plugin.cloud = undefined;
    delete state.plugin.data.settings.parentBinding;
    state.setTransaction({ conflicts: [], externalMerge: true });
    await state.view.render();
    assert.equal(actions('处理'), 1);
    assert.equal(actions('继续同步'), 0);
    state.setTransaction({ conflicts: [] });
    await state.view.render();
    assert.equal(actions('处理'), 0);
    assert.equal(actions('继续同步'), 1);
  } finally { await state.close(); }
});

test('a staged parent merge remains pending after all conflicted paths disappear', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.parentBinding = { root: 'root', prefix: 'vault' };
    state.plugin.parentConflicts = async () => [];
    state.plugin.parentMergePending = async () => true;
    await state.view.render();
    assert.ok(state.view.contentEl.querySelector('[aria-label="处理"]'));
    await state.view.showPage('需要处理');
    assert.match(state.view.contentEl.textContent, /完成合并提交后继续同步/);
    assert.doesNotMatch(state.view.contentEl.textContent, /目前没有需要处理的冲突/);
    state.plugin.parentMergePending = async () => false;
    await state.view.showPage('同步');
    assert.equal(state.view.contentEl.querySelector('[aria-label="处理"]'), null);
  } finally { await state.close(); }
});

test('default diff shows one representation and switches to two columns', async () => {
  const state = await fixture();
  try {
    state.view.compare('note.md', new TextEncoder().encode('old\n'), new TextEncoder().encode('new\n'));
    const modal = state.modals.at(-1);
    assert.equal(modal.contentEl.querySelectorAll('.eg-diff').length, 1);
    assert.equal(modal.contentEl.querySelectorAll('.eg-compare').length, 0);
    const columns = [...modal.contentEl.querySelectorAll('button')].find(item => item.textContent === '双栏比较');
    columns.click();
    assert.equal(modal.contentEl.querySelectorAll('.eg-diff').length, 0);
    assert.equal(modal.contentEl.querySelectorAll('.eg-compare > div').length, 2);
    modal.close();
  } finally { await state.close(); }
});

test('sync destination confirmation uses the tracked remote branch and rechecks it on confirmation', async () => {
  const state = await fixture();
  try {
    const p = state.plugin;
    Object.assign(p.data.settings, { provider: 'github', repository: 'example/notes', branch: 'main' });
    const local = { provider: 'github', repository: 'example/notes', url: 'https://github.com/example/notes.git',
      remote: 'origin', branch: 'work', remoteBranch: 'main' };
    p.engine.existingRepository = async () => ({ ...local });
    assert.equal(await p.verifySyncDestination(true, ''), true);
    local.remoteBranch = 'review';
    assert.equal(await p.verifySyncDestination(true, ''), false);
    const modal = state.modals.at(-1);
    assert.match(modal.contentEl.textContent, /work → origin\/review/);
    local.remoteBranch = 'archive';
    modal.contentEl.querySelector('[aria-label="继续使用插件绑定"]').click();
    await delay(10);
    assert.ok(state.notices.some(note => note.includes('仓库已变化')));
    modal.close();
  } finally { await state.close(); }
});

test('a failed private Git directory check leaves the destination dialog usable and retryable', async () => {
  const state = await fixture();
  try {
    const p = state.plugin;
    Object.assign(p.data.settings, { provider: 'github', repository: 'example/notes', branch: 'main' });
    p.engine.existingRepository = async () => ({ provider: 'github', repository: 'example/other',
      url: 'https://github.com/example/other.git', branch: 'main', remote: 'origin', remoteBranch: 'main' });
    p.engine.storage.adapter.exists = async () => { throw new Error('test storage unavailable'); };
    assert.equal(await p.verifySyncDestination(true, ''), false);
    const dialog = state.modals.at(-1);
    assert.match(dialog.contentEl.textContent, /test storage unavailable/);
    assert.equal(dialog.contentEl.querySelector('[aria-label="移除插件的本地仓库"]'), null);
    dialog.contentEl.querySelector('[aria-label="暂不处理"]').click();
    await delay(0);
    p.engine.storage.adapter.exists = async () => true;
    assert.equal(await p.verifySyncDestination(true, ''), false);
    const reopened = state.modals.at(-1);
    assert.notEqual(reopened, dialog);
    assert.ok(reopened.contentEl.querySelector('[aria-label="移除插件的本地仓库"]'));
    reopened.close();
  } finally { await state.close(); }
});

test('a corrupt transaction still leaves navigation and settings available', async () => {
  const state = await fixture();
  try {
    state.plugin.engine.transaction = async () => { throw new Error('invalid journal'); };
    await state.view.render();
    assert.match(state.view.contentEl.textContent, /同步记录读取失败/);
    assert.ok(state.view.contentEl.querySelector('.eg-main-tabs [aria-label="设置"]'));
    assert.ok(state.commands.some(command => command.id === 'file-history'));
    assert.ok(state.commands.some(command => command.id === 'file-diff'));
    assert.ok(state.commands.some(command => command.id === 'conflicts'));
  } finally { await state.close(); }
});

test('an invalid saved repository leaves the Git settings reachable from the sync page', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.repository = 'invalid';
    await state.view.render();
    assert.match(state.view.contentEl.querySelector('[role="alert"]').textContent, /仓库地址格式不正确/);
    state.view.contentEl.querySelector('.eg-body [aria-label="Git 连接"]').click();
    await state.settingsTab.renderTask;
    assert.equal(state.settingsRoot.querySelector('[data-eg-settings-section="连接与仓库"]').hidden, false);
    assert.ok(state.view.contentEl.querySelector('.eg-main-tabs [aria-label="传输"]'));
  } finally { await state.close(); }
});

test('busy state disables write controls while retaining the current input and draft', async () => {
  const state = await fixture();
  try {
    const input = state.view.contentEl.querySelector('input');
    input.focus(); input.value = 'keep my draft'; input.dispatchEvent(new state.window.Event('input'));
    state.plugin.engine.running = true; state.plugin.engine.status = '正在上传笔记';
    state.view.updateStatus();
    assert.equal(state.view.contentEl.querySelector('input'), input);
    assert.equal(input.value, 'keep my draft');
    assert.ok([...state.view.contentEl.querySelectorAll('[data-eg-operation]')].every(item => item.disabled));
    state.plugin.engine.running = false; state.view.updateStatus(); await delay(20);
    assert.equal(state.view.contentEl.querySelector('input'), input);
    assert.ok([...state.view.contentEl.querySelectorAll('[data-eg-operation]')].every(item => !item.disabled));
  } finally { await state.close(); }
});

test('LFS image previews load on demand and release image URLs on close', async () => {
  const state = await fixture();
  const create = URL.createObjectURL; const revoke = URL.revokeObjectURL;
  const released = [];
  URL.createObjectURL = () => 'blob:test-image'; URL.revokeObjectURL = url => released.push(url);
  try {
    let requests = 0;
    state.plugin.engine.attachment = async () => { requests++; return new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]); };
    const pointer = new TextEncoder().encode(`version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 8\n`);
    state.view.compare('image.png', null, pointer);
    const modal = state.modals.at(-1);
    assert.equal(requests, 0);
    [...modal.contentEl.querySelectorAll('button')].find(item => item.textContent === '下载并预览附件').click(); await delay(20);
    assert.equal(requests, 1); assert.ok(modal.contentEl.querySelector('img'));
    modal.close(); assert.deepEqual(released, ['blob:test-image']);
  } finally { URL.createObjectURL = create; URL.revokeObjectURL = revoke; await state.close(); }
});

test('history restore identifies the selected version and offers result and sync actions', async () => {
  const state = await fixture();
  try {
    const restored = [];
    state.plugin.engine.restore = async (ref, path) => restored.push([ref, path]);
    await state.view.restoreFile('1234567890', 'note.md');
    const confirmation = state.modals.at(-1);
    assert.match(confirmation.contentEl.textContent, /1234567/);
    [...confirmation.contentEl.querySelectorAll('button')].find(item => item.textContent === '确认恢复').click(); await delay(30);
    assert.deepEqual(restored, [['1234567890', 'note.md']]);
    const result = state.modals.at(-1);
    assert.match(result.contentEl.textContent, /查看恢复结果/);
    assert.match(result.contentEl.textContent, /同步恢复结果/);
    result.close();
  } finally { await state.close(); }
});

test('large file restore opens without reading the current attachment into memory', async () => {
  const state = await fixture();
  try {
    state.plugin.engine.storage.adapter.stat = async () => ({ type: 'file', size: 101 * 1048576 });
    state.plugin.engine.historyFileSize = async () => 103 * 1048576;
    state.plugin.engine.storage.read = async () => { throw new Error('whole file read'); };
    state.plugin.engine.blob = async () => { throw new Error('historical content read before confirmation'); };
    await state.view.restoreFile('1234567890', 'video.mp4');
    const dialog = state.modals.at(-1);
    assert.match(dialog.contentEl.textContent, /101\.00 MiB/);
    assert.match(dialog.contentEl.textContent, /103\.00 MiB/);
    assert.equal(dialog.contentEl.querySelector('.eg-compare'), null);
    assert.ok([...dialog.contentEl.querySelectorAll('button')].some(button => button.textContent === '确认恢复'));
  } finally { await state.close(); }
});

test('a slow working file comparison cannot replace a newer selection', async () => {
  const state = await fixture();
  try {
    const shown = [];
    state.view.compare = path => shown.push(path);
    state.plugin.engine.historyFileSize = async () => 2;
    state.plugin.engine.storage.adapter.stat = async () => ({ type: 'file', size: 2 });
    state.plugin.engine.blob = async () => new Uint8Array(2);
    let finishRead;
    let signalRead;
    const started = new Promise(resolve => { signalRead = resolve; });
    state.plugin.engine.storage.read = path => {
      if (path === 'second.md') return Promise.resolve(new Uint8Array(2));
      signalRead();
      return new Promise(resolve => { finishRead = resolve; });
    };
    const pending = state.view.compareCurrent('first.md', 'revision');
    await started;
    await state.view.compareCurrent('second.md', 'revision');
    finishRead(new Uint8Array(2));
    await pending;
    assert.deepEqual(shown, ['second.md']);
  } finally { await state.close(); }
});

for (const preview of ['compareCurrent', 'restoreFile']) test(`closing the view during ${preview} skips the working file and modal`, async () => {
  const state = await fixture();
  try {
    let finish;
    let started;
    const reading = new Promise(resolve => { started = resolve; });
    state.plugin.engine.historyFileSize = async () => 2;
    state.plugin.engine.storage.adapter.stat = async () => ({ type: 'file', size: 2 });
    state.plugin.engine.blob = () => new Promise(resolve => { finish = resolve; started(); });
    state.plugin.engine.storage.read = () => assert.fail('stale working file read');
    const before = state.modals.length;
    const pending = preview === 'restoreFile'
      ? state.view.restoreFile('revision', 'note.md')
      : state.view.compareCurrent('note.md', 'revision');
    await reading;
    await state.view.onClose();
    finish(new Uint8Array(2));
    await pending;
    assert.equal(state.modals.slice(before).some(modal => modal.modalEl.isConnected), false);
  } finally { await state.close(); }
});

test('working comparisons preserve the 100 MiB boundary and skip large historical or current contents', async () => {
  const state = await fixture();
  try {
    const limit = 100 * 1048576;
    let reads = 0;
    state.plugin.engine.storage.read = state.plugin.engine.blob = async () => { reads++; return new Uint8Array(2); };
    for (const [previous, current, expected] of [[limit, limit, 2], [limit + 1, 4, 0], [4, limit + 1, 0], [limit + 1, null, 0]]) {
      state.plugin.engine.historyFileSize = async () => previous;
      state.plugin.engine.storage.adapter.stat = async () => current === null ? null : { type: 'file', size: current };
      reads = 0;
      await state.view.compareCurrent('note.md', 'revision');
      assert.equal(reads, expected);
      state.modals.at(-1).close();
    }
  } finally { await state.close(); }
});

for (const preview of ['compareCurrent', 'restoreFile']) test(`${preview} falls back to sizes when the working file grows during the history read`, async () => {
  const state = await fixture();
  try {
    const engine = state.plugin.engine;
    let size = 5;
    engine.historyFileSize = async () => 5;
    engine.storage.adapter.stat = async () => ({ type: 'file', size });
    engine.blob = async () => {
      size = 101 * 1048576;
      return new Uint8Array(5);
    };
    let reads = 0;
    engine.storage.read = async () => { reads++; return new Uint8Array(5); };
    if (preview === 'compareCurrent') await state.view.compareCurrent('note.md', 'revision');
    else await state.view.restoreFile('revision', 'note.md');
    assert.equal(reads, 0);
    assert.match(state.modals.at(-1).contentEl.textContent, /101\.00 MiB/);
  } finally { await state.close(); }
});

test('desktop working comparisons use a bounded read even if the file changes after the metadata check', async () => {
  const state = await fixture();
  try {
    const engine = state.plugin.engine;
    let size = 7, reads = 0;
    engine.historyFileSize = async () => size;
    engine.storage.adapter.stat = async () => ({ type: 'file', size });
    engine.blob = async () => new Uint8Array(7);
    engine.storage.read = async () => { reads++; return new Uint8Array(7); };
    engine.storage.readNativeRange = async (_path, start, end) => {
      assert.deepEqual([start, end], [0, 7]);
      size = 102 * 1048576;
      return new Uint8Array(7);
    };
    await state.view.compareCurrent('note.md', 'revision');
    assert.equal(reads, 0);
    assert.match(state.modals.at(-1).contentEl.textContent, /102\.00 MiB/);
  } finally { await state.close(); }
});

test('excluded file extensions show sizes without reading file contents', async () => {
  const state = await fixture();
  try {
    let reads = 0;
    state.plugin.engine.historyFileSize = async () => 4;
    state.plugin.engine.storage.adapter.stat = async () => ({ type: 'file', size: 5 });
    state.plugin.engine.storage.read = state.plugin.engine.blob = async () => { reads++; return new Uint8Array(2); };
    await state.view.compareCurrent('paper.PDF', 'revision');
    assert.equal(reads, 0);
    assert.match(state.modals.at(-1).contentEl.textContent, /不显示内容差异/);
    state.modals.at(-1).close();
    state.plugin.data.settings.diffExtensions = 'md,pdf,png';
    await state.view.compareCurrent('paper.PDF', 'revision');
    assert.equal(reads, 2);
  } finally { await state.close(); }
});

test('unknown current sizes skip content reads in history comparison and restore preview', async () => {
  const state = await fixture();
  try {
    const engine = state.plugin.engine;
    engine.historyFileSize = async () => 4;
    engine.storage.read = engine.blob = async () => { throw new Error('unexpected preview read'); };
    for (const stat of [undefined, async () => ({ type: 'file', size: NaN }), async () => ({ type: 'folder', size: 0 })]) {
      engine.storage.adapter.stat = stat;
      await state.view.compareCurrent('note.md', 'revision');
      assert.match(state.modals.at(-1).contentEl.textContent, /大小未知/);
      state.modals.at(-1).close();
      await state.view.restoreFile('revision', 'note.md');
      assert.match(state.modals.at(-1).contentEl.textContent, /大小未知/);
      state.modals.at(-1).close();
    }
  } finally { await state.close(); }
});

test('Git preview defaults to fixed, follows routing on request and retains the fixed limit', async () => {
  const state = await fixture();
  try {
    await state.plugin.openSettings('连接与仓库');
    const input = [...state.settingsRoot.querySelectorAll('.setting-item')].find(row => row.textContent.includes('Git 差异预览上限')).querySelector('input');
    assert.equal(input.value, '100');
    const settings = state.plugin.data.settings;
    settings.storageRules = [{ id: 'notes', name: 'notes', enabled: true, pattern: '**/*.md', channel: 'git', sizeCondition: '(,50]' },
      { id: 'rest', name: 'rest', enabled: true, pattern: '', channel: 'cloud' }];
    settings.routingMarginMB = 0;
    const mode = state.settingsRoot.querySelector('[aria-label="预览模式"]');
    assert.equal(mode.value, 'fixed');
    const row = input.closest('.setting-item');
    assert.match(row.textContent, /超过输入的上限/);
    const persist = state.plugin.persist.bind(state.plugin);
    let writes = 0;
    state.plugin.persist = async () => { writes++; await persist(); };
    for (const value of ['1', '12']) {
      input.value = value; input.dispatchEvent(new state.window.Event('input'));
    }
    assert.equal(writes, 0);
    input.dispatchEvent(new state.window.KeyboardEvent('keydown', { key: 'Enter' }));
    input.dispatchEvent(new state.window.Event('blur')); await delay(5);
    assert.equal(writes, 1);
    for (const invalid of ['', '0', '-3', '1.5']) {
      input.value = invalid; input.dispatchEvent(new state.window.Event('blur'));
      assert.equal(input.value, '12');
    }
    mode.value = 'rules'; mode.dispatchEvent(new state.window.Event('change')); await delay(5);
    assert.ok(input.hidden);
    assert.doesNotMatch(row.textContent, /上限（MiB）/);
    assert.match(row.textContent, /仅预览分配给 Git/);
    const panel = state.view.contentEl.createDiv();
    for (const [path, mib, summary] of [['note.md', 50, false], ['note.md', 51, true], ['video.mp4', 1, true]]) {
      assert.equal(state.view.sizeOnly(path, [mib * 1048576], ['当前内容'], panel), summary);
    }
    const currentRules = settings.storageRules;
    Object.defineProperty(settings, 'storageRules', { configurable: true, get() { throw Error('unexpected routing lookup'); } });
    try {
      assert.equal(state.view.sizeOnly('note.md', [1, 101 * 1048576], ['之前', '当前'], panel), true);
      assert.equal(state.view.sizeOnly('note.md', [undefined], ['当前'], panel), true);
    } finally {
      Object.defineProperty(settings, 'storageRules', { configurable: true, enumerable: true, writable: true, value: currentRules });
    }
    settings.storageRules = [];
    assert.equal(state.view.sizeOnly('note.md', [101 * 1048576], ['当前内容'], panel), true);
    mode.value = 'fixed'; mode.dispatchEvent(new state.window.Event('change')); await delay(5);
    assert.equal(input.hidden, false); assert.equal(input.value, '12');
    assert.equal(state.view.sizeOnly('note.md', [13 * 1048576], ['当前内容'], panel), true);
    state.plugin.persist = async () => { throw new Error('settings write failed'); };
    input.value = '9'; input.dispatchEvent(new state.window.Event('blur')); await delay(5);
    assert.equal(input.value, '12'); assert.equal(settings.gitPreviewLimitMiB, 12);
    mode.value = 'rules'; mode.dispatchEvent(new state.window.Event('change')); await delay(5);
    assert.equal(mode.value, 'fixed'); assert.equal(input.hidden, false);
    assert.match(row.textContent, /超过输入的上限/);
    state.plugin.persist = persist;
    mode.value = 'rules'; mode.dispatchEvent(new state.window.Event('change')); await delay(5);
    assert.match(row.textContent, /当前没有启用规则/);
  } finally { await state.close(); }
});

test('working preview follows active Git routes before reading either version', async () => {
  const state = await fixture();
  try {
    const { engine, data } = state.plugin;
    data.settings.gitPreviewFollowRules = true;
    data.settings.diffExtensions = 'md,bin';
    data.settings.routingMarginMB = 0;
    const notes = { id: 'notes', name: 'Notes', channel: 'git', enabled: true, pattern: '**/*.md' };
    let reads = 0;
    engine.storage.read = engine.blob = async () => { reads++; return new Uint8Array(1); };
    for (const [rules, filename, size, expected] of [
      [[notes], 'note.md', 10, 2],
      [[notes], 'archive.bin', 10, 0],
      [[{ ...notes, enabled: false }], 'archive.bin', 10, 2],
      [[], 'archive.bin', 101 * 1048576, 0],
    ]) {
      data.settings.storageRules = rules;
      engine.historyFileSize = async () => size;
      engine.storage.adapter.stat = async () => ({ type: 'file', size });
      reads = 0;
      await state.view.compareCurrent(filename, 'revision');
      assert.equal(reads, expected);
      state.modals.at(-1).close();
    }
  } finally { await state.close(); }
});

test('fixed preview compares at the exact byte limit and skips both content reads if either version exceeds it', async () => {
  const state = await fixture();
  try {
    const { engine, data } = state.plugin;
    data.settings.gitPreviewLimitMiB = 2;
    const limit = 2 * 1048576;
    let reads = 0;
    engine.storage.read = engine.blob = async () => { reads++; return new Uint8Array(1); };
    for (const [previous, current, expected] of [[limit, limit, 2], [limit + 1, limit, 0], [limit, limit + 1, 0]]) {
      engine.historyFileSize = async () => previous;
      engine.storage.adapter.stat = async () => ({ type: 'file', size: current });
      reads = 0;
      await state.view.compareCurrent('note.md', 'revision');
      assert.equal(reads, expected);
      if (expected === 0) {
        const labels = [...state.modals.at(-1).contentEl.querySelectorAll('p')].map(p => p.textContent);
        assert.deepEqual(labels, [previous > limit ? '所选历史版本 · > 2 MiB' : '所选历史版本 · 2.00 MiB',
          current > limit ? '当前内容 · > 2 MiB' : '当前内容 · 2.00 MiB']);
      }
      state.modals.at(-1).close();
    }
  } finally { await state.close(); }
});

test('two historical versions can be selected for comparison', async () => {
  const state = await fixture();
  try {
    const entries = ['start', 'end'].map(oid => ({ oid, commit: { message: oid, author: { name: 'Author', timestamp: 1 }, parent: ['parent'] } }));
    state.setHistory(entries);
    const comparisons = [];
    state.plugin.engine.comparison = async (path, before, after) => {
      comparisons.push([path, before, after]);
      return { previous: new TextEncoder().encode('before'), current: new TextEncoder().encode('after') };
    };
    await state.view.showPage('历史与恢复');
    const start = state.view.contentEl.querySelector('button[aria-label="设为比较起点"]');
    assert.equal(start.textContent, '起点');
    assert.equal(start.getAttribute('aria-describedby'), start.parentElement.querySelector('.eg-history-meta').id);
    start.click(); await delay(30);
    [...state.view.contentEl.querySelectorAll('.eg-history-entry')].find(item => item.textContent.startsWith('end')).click(); await delay(30);
    assert.deepEqual(comparisons.at(-1), ['note.md', 'start', 'end']);
    assert.match(state.view.contentEl.textContent, /比较 start → end/);
  } finally { await state.close(); }
});

test('typing in loaded history keeps matching rows and restores chronological order when search clears', async () => {
  const state = await fixture();
  try {
    const entries = Array.from({ length: 200 }, (_, i) => ({ oid: String(i), commit: {
      message: (i % 2 ? '笔记-' : '代码-') + i, author: { name: 'Writer', timestamp: i }, parent: [] } }));
    state.plugin.engine.historyPage = async () => ({ entries, hasMore: false });
    await state.view.showPage('历史与恢复');
    const root = state.view.contentEl;
    const rows = () => [...root.querySelectorAll('.eg-history-entry')];
    const initial = rows();
    const search = root.querySelector('.eg-history-search');
    for (const text of ['笔', '笔记', '笔记-']) {
      search.value = text; search.dispatchEvent(new state.window.Event('input'));
      const matches = rows();
      assert.equal(matches.length, 100);
      matches.forEach((row, i) => assert.equal(row, initial[i * 2]));
    }
    search.value = ''; search.dispatchEvent(new state.window.Event('input'));
    assert.deepEqual(rows().map(row => row.textContent), initial.map(row => row.textContent));
  } finally { await state.close(); }
});

test('history combines author and inclusive calendar date filters', async () => {
  const state = await fixture();
  try {
    state.setHistory([
      { oid: 'one', commit: { message: 'first', author: { name: 'A', timestamp: new Date('2026-10-31T12:00:00').getTime() / 1000 }, parent: [] } },
      { oid: 'two', commit: { message: 'second', author: { name: 'B', timestamp: new Date('2026-11-01T12:00:00').getTime() / 1000 }, parent: [] } },
      { oid: 'three', commit: { message: 'third', author: { name: 'A', timestamp: new Date('2026-11-01T23:59:59').getTime() / 1000 }, parent: [] } },
      { oid: 'four', commit: { message: 'next midnight', author: { name: 'A', timestamp: new Date('2026-11-02T00:00:00').getTime() / 1000 }, parent: [] } },
    ]);
    await state.view.showPage('历史与恢复');
    const author = state.view.contentEl.querySelector('[aria-label="按作者筛选"]');
    author.value = 'A'; author.dispatchEvent(new state.window.Event('change'));
    const from = state.view.contentEl.querySelector('[aria-label="起始日期"]');
    const to = state.view.contentEl.querySelector('[aria-label="结束日期"]');
    from.value = '2026-11-01'; to.value = '2026-11-01';
    from.dispatchEvent(new state.window.Event('change')); to.dispatchEvent(new state.window.Event('change'));
    assert.equal(state.view.contentEl.querySelectorAll('.eg-history-entry').length, 1);
    assert.match(state.view.contentEl.querySelector('.eg-history-entry').textContent, /third/);
    from.value = '2026-11-03'; from.dispatchEvent(new state.window.Event('change'));
    assert.match(state.view.contentEl.textContent, /起始日期不能晚于结束日期/);
    from.value = ''; from.dispatchEvent(new state.window.Event('change'));
    assert.equal(to.min, '');
    assert.equal(state.view.contentEl.querySelectorAll('.eg-history-entry').length, 2);
  } finally { await state.close(); }
});

test('cloud-only overview offers cloud sync and skips Git summaries and actions', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.repository = '';
    state.plugin.cloud = { connection: 'Dropbox', conflicts: async () => [] };
    let reads = 0, syncs = 0;
    state.plugin.engine.state = async () => { reads++; throw Error('unexpected Git status'); };
    state.plugin.synchronize = async manual => { assert.equal(manual, true); syncs++; };
    await state.view.render();
    const root = state.view.contentEl;
    assert.match(root.textContent, /Dropbox/);
    assert.doesNotMatch(root.textContent, /检查远程更新|查看本地改动|提交说明|仅保存到本地历史/);
    const sync = [...root.querySelectorAll('button')].find(b => b.textContent === '同步网盘');
    assert.ok(sync); sync.click(); await delay(0);
    assert.equal(syncs, 1);
    state.plugin.engine.running = true;
    await state.view.render();
    const busy = [...root.querySelectorAll('button')].find(b => b.disabled && b.dataset.egOperation === 'true');
    assert.ok(busy);
    await state.view.updateSummary();
    assert.equal(reads, 0);
  } finally { await state.close(); }
});

test('outgoing status opens versions and their changed files', async () => {
  const state = await fixture();
  try {
    state.plugin.engine.state = async () => ({ localChanges: 1, outgoing: 1, incoming: 0, remoteCheckedAt: 1, conflicts: 0 });
    state.plugin.engine.versionPage = async () => ({ entries: [{ oid: 'outgoing', commit: { message: 'saved note', author: { name: 'Author', timestamp: 1 }, parent: ['parent'] } }], hasMore: false });
    await state.view.render();
    [...state.view.contentEl.querySelectorAll('button')].find(item => item.textContent.includes('待上传')).click(); await delay(30);
    const modal = state.modals.at(-1);
    assert.match(modal.contentEl.textContent, /saved note/);
    [...modal.contentEl.querySelectorAll('button')].find(item => item.textContent.startsWith('查看修改')).click(); await delay(30);
    assert.ok([...modal.contentEl.querySelectorAll('button')].some(item => item.textContent === 'note.md'));
    modal.close();
  } finally { await state.close(); }
});

test('pending commit pages load on demand and reuse previously visited pages', async () => {
  const state = await fixture();
  try {
    let reads = 0;
    const entry = n => ({ oid: String(n), commit: { message: 'commit ' + n, author: { name: 'A', timestamp: n }, parent: [] } });
    state.plugin.engine.versionPage = async () => ({
      entries: Array.from({ length: 20 }, (_, i) => entry(i)), hasMore: true,
      nextPage: async count => { assert.equal(count, 20); reads++; return { entries: [entry(20)], hasMore: false }; }
    });
    await state.view.showVersions('outgoing');
    const modal = state.modals.at(-1);
    const click = label => [...modal.contentEl.querySelectorAll('button')].find(b => b.textContent === label).click();
    assert.equal(reads, 0);
    assert.equal(modal.contentEl.querySelectorAll('.eg-history').length, 20);
    click('下一页'); await delay(0);
    assert.equal(modal.contentEl.querySelectorAll('.eg-history').length, 1);
    click('上一页'); await delay(0); click('下一页'); await delay(0);
    assert.equal(reads, 1);
    assert.match(modal.contentEl.textContent, /commit 20/);
  } finally { await state.close(); }
});

test('pending version file lists bound visible paths and discard previews after navigation or close', async () => {
  const state = await fixture();
  try {
    const engine = state.plugin.engine;
    engine.versionPage = async () => ({ entries: [{ oid: 'next', commit: { message: 'batch', author: { name: 'Author', timestamp: 1 }, parent: ['prev'] } }], hasMore: false });
    engine.changedFiles = async () => Array.from({ length: 43 }, (_, i) => `file-${i}.md`);
    let finishSize;
    const size = new Promise(resolve => { finishSize = resolve; });
    engine.historyFileSize = () => size;
    let reads = 0, finishComparison;
    engine.comparison = async () => { reads++; return new Promise(resolve => { finishComparison = resolve; }); };
    await state.view.showVersions('incoming');
    const modal = state.modals.at(-1);
    const buttons = () => [...modal.contentEl.querySelectorAll('button')];
    const click = label => buttons().find(b => b.textContent === label).click();
    click('查看修改 next'); await delay(0);
    assert.equal(buttons().filter(b => b.textContent.startsWith('file-')).length, 20);
    click('file-0.md'); click('下一页'); finishSize(1); await delay(0);
    assert.equal(reads, 0);
    click('下一页');
    assert.equal(buttons().filter(b => b.textContent.startsWith('file-')).length, 3);
    click('file-42.md'); await delay(0);
    assert.equal(reads, 1);
    const before = state.modals.length;
    modal.close(); finishComparison({ previous: null, current: null }); await delay(0);
    assert.equal(state.modals.length, before);
  } finally { await state.close(); }
});

test('review checkbox saves the fingerprint of the displayed change', async () => {
  const state = await fixture();
  try {
    await requestLocalChanges(state);
    const saved = [];
    state.plugin.engine.markReviewed = async (...args) => saved.push(args);
    const checkbox = state.view.contentEl.querySelector('[aria-label="标记已查看 note.md"]');
    checkbox.checked = true; checkbox.dispatchEvent(new state.window.Event('change')); await delay(20);
    assert.deepEqual(saved, [['note.md', 'before/after', true]]);
    state.plugin.engine.markReviewed = async () => { throw new Error('write failed'); };
    checkbox.checked = false; checkbox.dispatchEvent(new state.window.Event('change')); await delay(20);
    assert.equal(checkbox.checked, true);
    assert.ok(state.commands.some(command => command.id === 'selection-history'));
  } finally { await state.close(); }
});

test('removed local exclusions are backed up and automatic sync is paused', async () => {
  const state = await fixture({}, { settingsVersion: 5, settings: { exclude: 'private/', excludeRegex: '^secret/', autoSync: true, syncOnOpen: true } });
  try {
    await state.plugin.openSettings('文件与附件');
    assert.equal(state.plugin.data.previousLocalExclusions.rules, 'private/');
    assert.equal(state.plugin.data.previousLocalExclusions.regex, '^secret/');
    assert.equal(state.plugin.data.settings.exclude, '');
    assert.equal(state.plugin.data.settings.excludeRegex, '');
    assert.equal(state.plugin.data.settings.autoSync, false);
    assert.equal(state.plugin.data.settings.syncOnOpen, false);
    assert.match(state.settingsRoot.textContent, /旧本机忽略已停用并备份/);
  } finally { await state.close(); }
});

test('home scans once on request and settings defer exclusion scans until requested', async () => {
  const state = await fixture();
  try {
    let scans = 0;
    state.plugin.engine.changes = async () => { scans++; return []; };
    await state.view.render();
    assert.equal(scans, 0);
    await requestLocalChanges(state);
    assert.equal(scans, 1);
    let previews = 0; let sources = 0;
    state.plugin.engine.exclusionPreview = async () => { previews++; return []; };
    state.plugin.engine.ignoreSources = async () => { sources++; return []; };
    await state.plugin.openSettings('文件与附件');
    assert.equal(previews, 0); assert.equal(sources, 0);
    await visitSettingsSection(state, '连接与仓库');
    [...state.settingsRoot.querySelectorAll('button')].find(item => item.textContent === '查看共享规则').click(); await delay(30);
    assert.equal(sources, 1);
  } finally { await state.close(); }
});

test('file notifications coalesce while an earlier refresh is still scanning', async () => {
  const state = await fixture();
  try {
    await requestLocalChanges(state);
    let release; const gate = new Promise(resolve => { release = resolve; });
    let scans = 0;
    state.plugin.engine.changes = async () => { scans++; if (scans === 1) await gate; return []; };
    state.view.refreshFiles(); await delay(10);
    state.view.refreshFiles(); state.view.refreshFiles(); await delay(10);
    assert.equal(scans, 1);
    release(); await delay(50);
    assert.equal(scans, 2);
  } finally { await state.close(); }
});

test('parent-bound history keeps comparisons and sync available while omitting private history writes', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.parentBinding = { root: '/parent', prefix: 'notes', remote: 'origin', remoteBranch: 'main' };
    await state.view.render();
    const root = state.view.contentEl;
    assert.ok(root.querySelector('[aria-label="保存并同步"]'));
    assert.ok(!root.querySelector('[aria-label="仅保存到本地历史"]'));
    state.setHistory([{ oid: 'old', commit: { message: 'edit', author: { name: 'Writer', timestamp: 1 }, parent: [] } }]);
    state.view.selectedCommit = 'old';
    await state.view.showPage('历史与恢复');
    assert.match(root.textContent, /note\.md/);
    assert.ok(!root.querySelector('[aria-label="恢复此文件"]'));
  } finally { await state.close(); }
});

test('leaving a history revision cancels its pending changed-file listing', async () => {
  const state = await fixture();
  try {
    state.setHistory([{ oid: 'bulk', commit: { message: 'bulk', author: { name: 'Writer', timestamp: 1 }, parent: ['base'] } }]);
    let started;
    const ready = new Promise(resolve => { started = resolve; });
    state.plugin.engine.changedFileEntries = (_before, _after, _path, signal) => new Promise((_resolve, reject) => {
      started(signal);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const opening = state.view.showPage('历史与恢复', '', 'bulk');
    const signal = await ready;
    await state.view.showPage('传输');
    await opening;
    assert.equal(signal.aborted, true);
  } finally { await state.close(); }
});

test('a large commit pages changed files without rereading Git or opening previews', async () => {
  const state = await fixture();
  try {
    state.setHistory([{ oid: 'bulk', commit: { message: 'bulk', author: { name: 'Writer', timestamp: 1 }, parent: ['base'] } }]);
    let reads = 0;
    state.plugin.engine.changedFileEntries = async () => {
      reads++;
      return Array.from({ length: 1000 }, (_, i) => ({ path: 'note-' + i + '.md', kind: '新增', currentOid: 'blob', previousOid: null }));
    };
    await state.view.showPage('历史与恢复', '', 'bulk');
    const panel = state.view.contentEl.querySelector('.eg-detail-pane');
    const rows = () => [...panel.querySelectorAll('.eg-row')];
    let previews = 0;
    state.plugin.engine.historyFileSize = async () => { previews++; return 101 * 1048576; };
    assert.equal(rows().length, 20);
    panel.querySelector('[aria-label="下一页"]').click(); await delay(0);
    assert.equal(rows().length, 20);
    assert.match(rows()[0].textContent, /note-20\.md/);
    panel.querySelector('[aria-label="上一页"]').click(); await delay(0);
    assert.match(rows()[0].textContent, /note-0\.md/);
    assert.equal(reads, 1);
    assert.equal(previews, 0);
    panel.querySelector('[aria-label="下一页"]').click(); await delay(0);
    rows()[0].querySelector('[aria-label="查看本次修改"]').click(); await delay(20);
    const reopened = state.view.contentEl.querySelector('.eg-detail-pane');
    assert.equal(reopened.querySelectorAll('.eg-row').length, 20);
    assert.match(reopened.querySelector('.eg-row').textContent, /note-20\.md/);
    assert.match(reopened.textContent, /101\.00 MiB/);
  } finally { await state.close(); }
});

test('the shallow boundary shows metadata and compares only against an available baseline', async () => {
  const state = await fixture();
  try {
    state.setHistory([{ oid: 'oldest', commit: { message: 'retained title', author: { name: 'Writer', timestamp: 1 }, parent: ['missing'] } }]);
    const reads = [];
    state.plugin.engine.isHistoryBoundary = async oid => oid === 'oldest';
    state.plugin.engine.changedFileEntries = async (from, to) => { reads.push([from, to]); return []; };
    await state.view.showPage('历史与恢复', '', 'oldest');
    assert.match(state.view.contentEl.textContent, /更早版本未保存在本机/);
    assert.deepEqual(reads, []);
    state.view.comparisonStart = 'newer';
    await state.view.render();
    assert.deepEqual(reads, [['newer', 'oldest']]);
  } finally { await state.close(); }
});

test('history uses the existing first-parent difference to offer a deleted file restore', async () => {
  const state = await fixture();
  try {
    state.setHistory([{ oid: 'deleted', commit: { message: 'delete', author: { name: 'Writer', timestamp: 1 }, parent: ['parent'] } }]);
    state.plugin.engine.changedFileEntries = async () => [{ path: 'note.md', kind: '删除', previousOid: 'blob', currentOid: null }];
    let treeReads = 0;
    state.plugin.engine.committedFiles = async () => { treeReads++; return []; };
    await state.view.showPage('历史与恢复', '', 'deleted');
    assert.ok(state.view.contentEl.querySelector('[aria-label="恢复删除前内容"]'));
    assert.equal(treeReads, 0);
  } finally { await state.close(); }
});

test('leaving history during file discovery skips the obsolete comparison', async () => {
  const state = await fixture();
  try {
    state.setHistory([{ oid: 'selected', commit: { message: 'edit', author: { name: 'Writer', timestamp: 1 }, parent: [] } }]);
    let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    state.plugin.engine.changedFileEntries = () => { entered(); return new Promise(resolve => { release = resolve; }); };
    let reads = 0;
    state.plugin.engine.comparison = async () => { reads++; return { previous: null, current: null }; };
    const loading = state.view.showPage('历史与恢复', 'large.pdf', 'selected');
    await started;
    await state.view.showPage('传输');
    release([{ path: 'large.pdf', currentOid: 'blob', previousOid: null, kind: '新增' }]);
    await loading;
    assert.equal(reads, 0);
    assert.ok(state.view.contentEl.querySelector('.eg-transfer-list'));
  } finally { await state.close(); }
});

test('restoring a deletion uses its original parent when comparing arbitrary versions', async () => {
  const state = await fixture();
  try {
    state.setHistory([{ oid: 'deletion', commit: { message: 'delete', author: { name: 'Author', timestamp: 1 }, parent: ['actual-parent'] } }]);
    state.view.selectedCommit = 'deletion'; state.view.comparisonStart = 'unrelated-start';
    state.plugin.engine.comparison = async () => ({ previous: new TextEncoder().encode('old'), current: null });
    const restored = [];
    state.view.restoreFile = async (ref, path) => restored.push([ref, path]);
    await state.view.showPage('历史与恢复');
    [...state.view.contentEl.querySelectorAll('button')].find(item => item.textContent === '恢复删除前内容').click(); await delay(20);
    assert.deepEqual(restored, [['actual-parent', 'note.md']]);
  } finally { await state.close(); }
});

test('file and folder menus retain Git ignore without the removed local exclusion action', async () => {
  const state = await fixture();
  try {
    for (const [Type, title] of [[state.TFolder, '忽略此文件夹'], [state.TFile, '忽略此文件']]) {
      const titles = [];
      const file = new Type(); file.path = 'notes';
      const menu = { addItem(callback) { callback({ setTitle(value) { titles.push(value); return this; }, setIcon() { return this; }, onClick() { return this; } }); } };
      state.events.get('file-menu')(menu, file);
      assert.ok(titles.includes(title)); assert.ok(!titles.includes('取消本机忽略'));
    }
  } finally { await state.close(); }
});

test('commands and file menus change language without duplicating commands', async () => {
  const state = await fixture();
  try {
    const titles = () => {
      const values = []; const file = new state.TFile(); file.path = 'notes.md';
      const menu = { addItem(callback) { callback({ setTitle(value) { values.push(value); return this; }, setIcon() { return this; }, onClick() { return this; } }); } };
      state.events.get('file-menu')(menu, file); return values;
    };
    assert.ok(titles().includes('查看当前笔记历史'));
    const count = state.commands.length;
    await state.plugin.openSettings();
    state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(30);
    assert.ok(titles().includes('Open current note history'));
    assert.equal(state.commands.length, count);
    assert.equal(state.commands.find(command => command.id === 'file-history').name, 'Open current note history');
    state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(30);
    assert.equal(state.commands.length, count);
    assert.equal(state.commands.find(command => command.id === 'file-history').name, '查看当前笔记历史');
  } finally { await state.close(); }
});

test('file history menu reports failures instead of leaving an unhandled promise', async () => {
  const state = await fixture();
  try {
    const file = new state.TFile(); file.path = 'notes.md'; let action;
    const menu = { addItem(callback) { let title = ''; callback({
      setTitle(value) { title = value; return this; }, setIcon() { return this; },
      onClick(value) { if (title === '查看当前笔记历史') action = value; return this; },
    }); } };
    state.plugin.openPage = async () => { throw new Error('history unavailable'); };
    state.events.get('file-menu')(menu, file); action(); await delay(20);
    assert.ok(state.notices.some(notice => notice.includes('history unavailable')));
  } finally { await state.close(); }
});

test('tracked ignore dialog explains remote removal and requires the explicit stop action', async () => {
  const state = await fixture();
  try {
    const stopped = [];
    state.plugin.engine.stopTracking = async (...args) => stopped.push(args);
    state.plugin.open = async () => state.view;
    await state.plugin.ignoreDialog('note.md');
    const modal = state.modals.at(-1);
    assert.match(modal.contentEl.textContent, /远程分支将移除这些文件/);
    assert.match(modal.contentEl.textContent, /使用 EasyNotesSync 同步的设备会保留已有副本/);
    assert.equal(stopped.length, 0);
    [...modal.contentEl.querySelectorAll('button')].find(item => item.textContent === '确认停止跟踪并保留本地文件').click(); await delay(30);
    assert.deepEqual(stopped, [['note.md', false]]);
  } finally { await state.close(); }
});

test('shared ignore editor writes against the opened version', async () => {
  const state = await fixture();
  try {
    const saved = [];
    state.plugin.open = async () => state.view;
    state.plugin.engine.updateIgnoreFile = async (path, expected, text) => saved.push([path, new TextDecoder().decode(expected), text]);
    await state.plugin.editIgnoreFile('.gitignore');
    const modal = state.modals.at(-1);
    modal.contentEl.querySelector('textarea').value = '/notes/\n';
    [...modal.contentEl.querySelectorAll('button')].find(item => item.textContent === '保存共享规则').click(); await delay(30);
    assert.deepEqual(saved, [['.gitignore', 'new\n', '/notes/\n']]);
  } finally { await state.close(); }
});

test('a later conflict or changed source resets the affected selections', async () => {
  const state = await fixture();
  try {
    state.setTransaction({ id: 'first', conflicts: ['note.md'] }); await state.view.showPage('需要处理');
    state.view.contentEl.querySelector('.eg-conflict-option').click();
    state.setTransaction({ id: 'second', conflicts: ['note.md'] }); await state.view.render();
    assert.equal(state.view.contentEl.querySelectorAll('input:checked').length, 0);
    state.view.contentEl.querySelector('.eg-conflict-option').click();
    state.plugin.engine.conflictVersions = async () => ({ local: new TextEncoder().encode('changed'), remote: null, merged: null });
    await state.view.render();
    assert.equal(state.view.contentEl.querySelectorAll('input:checked').length, 0);
  } finally { await state.close(); }
});

test('a settings save failure preserves successful sync status and finalizes its record', async () => {
  const state = await fixture();
  try {
    const records = [];
    state.plugin.records.save = async record => records.push({ ...record });
    state.plugin.engine.sync = async () => { state.plugin.engine.status = '同步完成'; };
    state.plugin.saveData = async () => { throw new Error('settings storage failed'); };
    await state.plugin.synchronize(true);
    assert.equal(records.at(-1).result, 'success');
    assert.ok(records.at(-1).finishedAt);
    assert.equal(state.plugin.data.settings.retryPending, false);
    assert.ok(state.notices.some(item => item.includes('设置保存失败')));
  } finally { await state.close(); }
});

test('overview reflects current changes and cached remote state while preserving failures', async () => {
  const state = await fixture();
  try {
    state.plugin.engine.status = '同步完成';
    const snapshot = { localChanges: 1, outgoing: 0, incoming: 0, remoteCheckedAt: Date.now(), conflicts: 0 };
    state.plugin.engine.state = async () => snapshot;
    const status = () => state.view.contentEl.querySelector('.eg-status').textContent;
    await state.view.render();
    assert.equal(status(), '有修改等待保存并同步');
    snapshot.localChanges = 0; snapshot.outgoing = 2;
    await state.view.render();
    assert.equal(status(), '本地历史已保存，等待上传');
    snapshot.incoming = 1;
    await state.view.render();
    assert.equal(status(), '本机与远程都有更新，等待同步');
    snapshot.outgoing = 0;
    await state.view.render();
    assert.equal(status(), '有远程更新等待同步');
    snapshot.incoming = 0;
    await state.view.render();
    assert.equal(status(), '与上次检查的远程版本一致');
    state.plugin.data.settings.retryPending = true;
    state.plugin.engine.status = '上传失败，请重试';
    await state.view.render();
    assert.equal(status(), '上传失败，请重试');
  } finally { await state.close(); }
});

test('navigation keeps four destinations and reserves conflict actions for the home summary', async () => {
  const state = await fixture();
  try {
    const navigation = state.view.contentEl.querySelector('.eg-main-tabs');
    assert.equal(navigation.querySelectorAll('button svg').length, 4);
    assert.equal(navigation.querySelector('[data-tab="需要处理"]'), null);
    assert.equal(state.view.contentEl.querySelector('[aria-label="处理"]'), null);
    assert.equal(navigation.querySelector('[aria-label="日志"]'), null);
    assert.equal(state.commands.some(command => command.id === 'logs'), false);
  } finally { await state.close(); }
});

test('a remote check failure remains visible and can be retried without losing the commit draft', async () => {
  const state = await fixture();
  try {
    const input = state.view.contentEl.querySelector('[aria-label="标题"]');
    input.value = 'draft'; input.dispatchEvent(new state.window.Event('input'));
    state.plugin.engine.checkRemote = async () => { throw new Error('offline https://example.com/?token=private-value'); };
    const check = () => [...state.view.contentEl.querySelectorAll('button')].find(item => item.textContent === '检查远程更新');
    check().click(); await delay(30);
    assert.match(state.view.contentEl.querySelector('[role="alert"]').textContent, /远程检查失败/);
    assert.ok(!state.view.contentEl.textContent.includes('private-value'));
    assert.equal(state.view.contentEl.querySelector('[aria-label="标题"]').value, 'draft');
    assert.equal(state.plugin.data.settings.retryPending, false);
    state.plugin.engine.checkRemote = async () => {};
    check().click(); await delay(30);
    assert.equal(state.view.contentEl.querySelector('[role="alert"]'), null);
  } finally { await state.close(); }
});

test('provider credentials are isolated and the GitHub API keeps using its GitHub credential', async () => {
  const state = await fixture();
  try {
    state.secrets.set(state.plugin.data.tokenSecret, 'github-secret');
    state.secrets.set('codeup-secret-key', 'codeup-secret');
    state.plugin.data.providerSecrets = { codeup: 'codeup-secret-key' };
    state.plugin.data.settings.provider = 'codeup';
    assert.equal(state.plugin.token, 'codeup-secret');
    state.setRequestHandler(async () => ({ status: 200, headers: {}, arrayBuffer: new TextEncoder().encode('{"login":"writer","name":null,"id":1}').buffer }));
    await state.plugin.github.user();
    assert.equal(state.requests.at(-1).headers.Authorization, 'Bearer github-secret');
    state.plugin.data.settings.provider = 'gitlab';
    assert.equal(state.plugin.token, '');
    await assert.rejects(state.plugin.connectToken('wrong-platform'), /GitHub 连接页面/);
    assert.equal(state.requests.length, 1);
    state.plugin.data.settings.provider = 'github';
    assert.equal(state.plugin.token, 'github-secret');
  } finally { await state.close(); }
});

test('GitLab device credentials remain in secret storage and refresh before Git uses them', async () => {
  const state = await fixture();
  try {
    const key = 'gitlab-device-secret'; const prefix = 'easynotessync-gitlab-oauth-v1:';
    state.plugin.data.settings.provider = 'gitlab'; state.plugin.data.providerSecrets = { gitlab: key };
    state.secrets.set(key, prefix + JSON.stringify({ clientId: 'app', accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: 1 }));
    let calls = 0;
    state.setRequestHandler(async options => {
      calls++; assert.equal(new URL(options.url).pathname, '/oauth/token');
      assert.equal(new URLSearchParams(options.body).get('refresh_token'), 'old-refresh');
      return { status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 })).buffer };
    });
    assert.equal(state.plugin.token, 'old-access');
    await state.realEngine.prepareAuth();
    assert.equal(state.plugin.token, 'new-access'); assert.equal(calls, 1);
    assert.doesNotMatch(JSON.stringify(state.plugin.data), /old-access|old-refresh|new-access|new-refresh/);
    assert.equal(state.secrets.get(key).includes('new-refresh'), true);
  } finally { await state.close(); }
});

test('GitLab interrupted refresh stops remote operations without retrying a possibly revoked token', async () => {
  const state = await fixture();
  try {
    const key = 'gitlab-device-secret'; const prefix = 'easynotessync-gitlab-oauth-v1:';
    state.plugin.data.settings.provider = 'gitlab'; state.plugin.data.providerSecrets = { gitlab: key };
    state.secrets.set(key, prefix + JSON.stringify({ clientId: 'app', accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: 1 }));
    let calls = 0;
    state.setRequestHandler(async () => { calls++; throw new Error('connection dropped after refresh request'); });
    await assert.rejects(state.realEngine.prepareAuth(), /connection dropped/);
    assert.equal(JSON.parse(state.secrets.get(key).slice(prefix.length)).refreshPending, true);
    await assert.rejects(state.realEngine.prepareAuth(), /重新登录/);
    assert.equal(calls, 1);
  } finally { await state.close(); }
});

test('disconnect during GitLab refresh prevents the old session from reappearing', async () => {
  const state = await fixture();
  try {
    const key = 'gitlab-device-secret'; const prefix = 'easynotessync-gitlab-oauth-v1:';
    state.plugin.data.settings.provider = 'gitlab'; state.plugin.data.providerSecrets = { gitlab: key };
    state.secrets.set(key, prefix + JSON.stringify({ clientId: 'app', accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: 1 }));
    let release; let started; const entered = new Promise(resolve => { started = resolve; });
    state.setRequestHandler(async () => {
      started(); await new Promise(resolve => { release = resolve; });
      return { status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify({ access_token: 'late', refresh_token: 'late-refresh', expires_in: 3600 })).buffer };
    });
    const refresh = state.realEngine.prepareAuth(); await entered;
    await state.plugin.disconnectProvider(); release();
    await assert.rejects(refresh, /连接已变化/);
    assert.equal(state.secrets.get(key), ''); assert.equal(state.plugin.token, '');
  } finally { await state.close(); }
});

test('expired GitLab device credentials without refresh token request a new login', async () => {
  const state = await fixture();
  try {
    const key = 'gitlab-device-secret'; const prefix = 'easynotessync-gitlab-oauth-v1:';
    state.plugin.data.settings.provider = 'gitlab'; state.plugin.data.providerSecrets = { gitlab: key };
    state.secrets.set(key, prefix + JSON.stringify({ clientId: 'app', accessToken: 'old-access', expiresAt: 1 }));
    await assert.rejects(state.realEngine.prepareAuth(), /已过期.*重新登录/);
    assert.equal(state.requests.length, 0);
  } finally { await state.close(); }
});

test('GitLab browser sign-in verifies the repository before storing its credentials', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.provider = 'gitlab'; state.plugin.data.settings.repository = '';
    state.plugin.data.gitlabClientId = 'public-app'; state.plugin.engine.hasHistory = async () => false;
    state.plugin.gitlabDevice.begin = async clientId => ({ clientId, deviceCode: 'device', userCode: 'ABCD', verificationUri: 'https://gitlab.com/oauth/device', interval: 5, expiresAt: Date.now() + 300000 });
    state.plugin.gitlabDevice.finish = async () => ({ accessToken: 'oauth-access', refreshToken: 'oauth-refresh', expiresAt: Date.now() + 3600000 });
    const header = '# service=git-upload-pack\n';
    const advertisement = new TextEncoder().encode(`${(header.length + 4).toString(16).padStart(4, '0')}${header}00000000`);
    state.setRequestHandler(async () => ({ status: 200, headers: { 'content-type': 'application/x-git-upload-pack-advertisement' }, arrayBuffer: advertisement.buffer }));
    await state.plugin.loginGitLab('team/notes', 'main');
    assert.equal(state.plugin.token, 'oauth-access');
    assert.equal(state.plugin.data.settings.repository, 'https://gitlab.com/team/notes.git');
    assert.ok(state.secrets.get(state.plugin.data.providerSecrets.gitlab).includes('oauth-refresh'));
    assert.doesNotMatch(JSON.stringify(state.plugin.data), /oauth-access|oauth-refresh/);
  } finally { await state.close(); }
});

test('cancelled GitLab sign-in does not replace a personal access token', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.provider = 'gitlab'; state.plugin.data.settings.repository = '';
    state.plugin.data.gitlabClientId = 'public-app'; state.plugin.data.providerSecrets = { gitlab: 'old-gitlab' };
    state.secrets.set('old-gitlab', 'existing-pat'); state.plugin.engine.hasHistory = async () => false;
    state.plugin.gitlabDevice.begin = async clientId => ({ clientId, deviceCode: 'device', userCode: 'ABCD', verificationUri: 'https://gitlab.com/oauth/device', interval: 5, expiresAt: Date.now() + 300000 });
    let release; let started; const entered = new Promise(resolve => { started = resolve; });
    state.plugin.gitlabDevice.finish = async () => { started(); await new Promise(resolve => { release = resolve; }); return { accessToken: 'late', expiresAt: Date.now() + 3600000 }; };
    const login = state.plugin.loginGitLab('team/notes', 'main'); await entered;
    state.modals.at(-1).close(); release(); await login;
    assert.equal(state.plugin.token, 'existing-pat');
    assert.equal(state.plugin.data.settings.repository, '');
  } finally { await state.close(); }
});

test('disconnect cancels a pending GitLab sign-in and prevents a late credential from returning', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.provider = 'gitlab'; state.plugin.data.settings.repository = '';
    state.plugin.data.gitlabClientId = 'public-app'; state.plugin.data.providerSecrets = { gitlab: 'old-gitlab' };
    state.secrets.set('old-gitlab', 'existing-pat'); state.plugin.engine.hasHistory = async () => false;
    state.plugin.gitlabDevice.begin = async clientId => ({ clientId, deviceCode: 'device', userCode: 'ABCD', verificationUri: 'https://gitlab.com/oauth/device', interval: 5, expiresAt: Date.now() + 300000 });
    let release; let started; const entered = new Promise(resolve => { started = resolve; });
    state.plugin.gitlabDevice.finish = async () => { started(); await new Promise(resolve => { release = resolve; }); return { accessToken: 'late', expiresAt: Date.now() + 3600000 }; };
    const login = state.plugin.loginGitLab('team/notes', 'main'); await entered;
    await state.plugin.disconnectProvider(); release(); await login;
    assert.equal(state.plugin.token, ''); assert.equal(state.secrets.get('old-gitlab'), '');
    assert.equal(state.plugin.data.settings.repository, '');
  } finally { await state.close(); }
});

test('GitLab browser authorization dialog follows the selected language', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.provider = 'gitlab'; state.plugin.data.settings.repository = '';
    state.plugin.data.gitlabClientId = 'public-app';
    state.plugin.gitlabDevice.begin = async clientId => ({ clientId, deviceCode: 'device', userCode: 'ABCD', verificationUri: 'https://gitlab.com/oauth/device', interval: 5, expiresAt: Date.now() + 300000 });
    state.plugin.gitlabDevice.finish = async (_login, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
    await state.plugin.openSettings(); state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(30);
    const login = state.plugin.loginGitLab('team/notes', 'main'); await delay(10);
    const modal = state.modals.at(-1);
    assert.equal(modal.titleEl.textContent, 'Sign in to GitLab');
    assert.ok(modal.contentEl.querySelector('[aria-label="Open GitLab sign-in"]'));
    assert.doesNotMatch(modal.contentEl.textContent, /\p{Script=Han}/u);
    modal.close(); await login;
  } finally { await state.close(); }
});

test('GitLab connection form offers a single personal-token sign-in', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.provider = 'gitlab'; state.plugin.data.settings.repository = '';
    await state.plugin.openSettings('连接与仓库');
    const input = [...state.settingsRoot.querySelectorAll('.eg-connection-form input')];
    input[0].value = 'team/notes'; input[0].dispatchEvent(new state.window.Event('input'));
    assert.equal(state.settingsRoot.querySelector('[aria-label="通过 GitLab 授权登录"]'), null);
    assert.ok(state.settingsRoot.querySelector('[aria-label="打开令牌创建页面"]'));
    assert.match(state.settingsRoot.textContent, /read_repository 和 write_repository/);
    assert.ok(state.settingsRoot.querySelector('[aria-label="检查并连接"]'));
    assert.equal(state.settingsRoot.querySelector('[aria-label="检查并连接仓库"]'), null);
    state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(30);
    assert.ok(state.settingsRoot.querySelector('[aria-label="Open token creation page"]'));
    const form = state.settingsRoot.querySelector('.eg-connection-form');
    const untranslated = [];
    for (const node of form.querySelectorAll('*')) {
      for (const child of node.childNodes) if (child.nodeType === 3 && /\p{Script=Han}/u.test(child.textContent)) untranslated.push(child.textContent);
      for (const name of ['aria-label', 'title', 'placeholder']) {
        const value = node.getAttribute(name);
        if (value && /\p{Script=Han}/u.test(value)) untranslated.push(`${name}: ${value}`);
      }
    }
    assert.deepEqual(untranslated, []);
  } finally { await state.close(); }
});

test('GitLab repository list fills the selected URL and default branch', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.provider = 'gitlab'; state.plugin.data.settings.repository = '';
    state.setRequestHandler(async options => {
      assert.equal(new URL(options.url).hostname, 'gitlab.com');
      return { status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify([
        { path_with_namespace: 'team/notes', http_url_to_repo: 'https://gitlab.com/team/notes.git', default_branch: 'trunk' },
      ])).buffer };
    });
    await state.plugin.openSettings('连接与仓库');
    let form = state.settingsRoot.querySelector('.eg-connection-form');
    const token = form.querySelector('input[type="password"]');
    token.value = 'example-token'; token.dispatchEvent(new state.window.Event('input'));
    form.querySelector('[aria-label="检查并连接"]').click(); await delay(50);
    form = state.settingsRoot.querySelector('.eg-connection-form');
    const inputs = form.querySelectorAll('div.eg-repository-section input');
    assert.equal(form.querySelector('input[type="password"]'), null);
    await delay(30);
    form.querySelector('[aria-label="team/notes"]').click(); await delay(10);
    assert.equal(inputs[0].value, 'https://gitlab.com/team/notes.git');
    assert.equal(inputs[1].value, 'trunk');
  } finally { await state.close(); }
});

test('opening transfers in a new leaf reads only the requested page', async () => {
  const state = await fixture();
  try {
    state.leaves.length = 0;
    state.app.workspace.getRightLeaf = () => null;
    let syncReads = 0, transferReads = 0;
    state.plugin.engine.transaction = async () => { syncReads++; return null; };
    state.plugin.engine.transfers.list = async () => { transferReads++; return []; };
    await state.plugin.openTransfers();
    assert.equal(state.leaves[0].view.tab, '传输');
    assert.equal(syncReads, 0);
    assert.equal(transferReads, 0);
    state.leaves[0].view.contentEl.querySelector('[data-eg-group="transfer/active/git"]').open = true;
    await delay(10);
    assert.ok(transferReads > 0);
    assert.equal(syncReads, 0);
  } finally { await state.close(); }
});

test('opening a specific revision outside the first history page skips sync reads', async () => {
  const state = await fixture();
  try {
    state.leaves.length = 0;
    state.app.workspace.getRightLeaf = () => null;
    const reads = [];
    state.plugin.engine.transaction = async () => { reads.push('sync'); return null; };
    const entries = Array.from({ length: 20 }, (_, i) => ({ oid: String(i), commit: { message: 'recent', author: { name: 'Writer', timestamp: 100 - i }, parent: [] } }));
    state.plugin.engine.historyPage = async (path, limit) => { reads.push([path, limit]); return { entries, hasMore: true }; };
    state.plugin.engine.commit = async oid => { reads.push(oid); return { oid, commit: { message: 'older revision', author: { name: 'Writer', timestamp: 1 }, parent: [] } }; };
    state.plugin.engine.changedFileEntries = async () => [{ path: 'note.md', previousOid: null, currentOid: 'blob', kind: '新增' }];
    state.plugin.engine.comparison = async () => { reads.push('content'); return { previous: null, current: null }; };
    for (const revision of ['old-one', 'old-two']) {
      const view = await state.plugin.open('历史与恢复', 'note.md', revision);
      assert.equal(view.contentEl.querySelector('.eg-detail-pane h3').textContent, 'older revision');
      assert.equal(view.contentEl.querySelectorAll('.eg-history-entry').length, 20);
      assert.equal(entries.length, 20);
      assert.deepEqual(reads.splice(0), [['note.md', 20], revision, 'content']);
    }
  } finally { await state.close(); }
});

test('slow reads cannot keep a previous page visible or replace a newer tab', async () => {
  const state = await fixture();
  try {
    const root = state.view.contentEl;
    let release;
    let reads = 0;
    state.plugin.engine.transaction = () => { reads++; return new Promise(resolve => { release = resolve; }); };
    const sync = state.view.showPage('同步');
    assert.deepEqual(Array.from(root.querySelectorAll('nav [data-tab]'), item => item.dataset.tab), ['同步', '传输', '历史与恢复', '设置']);
    assert.equal(root.querySelector('.eg-commit'), null);
    await state.view.showPage('传输');
    assert.equal(root.querySelector('[data-tab="传输"]').getAttribute('aria-pressed'), 'true');
    assert.ok(root.querySelector('.eg-transfer-list'));
    release(null); await sync;
    assert.ok(root.querySelector('.eg-transfer-list'));
    assert.equal(root.querySelector('.eg-commit'), null);
    assert.equal(reads, 1);
    let ready;
    state.plugin.engine.transaction = async () => null;
    state.plugin.engine.changes = () => new Promise(resolve => { ready = resolve; });
    await state.view.showPage('同步');
    await requestLocalChanges(state);
    assert.ok(root.querySelector('.eg-commit button'));
    assert.equal(root.querySelector('[data-eg-group="home/commit-message"]').open, true);
    ready([]); await delay(0);
  } finally { await state.close(); }
});

test('unconnected pages offer relevant settings directly and the conflict page shows its own empty state', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.repository = '';
    const opened = [];
    state.plugin.openSettings = async section => { opened.push(section); };
    await state.view.render();
    const body = () => state.view.contentEl.querySelector('.eg-body');
    for (const label of ['Git 连接', '网盘连接']) body().querySelector('[aria-label="' + label + '"]').click();
    assert.deepEqual(opened, ['连接与仓库', '网盘连接']);
    await state.view.showPage('历史与恢复');
    assert.ok(body().querySelector('[aria-label="Git 连接"]'));
    assert.equal(body().querySelector('[aria-label="网盘连接"]'), null);
    state.commands.find(command => command.id === 'sync').callback();
    await state.plugin.currentSync;
    assert.equal(state.view.contentEl.querySelector('nav [aria-pressed="true"]').dataset.tab, '同步');
    assert.ok(body().querySelector('[aria-label="网盘连接"]'));
    await state.view.showPage('需要处理');
    assert.match(body().textContent, /没有需要处理的冲突/);
  } finally { await state.close(); }
});

test('binding is fixed until explicitly unbound and the default author is stable', async () => {
  const state = await fixture();
  try {
    const name = state.plugin.data.settings.authorName;
    assert.match(name, /^ENSYC-\d{8}$/);
    state.plugin.data.settings.provider = 'codeup';
    state.plugin.data.settings.repository = 'https://codeup.aliyun.com/org/notes.git';
    state.plugin.data.settings.branch = 'master';
    state.plugin.data.providerSecrets = { codeup: 'test-codeup' };
    state.secrets.set('test-codeup', 'test-token');
    state.plugin.engine.storage.adapter.exists = async () => false;
    await state.plugin.openSettings('连接与仓库');
    const select = state.settingsRoot.querySelector('[aria-label="代码托管平台"]');
    assert.equal(select.disabled, true);
    assert.equal(state.settingsRoot.querySelector('.eg-repository-section input'), null);
    await assert.rejects(state.plugin.selectProvider('gitee'), /解绑/);
    await state.plugin.unbindRepository();
    assert.equal(state.plugin.data.settings.repository, '');
    assert.equal(state.plugin.data.settings.authorName, name);
    assert.equal(state.plugin.token, 'test-token');
  } finally { await state.close(); }
});

test('different native and plugin remotes require a choice before sync and dismissal suppresses automatic prompts', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.repository = 'example/wrong';
    state.plugin.engine.existingRepository = async () => ({ provider: 'github', repository: 'example/right', branch: 'main', url: 'https://github.com/example/right.git' });
    let attempts = 0;
    state.plugin.engine.sync = async () => { attempts++; };
    await state.plugin.synchronize(false);
    const modal = state.modals.at(-1);
    assert.match(modal.contentEl.textContent, /example\/wrong/);
    assert.match(modal.contentEl.textContent, /example\/right/);
    modal.close();
    const count = state.modals.length;
    await state.plugin.synchronize(false);
    assert.equal(state.modals.length, count);
    await state.plugin.synchronize(true);
    assert.ok(state.modals.at(-1).contentEl.querySelector('[aria-label="解绑插件仓库"]'));
    assert.equal(attempts, 0);
  } finally { await state.close(); }
});

test('an idle unsupported merge can disconnect without deleting its transaction or retrying on startup', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.repository = 'owner/wrong';
    Object.assign(state.plugin.data.settings, { autoSync: true, syncOnOpen: true, retryPending: true });
    const transaction = { phase: 'merge', conflicts: [], applied: [], externalMerge: true };
    state.setTransaction(transaction);
    await state.plugin.unbindRepository();
    const settings = state.plugin.data.settings;
    assert.equal(settings.repository, '');
    assert.equal(settings.autoSync || settings.syncOnOpen || settings.retryPending, false);
    assert.deepEqual(await state.plugin.engine.transaction(), transaction);
  } finally { await state.close(); }
});

test('advanced settings expose functional controls in collapsed groups', async () => {
  const state = await fixture();
  try {
    await state.plugin.openSettings('文件与附件');
    assert.equal(state.settingsRoot.querySelector('[data-eg-settings-target="高级选项"]'), null);
    for (const [key, label] of [['git', '查看共享规则'], ['auto', '失败后重试间隔'], ['sync', '存储切换缓冲']]) {
      await visitSettingsSection(state, { git: '连接与仓库', auto: '自动同步', sync: '文件与附件' }[key]);
      const group = state.settingsRoot.querySelector(`[data-eg-group="settings/${key}-advanced"]`);
      assert.equal(group.open, false);
      assert.ok(group.textContent.includes(label));
    }
  } finally { await state.close(); }
});

test('sync settings offer local and shared Git ignore editors and a rebuild action', async () => {
  const state = await fixture();
  try {
    const actions = [];
    state.plugin.editLocalGitIgnore = async () => { actions.push('local'); };
    state.plugin.editIgnoreFile = async path => { actions.push(path); };
    state.plugin.engine.rebuildRoutingIgnores = async () => {
      actions.push('rebuild');
      return { git: 3, excluded: 4, trackedExcluded: 1, suffixes: 2 };
    };
    await state.plugin.openSettings('文件与附件');
    await visitSettingsSection(state, '文件与附件');
    for (const label of ['编辑本机忽略', '编辑共享 .gitignore', '重建 Git 忽略规则']) {
      const action = state.settingsRoot.querySelector(`button[aria-label="${label}"]`);
      assert.ok(action, label);
      action.click();
      await delay(0);
    }
    assert.deepEqual(actions, ['local', '.gitignore', 'rebuild']);
    assert.match(state.settingsRoot.textContent, /走 Git 3.*已跟踪待处理 1/);
  } finally { await state.close(); }
});

test('ignore scope selection and rebuild cannot change rules once sync has begun preparing', async () => {
  const state = await fixture();
  try {
    const settings = state.plugin.data.settings;
    let saves = 0, rebuilds = 0;
    state.plugin.persist = async () => { saves++; };
    state.plugin.engine.rebuildRoutingIgnores = async () => { rebuilds++; };
    await state.plugin.openSettings('文件与附件');
    for (const [label, scope] of [['更改', 'shared'], ['重建 Git 忽略规则', 'none']]) {
      settings.routingIgnoreScope = scope;
      state.settingsRoot.querySelector(`button[aria-label="${label}"]`).click();
      const modal = state.modals.at(-1);
      state.plugin.currentSync = Promise.resolve();
      modal.contentEl.querySelector('[aria-label="仅本机"]').click();
      await delay(10);
      state.plugin.currentSync = undefined;
      assert.equal(settings.routingIgnoreScope, scope);
    }
    settings.routingIgnoreScope = 'shared';
    state.settingsRoot.querySelector('button[aria-label="更改"]').click();
    const obsolete = state.modals.at(-1);
    settings.routingIgnoreScope = 'both';
    obsolete.contentEl.querySelector('[aria-label="仅本机"]').click();
    await delay(10);
    assert.equal(settings.routingIgnoreScope, 'both');
    assert.equal(saves, 0);
    assert.equal(rebuilds, 0);
    assert.equal(state.notices.filter(value => value.includes('请等待当前任务结束')).length, 2);
  } finally { await state.close(); }
});

test('advanced page configures a bounded refresh interval', async () => {
  const state = await fixture();
  try {
    assert.equal(state.plugin.refreshIntervalSeconds, 1);
    await state.plugin.openSettings('文件与附件');
    const input = state.settingsRoot.querySelector('[aria-label="页面刷新间隔（秒）"]');
    input.value = '2'; input.dispatchEvent(new state.window.Event('blur')); await delay(20);
    assert.equal(state.plugin.refreshIntervalSeconds, 2);
    input.value = '100'; input.dispatchEvent(new state.window.Event('blur')); await delay(20);
    assert.equal(state.plugin.refreshIntervalSeconds, 2);
    assert.equal(input.value, '2');
    input.value = '.1'; input.dispatchEvent(new state.window.Event('input'));
    assert.equal(state.plugin.refreshIntervalSeconds, 2);
    input.dispatchEvent(new state.window.Event('blur'));
    assert.equal(input.value, '0.1');
    assert.equal(state.plugin.refreshIntervalSeconds, 0.1);
  } finally { await state.close(); }
});

test('repository settings distinguish connected and unconnected and open sync view', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.provider = 'codeup'; state.plugin.data.settings.repository = '';
    await state.plugin.openSettings('连接与仓库');
    assert.equal(state.settingsRoot.querySelector('[aria-label="打开同步页面"]'), null);
    state.plugin.data.providerSecrets = { codeup: 'test-codeup' };
    state.secrets.set('test-codeup', 'test-token');
    state.plugin.data.settings.repository = 'https://codeup.aliyun.com/org/notes.git';
    state.plugin.data.settings.branch = 'master';
    state.setRequestHandler(async () => ({ status: 200, headers: {}, arrayBuffer: new TextEncoder().encode('[]').buffer }));
    let opened = false;
    state.plugin.open = async tab => { opened = tab === '同步'; };
    await state.settingsTab.render();
    assert.match(state.settingsRoot.textContent, /仓库已绑定/);
    assert.match(state.settingsRoot.textContent, /master/);
    assert.ok(state.settingsRoot.querySelector('[aria-label="解绑仓库"]'));
    assert.ok(state.settingsRoot.querySelector('[aria-label="断开此设备的授权"]'));
    assert.equal(state.settingsRoot.querySelector('.eg-connection-form input'), null);
    state.plugin.currentSync = Promise.resolve();
    state.plugin.updateSyncControls();
    assert.equal(state.settingsRoot.querySelector('[aria-label="解绑仓库"]').disabled, true);
    state.settingsRoot.querySelector('[aria-label="打开同步页面"]').click(); await delay(20);
    state.plugin.currentSync = undefined;
    assert.equal(opened, true);
  } finally { await state.close(); }
});

test('automatic repository checks do not repeat after a permission failure on rerender', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.provider = 'codeup'; state.plugin.data.settings.repository = '';
    state.plugin.data.providerSecrets = { codeup: 'test-codeup' };
    state.secrets.set('test-codeup', 'example-token');
    let calls = 0;
    state.setRequestHandler(async () => { calls++; return { status: 403, headers: {}, arrayBuffer: new Uint8Array().buffer }; });
    await state.plugin.openSettings('连接与仓库'); await delay(50);
    assert.equal(calls, 1);
    await state.settingsTab.render(); await delay(50);
    assert.equal(calls, 1);
    state.settingsRoot.querySelector('[aria-label="获取云效仓库"]').click(); await delay(50);
    assert.equal(calls, 2);
  } finally { await state.close(); }
});

test('Gitee and Codeup lists fill the selected repository and branch', async () => {
  for (const provider of ['gitee', 'codeup']) {
    const state = await fixture();
    try {
      state.plugin.data.settings.provider = provider; state.plugin.data.settings.repository = '';
      state.setRequestHandler(async options => {
        const url = new URL(options.url);
        let data;
        if (provider === 'gitee') data = [{ full_name: 'team/notes', html_url: 'https://gitee.com/team/notes', default_branch: 'trunk' }];
        else if (url.pathname.endsWith('/platform/organizations')) data = [{ id: 'org123' }];
        else if (url.search) data = [{ id: 42, pathWithNamespace: 'org123/notes' }];
        else data = { httpUrlToRepo: 'https://codeup.aliyun.com/org123/notes.git', defaultBranch: 'trunk' };
        return { status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify(data)).buffer };
      });
      await state.plugin.openSettings('连接与仓库');
      let form = state.settingsRoot.querySelector('.eg-connection-form');
      const username = form.querySelector('input:not([type="password"])');
      username.value = 'example-user'; username.dispatchEvent(new state.window.Event('input'));
      const token = form.querySelector('input[type="password"]');
      token.value = 'example-token'; token.dispatchEvent(new state.window.Event('input'));
      form.querySelector('[aria-label="检查并连接"]').click(); await delay(50);
      form = state.settingsRoot.querySelector('.eg-connection-form');
      const inputs = form.querySelectorAll('div.eg-repository-section input');
      assert.equal(form.querySelector('input[type="password"]'), null);
      assert.ok(form.querySelector('[aria-label="断开此设备的授权"]'));
      await delay(30);
      form.querySelector(`[aria-label="${provider === 'gitee' ? 'team/notes' : 'org123/notes'}"]`).click(); await delay(30);
      assert.match(inputs[0].value, provider === 'gitee' ? /gitee\.com\/team\/notes/ : /codeup\.aliyun\.com\/org123\/notes/);
      assert.equal(inputs[1].value, 'trunk');
    } finally { await state.close(); }
  }
});

test('GitLab connection can switch from browser authorization to a personal token', async () => {
  const state = await fixture();
  try {
    const prefix = 'easynotessync-gitlab-oauth-v1:'; const key = 'gitlab-secret';
    state.plugin.data.settings.provider = 'gitlab'; state.plugin.data.settings.repository = '';
    state.plugin.data.providerSecrets = { gitlab: key }; state.plugin.engine.hasHistory = async () => false;
    state.secrets.set(key, prefix + JSON.stringify({ clientId: 'app', accessToken: 'old-oauth', refreshToken: 'old-refresh', expiresAt: Date.now() + 3600000 }));
    const header = '# service=git-upload-pack\n';
    const advertisement = new TextEncoder().encode(`${(header.length + 4).toString(16).padStart(4, '0')}${header}00000000`);
    state.setRequestHandler(async () => ({ status: 200, headers: { 'content-type': 'application/x-git-upload-pack-advertisement' }, arrayBuffer: advertisement.buffer }));
    await state.plugin.connectRepository('team/notes', 'main', '', 'new-personal-token');
    assert.equal(state.plugin.token, 'new-personal-token'); assert.equal(state.secrets.get(key), 'new-personal-token');
    await state.realEngine.prepareAuth();
    assert.equal(state.plugin.token, 'new-personal-token');
  } finally { await state.close(); }
});

test('rechecking a GitLab repository with an empty credential retains browser authorization', async () => {
  const state = await fixture();
  try {
    const prefix = 'easynotessync-gitlab-oauth-v1:'; const key = 'gitlab-secret';
    state.plugin.data.settings.provider = 'gitlab'; state.plugin.data.settings.repository = '';
    state.plugin.data.providerSecrets = { gitlab: key }; state.plugin.engine.hasHistory = async () => false;
    const session = prefix + JSON.stringify({ clientId: 'app', accessToken: 'oauth-access', refreshToken: 'oauth-refresh', expiresAt: Date.now() + 3600000 });
    state.secrets.set(key, session);
    const header = '# service=git-upload-pack\n';
    const advertisement = new TextEncoder().encode(`${(header.length + 4).toString(16).padStart(4, '0')}${header}00000000`);
    state.setRequestHandler(async () => ({ status: 200, headers: { 'content-type': 'application/x-git-upload-pack-advertisement' }, arrayBuffer: advertisement.buffer }));
    await state.plugin.connectRepository('team/notes', 'main', '', '');
    assert.equal(state.secrets.get(key), session); assert.equal(state.plugin.token, 'oauth-access');
  } finally { await state.close(); }
});

test('GitLab device connection rolls back its secret when settings cannot be saved', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.provider = 'gitlab'; state.plugin.data.settings.repository = '';
    state.plugin.data.gitlabClientId = 'public-app'; state.plugin.data.providerSecrets = { gitlab: 'old-gitlab' };
    state.secrets.set('old-gitlab', 'existing-pat'); state.plugin.engine.hasHistory = async () => false;
    const header = '# service=git-upload-pack\n';
    const advertisement = new TextEncoder().encode(`${(header.length + 4).toString(16).padStart(4, '0')}${header}00000000`);
    state.setRequestHandler(async () => ({ status: 200, headers: { 'content-type': 'application/x-git-upload-pack-advertisement' }, arrayBuffer: advertisement.buffer }));
    state.plugin.saveData = async () => { throw new Error('settings write failed'); };
    await assert.rejects(state.plugin.connectRepository('team/notes', 'main', '', '', { gitlab: {
      clientId: 'public-app', accessToken: 'new-oauth', refreshToken: 'new-refresh', expiresAt: Date.now() + 3600000,
    } }), /settings write failed/);
    assert.equal(state.plugin.token, 'existing-pat');
    assert.equal(state.plugin.data.settings.repository, '');
  } finally { await state.close(); }
});

test('cancelling GitLab device connection during persistence restores the previous account', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.provider = 'gitlab'; state.plugin.data.settings.repository = '';
    state.plugin.data.gitlabClientId = 'public-app'; state.plugin.data.providerSecrets = { gitlab: 'old-gitlab' };
    state.secrets.set('old-gitlab', 'existing-pat'); state.plugin.engine.hasHistory = async () => false;
    const header = '# service=git-upload-pack\n';
    const advertisement = new TextEncoder().encode(`${(header.length + 4).toString(16).padStart(4, '0')}${header}00000000`);
    state.setRequestHandler(async () => ({ status: 200, headers: { 'content-type': 'application/x-git-upload-pack-advertisement' }, arrayBuffer: advertisement.buffer }));
    let release; let started; const entered = new Promise(resolve => { started = resolve; }); const writes = [];
    state.plugin.saveData = async data => { writes.push(JSON.parse(JSON.stringify(data))); if (writes.length === 1) { started(); await new Promise(resolve => { release = resolve; }); } };
    const controller = new AbortController();
    const connecting = state.plugin.connectRepository('team/notes', 'main', '', '', { signal: controller.signal, gitlab: {
      clientId: 'public-app', accessToken: 'new-oauth', refreshToken: 'new-refresh', expiresAt: Date.now() + 3600000,
    } });
    await entered; controller.abort(); release(); await assert.rejects(connecting);
    assert.equal(state.plugin.token, 'existing-pat'); assert.equal(state.plugin.data.settings.repository, '');
    assert.equal(writes.length, 2); assert.equal(writes[1].settings.repository, '');
  } finally { await state.close(); }
});

test('malformed GitHub account responses do not replace existing credentials or author', async () => {
  const state = await fixture();
  try {
    state.secrets.set(state.plugin.data.tokenSecret, 'existing-secret');
    state.plugin.data.settings.authorName = 'Existing Author';
    for (const account of [null, {}, { login: 'user', name: null, id: 0 },
      { login: 'user\nother', name: null, id: 1 }, { login: 'user', name: 42, id: 1 }]) {
      state.setRequestHandler(async () => ({ status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify(account)).buffer }));
      await assert.rejects(state.plugin.connectToken('new-secret'), /账号信息不完整/);
      assert.equal(state.secrets.get(state.plugin.data.tokenSecret), 'existing-secret');
      assert.equal(state.plugin.data.settings.authorName, 'Existing Author');
    }
  } finally { await state.close(); }
});

test('connection settings require Codeup login before selecting a repository', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.repository = '';
    state.plugin.engine.storage.adapter.exists = async () => false;
    await state.plugin.openSettings('连接与仓库');
    const select = state.settingsRoot.querySelector('[aria-label="代码托管平台"]');
    assert.deepEqual([...select.options].map(option => option.value), ['github', 'codeup', 'gitee', 'gitlab', 'generic']);
    select.value = 'codeup'; select.dispatchEvent(new state.window.Event('change')); await delay(30);
    assert.equal(state.plugin.data.settings.provider, 'codeup');
    assert.equal(state.settingsRoot.querySelector('.eg-repository-section'), null);
    assert.match(state.settingsRoot.textContent, /点击“HTTPS 密码”查看账号/);
    assert.match(state.settingsRoot.textContent, /点击“个人访问令牌”创建令牌/);
    const password = state.settingsRoot.querySelector('input[type="password"]');
    assert.equal(password.autocomplete, 'off');
    state.setRequestHandler(async () => ({ status: 401, headers: {}, arrayBuffer: new Uint8Array().buffer }));
    const inputs = state.settingsRoot.querySelectorAll('.eg-connection-form input');
    for (const [index, value] of ['clone-user', 'bad-password'].entries()) {
      inputs[index].value = value; inputs[index].dispatchEvent(new state.window.Event('input'));
    }
    state.settingsRoot.querySelector('[aria-label="检查并连接"]').click(); await delay(30);
    assert.equal(state.settingsRoot.querySelector('.eg-repository-section'), null);
    assert.equal(state.plugin.token, '');
  } finally { await state.close(); }
});

test('manual LFS upload destination supports each authenticated Git provider', async () => {
  const state = await fixture();
  try {
    for (const [provider, repository, username] of [
      ['github', 'owner/notes', ''], ['gitlab', 'https://gitlab.com/team/notes.git', ''],
      ['gitee', 'https://gitee.com/team/notes.git', 'writer'], ['codeup', 'https://codeup.aliyun.com/org/notes.git', 'writer'],
      ['generic', 'https://git.example.org/team/notes.git', 'writer'],
    ]) {
      state.plugin.data.settings.provider = provider;
      state.plugin.data.settings.repository = repository;
      state.plugin.data.settings.gitUsername = username;
      if (provider === 'github') state.secrets.set(state.plugin.data.tokenSecret, 'test-token');
      else { state.plugin.data.providerSecrets[provider] = `test-${provider}`; state.secrets.set(`test-${provider}`, 'test-token'); }
      assert.match(state.plugin.uploadDestination('lfs'), /Git LFS/);
      if (username) { state.plugin.data.settings.gitUsername = ''; assert.equal(state.plugin.uploadDestination('lfs'), ''); }
    }
  } finally { await state.close(); }
});

test('Git LFS status identifies the selected provider without claiming a quota check', async () => {
  const state = await fixture();
  try {
    for (const [id, label] of [['github', 'GitHub'], ['codeup', '阿里云 Codeup'], ['gitee', 'Gitee'], ['gitlab', 'GitLab']]) {
      state.plugin.data.settings.provider = id;
      await state.plugin.openSettings('连接与仓库');
      const lfs = state.settingsRoot.querySelector('[data-eg-group="connection/lfs"]');
      assert.match(lfs.textContent, new RegExp(label));
      assert.match(lfs.textContent, /尚未检查服务和配额/);
      assert.ok(lfs.querySelector('[aria-label="平台 LFS 说明"]'));
    }
  } finally { await state.close(); }
});

test('LFS history is read only on request and scoped to the current repository', async () => {
  const state = await fixture();
  try {
    let calls = 0;
    state.plugin.engine.transfers.list = async () => { calls++; return [
      { channel: 'lfs', connection: 'GitHub / example/notes', status: '完成', startedAt: 1000 },
      { channel: 'lfs', connection: 'GitHub / other/repo', status: '失败', startedAt: 2000 },
    ]; };
    await state.plugin.openSettings('连接与仓库');
    assert.equal(calls, 0);
    const lfs = state.settingsRoot.querySelector('[data-eg-group="connection/lfs"]');
    lfs.querySelector('[aria-label="查看最近 LFS 传输"]').click(); await delay(20);
    assert.equal(calls, 1); assert.match(lfs.textContent, /最近 LFS 传输.*完成/);
    assert.doesNotMatch(lfs.textContent, /失败/);
  } finally { await state.close(); }
});

test('legacy provider is not presented as a supported provider or silently changed', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.provider = 'bitbucket';
    await state.plugin.openSettings('连接与仓库');
    const select = state.settingsRoot.querySelector('[aria-label="代码托管平台"]');
    assert.deepEqual([...select.options].map(option => option.value), ['github', 'codeup', 'gitee', 'gitlab', 'generic']);
    assert.equal(select.selectedIndex, -1);
    assert.equal(state.plugin.data.settings.provider, 'bitbucket');
    assert.match(state.settingsRoot.textContent, /当前仓库使用已移除的平台/);
    assert.equal(state.settingsRoot.querySelector('.eg-connection-form'), null);
  } finally { await state.close(); }
});

test('supported providers open their own official token creation page', async () => {
  const state = await fixture();
  try {
    let opened = ''; state.window.open = url => { opened = String(url); return null; };
    await state.plugin.openSettings('连接与仓库');
    for (const [provider, expectedHost] of [['gitlab', 'gitlab.com'], ['gitee', 'gitee.com'], ['codeup', 'account-devops.aliyun.com']]) {
      state.plugin.data.settings.provider = provider;
      state.plugin.data.settings.repository = '';
      await state.settingsTab.render();
      state.settingsRoot.querySelector('[aria-label="打开令牌创建页面"]').click(); await delay(10);
      assert.equal(new URL(opened).hostname, expectedHost);
      if (provider === 'gitee') {
        assert.match(state.settingsRoot.textContent, /填写你的 Gitee 用户名/);
        assert.match(state.settingsRoot.textContent, /Gitee 创建具有仓库读写权限的令牌/);
      }
    }
    state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(30);
    assert.ok(state.settingsRoot.querySelector('[aria-label="Open token creation page"]'));
  } finally { await state.close(); }
});

test('generic connection saves credentials only after validation and rolls back failed settings writes', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.provider = 'codeup'; state.plugin.data.settings.repository = '';
    state.plugin.engine.storage.adapter.exists = async () => false;
    state.plugin.engine.exclusive = operation => operation();
    state.plugin.engine.report = () => {};
    const header = '# service=git-upload-pack\n';
    const advertisement = new TextEncoder().encode(`${(header.length + 4).toString(16).padStart(4, '0')}${header}00000000`);
    state.setRequestHandler(async () => ({ status: 200, headers: { 'content-type': 'application/x-git-upload-pack-advertisement' }, arrayBuffer: advertisement.buffer }));
    await state.plugin.connectRepository('company/group/notes', 'main', 'clone-user', 'first-secret');
    assert.equal(state.plugin.token, 'first-secret');
    assert.equal(state.plugin.data.settings.repository, 'https://codeup.aliyun.com/company/group/notes.git');
    const previousSettings = JSON.stringify(state.plugin.data.settings);
    state.plugin.saveData = async () => { throw new Error('settings storage failed'); };
    await assert.rejects(state.plugin.connectRepository('company/group/notes', 'main', 'clone-user', 'second-secret'), /settings storage failed/);
    assert.equal(state.plugin.token, 'first-secret');
    assert.equal(JSON.stringify(state.plugin.data.settings), previousSettings);
    const requests = state.requests.length;
    await assert.rejects(state.plugin.connectRepository('https://github.com/team/notes', 'main', 'clone-user', 'wrong-host-secret'), /HTTPS 克隆地址/);
    assert.equal(state.requests.length, requests);
  } finally { await state.close(); }
});

test('diff navigation groups a removed and added block into one modification', async () => {
  const state = await fixture();
  try {
    state.view.compare('note.md', new TextEncoder().encode('one\nkeep\ntwo\n'), new TextEncoder().encode('ONE\nkeep\nTWO\n'));
    const modal = state.modals.at(-1);
    assert.match(modal.contentEl.textContent, /2 处修改/);
    assert.equal(modal.contentEl.querySelector('[aria-pressed="true"]').textContent, '逐行差异');
    for (const span of modal.contentEl.querySelectorAll('.eg-diff span')) span.scrollIntoView = () => {};
    [...modal.contentEl.querySelectorAll('button')].find(item => item.textContent === '下一处修改').click();
    assert.match(modal.contentEl.textContent, /修改 1 \/ 2/);
    modal.contentEl.querySelector('[data-eg-compare-mode="unified"]').click();
    assert.match(modal.contentEl.textContent, /修改 1 \/ 2/);
    [...modal.contentEl.querySelectorAll('button')].find(item => item.textContent === '双栏比较').click();
    assert.equal(modal.contentEl.querySelector('[aria-pressed="true"]').textContent, '双栏比较');
  } finally { await state.close(); }
});

test('many edited lines show version sizes and still allow reading both texts', async () => {
  const state = await fixture();
  try {
    const lines = prefix => new TextEncoder().encode(Array.from({ length: 1600 }, (_, i) => prefix + i).join('\n'));
    state.view.compare('note.md', lines('a'), lines('b'));
    const panel = state.modals.at(-1).contentEl;
    assert.match(panel.textContent, /改动较多/);
    assert.match(panel.textContent, /8\.3 KiB/);
    assert.equal(panel.querySelector('.eg-diff'), null);
    panel.querySelector('[data-eg-compare-mode="columns"]').click();
    assert.match(panel.textContent, /a1599/);
    assert.match(panel.textContent, /b1599/);
  } finally { await state.close(); }
});

test('attachment preview displays a sanitized failure and supports retrying the download', async () => {
  const state = await fixture();
  try {
    const pointer = new TextEncoder().encode(`version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 8\n`);
    state.plugin.engine.attachment = async () => { throw new Error('校验失败 https://storage.example/?access_token=private-value'); };
    state.view.compare('image.png', null, pointer);
    const modal = state.modals.at(-1);
    [...modal.contentEl.querySelectorAll('button')].find(item => item.textContent === '下载并预览附件').click(); await delay(30);
    const error = modal.contentEl.querySelector('[role="alert"]');
    assert.equal(error.hidden, false); assert.match(error.textContent, /校验失败/);
    assert.ok(!error.textContent.includes('private-value'));
    state.plugin.engine.attachment = async () => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    [...modal.contentEl.querySelectorAll('button')].find(item => item.textContent === '下载失败，点击重试').click(); await delay(30);
    assert.ok(modal.contentEl.querySelector('img'));
    modal.close();
  } finally { await state.close(); }
});

test('a delayed GitHub login cannot overwrite the identity after switching providers', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.repository = '';
    state.plugin.engine.storage.adapter.exists = async () => false;
    let complete;
    state.setRequestHandler(() => new Promise(resolve => { complete = resolve; }));
    const login = state.plugin.connectToken('delayed-github-secret');
    await state.plugin.selectProvider('codeup');
    complete({ status: 200, headers: {}, arrayBuffer: new TextEncoder().encode('{"login":"github-writer","name":"GitHub Writer","id":1}').buffer });
    await assert.rejects(login, /平台已更改/);
    assert.equal(state.plugin.data.settings.provider, 'codeup');
    assert.match(state.plugin.data.settings.authorName, /^ENSYC-\d{8}$/);
    assert.equal(state.secrets.get(state.plugin.data.tokenSecret), undefined);
  } finally { await state.close(); }
});

test('cancelled GitHub verification cannot save a late credential', async () => {
  const state = await fixture();
  try {
    let complete;
    state.setRequestHandler(() => new Promise(resolve => { complete = resolve; }));
    const controller = new AbortController();
    const login = state.plugin.connectToken('late-secret', controller.signal);
    controller.abort();
    complete({ status: 200, headers: {}, arrayBuffer: new TextEncoder().encode('{"login":"writer","name":"Writer","id":1}').buffer });
    await assert.rejects(login);
    assert.equal(state.secrets.get(state.plugin.data.tokenSecret), undefined);
    assert.match(state.plugin.data.settings.authorName, /^ENSYC-\d{8}$/);
  } finally { await state.close(); }
});

test('switching provider while GitHub verification is pending does not save its credential', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.repository = '';
    state.plugin.engine.hasHistory = async () => false;
    let complete;
    state.setRequestHandler(() => new Promise(resolve => { complete = resolve; }));
    const login = state.plugin.connectToken('late-secret');
    await state.plugin.selectProvider('codeup');
    complete({ status: 200, headers: {}, arrayBuffer: new TextEncoder().encode('{"login":"writer","name":"Writer","id":1}').buffer });
    await assert.rejects(login, /平台已更改/);
    assert.equal(state.secrets.get(state.plugin.data.tokenSecret), undefined);
    assert.equal(state.plugin.data.settings.provider, 'codeup');
  } finally { await state.close(); }
});

test('cancelling GitHub login during settings persistence restores the previous connection', async () => {
  const state = await fixture();
  try {
    state.setRequestHandler(async () => ({ status: 200, headers: {}, arrayBuffer: new TextEncoder().encode('{"login":"writer","name":"Writer","id":1}').buffer }));
    const saved = []; let release; let entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    state.plugin.saveData = async data => {
      saved.push(JSON.parse(JSON.stringify(data)));
      if (saved.length === 1) { entered(); await new Promise(resolve => { release = resolve; }); }
    };
    const controller = new AbortController();
    const login = state.plugin.connectToken('temporary-token', controller.signal);
    await waiting; controller.abort(); release();
    await assert.rejects(login);
    assert.equal(state.secrets.get(state.plugin.data.tokenSecret), '');
    assert.match(state.plugin.data.settings.authorName, /^ENSYC-\d{8}$/);
    assert.equal(saved.length, 2); assert.equal(saved[1].settings.authorName, state.plugin.data.settings.authorName);
  } finally { await state.close(); }
});

test('GitHub device login rejects untrusted verification addresses', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.clientId = 'client';
    state.setRequestHandler(async () => ({ status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify({
      device_code: 'private', user_code: 'ABCD', verification_uri: 'https://example.com/login/device', interval: 5, expires_in: 900,
    })).buffer }));
    await assert.rejects(state.plugin.deviceLogin(), /地址无效/);
    assert.equal(state.modals.length, 0);
  } finally { await state.close(); }
});

test('GitHub device authorization does not poll after its code expires', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.clientId = 'client'; let calls = 0;
    state.setRequestHandler(async () => {
      calls++;
      return { status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify({
        device_code: 'private', user_code: 'ABCD', verification_uri: 'https://github.com/login/device', interval: 999999999, expires_in: 1,
      })).buffer };
    });
    await assert.rejects(state.plugin.deviceLogin(), /已过期/);
    assert.equal(calls, 1);
  } finally { await state.close(); }
});

test('changing the GitHub application ID cancels pending device authorization', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.clientId = 'old-client';
    let complete;
    state.setRequestHandler(() => new Promise(resolve => { complete = resolve; }));
    const login = state.plugin.deviceLogin();
    await state.plugin.setGitHubClientId('new-client');
    complete({ status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify({
      device_code: 'private', user_code: 'ABCD', verification_uri: 'https://github.com/login/device', interval: 5, expires_in: 900,
    })).buffer });
    await login;
    assert.equal(state.plugin.data.settings.clientId, 'new-client');
    assert.equal(state.modals.length, 0);
    assert.equal(state.secrets.get(state.plugin.data.tokenSecret), undefined);
    state.plugin.saveData = async () => { throw new Error('save failed'); };
    await assert.rejects(state.plugin.setGitHubClientId('invalid-save'), /save failed/);
    assert.equal(state.plugin.data.settings.clientId, 'new-client');
  } finally { await state.close(); }
});

test('English GitHub repository list translates visibility but preserves repository names', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.repository = '';
    state.secrets.set(state.plugin.data.tokenSecret, 'connected');
    state.plugin.github.repositories = async () => [
      { full_name: 'user/图片', private: true, default_branch: 'main', permissions: { push: true } },
      { full_name: 'user/public', private: false, default_branch: 'main', permissions: { push: true } },
    ];
    await state.plugin.openSettings('连接与仓库');
    state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(30);
    state.settingsRoot.querySelector('[aria-label="List repositories"]').click(); await delay(20);
    assert.ok(state.settingsRoot.querySelector('[aria-label="user/图片 · Private"]'));
    assert.ok(state.settingsRoot.querySelector('[aria-label="user/public · Public"]'));
  } finally { await state.close(); }
});

test('provider selection serializes with repository initialization and rolls back failed saves', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.repository = '';
    const previous = JSON.stringify(state.plugin.data.settings);
    state.plugin.engine.storage.adapter.exists = async () => false;
    state.plugin.saveData = async () => { throw new Error('settings storage failed'); };
    await assert.rejects(state.plugin.selectProvider('codeup'), /settings storage failed/);
    assert.equal(JSON.stringify(state.plugin.data.settings), previous);
    assert.equal(state.plugin.engine.running, false);
    await state.plugin.selectProvider('github');
    assert.equal(JSON.stringify(state.plugin.data.settings), previous);
    state.plugin.saveData = async () => {};
    state.plugin.engine.report = () => {};
    let complete;
    state.plugin.engine.storage.adapter.exists = () => new Promise(resolve => { complete = resolve; });
    const selection = state.settingsTab.select({ full_name: 'writer/notes', default_branch: 'main' });
    await assert.rejects(state.plugin.selectProvider('codeup'), /已有操作/);
    complete(false);
    state.plugin.engine.storage.adapter.exists = async () => false;
    await selection;
    assert.equal(state.plugin.data.settings.provider, 'github');
    assert.equal(state.plugin.data.settings.repository, 'writer/notes');
    state.plugin.data.settings.authorName = 'Note Author'; state.plugin.data.settings.authorEmail = 'notes@example.com';
    await state.plugin.unbindRepository();
    await state.plugin.selectProvider('codeup');
    assert.equal(state.plugin.data.settings.authorName, 'Note Author');
    assert.equal(state.plugin.data.settings.authorEmail, 'notes@example.com');
  } finally { await state.close(); }
});

test('a failed GitHub repository selection restores the previous connection settings', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.repository = '';
    const previous = JSON.stringify(state.plugin.data.settings);
    state.plugin.engine.storage.adapter.exists = async () => false;
    state.plugin.saveData = async () => { throw new Error('settings storage failed'); };
    await assert.rejects(state.settingsTab.select({ full_name: 'writer/new-notes', default_branch: 'main' }), /settings storage failed/);
    assert.equal(JSON.stringify(state.plugin.data.settings), previous);
    assert.equal(state.plugin.engine.running, false);
  } finally { await state.close(); }
});

test('GitHub credential updates roll back failed saves and respect ongoing repository operations', async () => {
  const state = await fixture();
  try {
    state.secrets.set(state.plugin.data.tokenSecret, 'saved-github-secret');
    state.plugin.data.settings.authorName = 'Saved Author';
    const previousSettings = JSON.stringify(state.plugin.data.settings);
    state.setRequestHandler(async () => ({ status: 200, headers: {}, arrayBuffer: new TextEncoder().encode('{"login":"new-writer","name":"New Author","id":1}').buffer }));
    state.plugin.saveData = async () => { throw new Error('settings storage failed'); };
    await assert.rejects(state.plugin.connectToken('new-github-secret'), /settings storage failed/);
    assert.equal(state.plugin.token, 'saved-github-secret');
    assert.equal(JSON.stringify(state.plugin.data.settings), previousSettings);
    assert.equal(state.plugin.engine.running, false);
    state.plugin.engine.running = true;
    await assert.rejects(state.plugin.connectToken('new-github-secret'), /已有操作/);
    assert.equal(state.plugin.token, 'saved-github-secret');
    assert.equal(JSON.stringify(state.plugin.data.settings), previousSettings);
  } finally { await state.close(); }
});

test('sync commands during another repository operation preserve retry state and diagnostics', async () => {
  const state = await fixture();
  try {
    let records = 0;
    state.plugin.records.save = async () => { records++; };
    state.plugin.engine.running = true;
    state.plugin.engine.sync = async () => { throw new Error('sync must wait for the current operation'); };
    await state.plugin.synchronize(true);
    assert.equal(records, 0);
    assert.equal(state.plugin.data.settings.retryPending, false);
    assert.ok(state.notices.some(item => item.includes('已有操作正在进行')));
    const notices = state.notices.length;
    await state.plugin.synchronize(false);
    assert.equal(state.notices.length, notices);
  } finally { await state.close(); }
});

test('language toggles update both the sidebar and settings without changing page state', async () => {
  const state = await fixture();
  try {
    await state.plugin.openSettings();
    const languageToggle = () => {
      const nav = state.settingsRoot.querySelector('[data-eg-settings-navigation]');
      assert.equal(nav.hidden, false);
      const row = nav.children[nav.children.length - 2];
      assert.equal(row.querySelector('.setting-item-name').textContent, '语言：Language');
      return row.querySelector('.eg-language-switch');
    };
    const toggle = languageToggle();
    assert.equal(toggle.textContent, 'EN');
    toggle.focus();
    toggle.click(); await delay(30);
    assert.equal(state.plugin.data.language, 'en');
    assert.equal(state.window.document.activeElement === languageToggle(), true, 'focus follows the language switch after settings redraw');
    await visitSettingsSection(state, '网盘连接');
    assert.ok(state.settingsRoot.querySelector('.eg-language-switch').closest('[hidden]'));
    assert.ok(state.settingsRoot.querySelector('[aria-label="Cloud provider"]'));
    assert.ok(state.view.contentEl.querySelector('[aria-label="History"]'));
    assert.equal(state.view.tab, '同步');
    const checkEnglish = element => {
      const untranslated = [];
      for (const node of element.querySelectorAll('*')) {
        if (node.matches('.eg-language-switch, .eg-language-switch *') || node.textContent === '语言：Language') continue;
        for (const child of node.childNodes) if (child.nodeType === 3 && /\p{Script=Han}/u.test(child.textContent)) untranslated.push(child.textContent);
        for (const name of ['aria-label', 'title', 'placeholder']) {
          const value = node.getAttribute(name);
          if (value && /\p{Script=Han}/u.test(value)) untranslated.push(`${name}: ${value}`);
        }
      }
      assert.deepEqual(untranslated, []);
    };
    checkEnglish(state.settingsRoot);
    checkEnglish(state.view.contentEl);
    await state.view.showPage('历史与恢复');
    checkEnglish(state.view.contentEl);
    state.setTransaction({ phase: 'conflict', conflicts: ['example.md'] });
    await state.view.showPage('需要处理');
    checkEnglish(state.view.contentEl);
    state.plugin.engine.cloudOwned = new Set();
    state.plugin.engine.routingPreview = async () => [];
    await state.view.showPage('传输');
    checkEnglish(state.view.contentEl);
    state.settingsRoot.querySelector('.eg-settings-back').click();
    languageToggle().click(); await delay(30);
    assert.equal(state.plugin.data.language, 'zh');
    await visitSettingsSection(state, '网盘连接');
    assert.ok(state.settingsRoot.querySelector('[aria-label="网盘平台"]'));
    assert.ok(state.view.contentEl.querySelector('[aria-label="历史"]'));
  } finally { await state.close(); }
});

test('switching language keeps unsubmitted connection and chunk size drafts', async () => {
  const state = await fixture();
  try {
    await state.plugin.openSettings('连接与仓库');
    const token = state.settingsRoot.querySelector('input[type="password"]');
    assert.ok(token);
    token.value = 'draft-credential';
    token.dispatchEvent(new state.window.Event('input', { bubbles: true }));
    await visitSettingsSection(state, '文件与附件');
    const chunk = state.settingsRoot.querySelector('[aria-label="网盘分片大小（MiB）"]');
    assert.ok(chunk);
    chunk.value = '37';
    chunk.dispatchEvent(new state.window.Event('input', { bubbles: true }));
    state.settingsRoot.querySelector('.eg-language-switch').click();
    await delay(40);
    await visitSettingsSection(state, '连接与仓库');
    assert.equal(state.settingsRoot.querySelector('input[type="password"]').value, 'draft-credential');
    await visitSettingsSection(state, '文件与附件');
    assert.equal(state.settingsRoot.querySelector('[aria-label="General fragment size (MiB)"]').value, '37');
    assert.equal(state.secrets.get(state.plugin.data.tokenSecret), undefined);
    const chunkRow = state.settingsRoot.querySelector('[aria-label="General fragment size (MiB)"]').closest('.setting-item');
    chunkRow.querySelector('button').click();
    await delay(20);
    assert.match(state.modals.at(-1).titleEl.textContent, /chunk|fragment/i);
  } finally { await state.close(); }
});

test('language selection survives reopening without changing the repository or sync settings', async () => {
  const initial = await fixture(); let saved;
  try {
    initial.plugin.data.settings.repository = 'writer/notes';
    initial.plugin.data.settings.intervalMinutes = 45;
    initial.plugin.data.settings.autoSync = false;
    initial.plugin.saveData = async data => { saved = JSON.parse(JSON.stringify(data)); };
    await initial.plugin.openSettings();
    initial.settingsRoot.querySelector('.eg-language-switch').click(); await delay(30);
    assert.equal(saved.language, 'en');
  } finally { await initial.close(); }
  const reopened = await fixture({}, saved);
  try {
    await reopened.plugin.openSettings('网盘连接');
    assert.ok(reopened.settingsRoot.querySelector('[aria-label="Cloud provider"]'));
    assert.equal(reopened.plugin.data.settings.repository, 'writer/notes');
    assert.equal(reopened.plugin.data.settings.intervalMinutes, 45);
    assert.equal(reopened.plugin.data.settings.autoSync, false);
  } finally { await reopened.close(); }
});

test('running plugin exports only portable JSON and stages synced settings until restart', async () => {
  const state = await fixture();
  let saved;
  try {
    const p = state.plugin;
    const name = 'EasyNotesSync.settings.json';
    let json, file;
    state.app.vault.getAbstractFileByPath = path => path === name ? file : null;
    state.app.vault.create = async (path, value) => {
      assert.equal(path, name);
      json = value; file = Object.assign(new state.TFile(), { path, stat: { size: Buffer.byteLength(value) } });
    };
    p.engine.storage.read = async path => { assert.equal(path, name); return new TextEncoder().encode(json); };
    const stat = p.engine.storage.adapter.stat.bind(p.engine.storage.adapter);
    p.engine.storage.adapter.stat = async path => path === name && json !== undefined
      ? { type: 'file', size: Buffer.byteLength(json), mtime: 1, ctime: 1 } : stat(path);
    p.saveData = async value => { saved = JSON.parse(JSON.stringify(value)); };
    await p.openSettings('配置备份');
    state.settingsRoot.querySelector('[aria-label="导出 JSON"]').click(); await delay(25);
    const exported = JSON.parse(json);
    assert.equal(exported.plugin, 'easynotessync');
    assert.equal(exported.settings.intervalMinutes, p.data.settings.intervalMinutes);
    assert.deepEqual(JSON.parse(JSON.stringify(exported.settings.storageRules)), JSON.parse(JSON.stringify(p.data.settings.storageRules)));
    assert.equal(exported.settings.repository, undefined);
    assert.equal(exported.tokenSecret, undefined);
    const previous = p.data.settings.intervalMinutes;
    p.data.readPortableOnSync = true;
    p.data.settings.intervalMinutes = previous + 1;
    await p.stagePortable(json, true);
    assert.equal(p.data.pendingPortable, undefined, 'a locally exported configuration must not roll back newer settings');
    assert.equal(p.data.settings.intervalMinutes, previous + 1);
    p.data.settings.intervalMinutes = previous;
    exported.settings.intervalMinutes = 81;
    exported.settings.repository = 'wrong/repo';
    json = JSON.stringify(exported);
    p.data.readPortableOnSync = true;
    p.engine.sync = async () => {};
    p.records.save = async () => {};
    await p.synchronize(true);
    assert.equal(p.data.settings.intervalMinutes, previous);
    assert.equal(saved.pendingPortable.settings.intervalMinutes, 81);
    await assert.rejects(p.stagePortable('{"plugin":"other"}'));
    assert.equal(saved.pendingPortable.settings.intervalMinutes, 81);
    const syncedHash = saved.lastPortableHash;
    assert.equal(state.settingsRoot.querySelector('[data-eg-pending-config]').hidden, false);
    exported.settings.intervalMinutes = 62;
    await p.stagePortable(JSON.stringify(exported));
    assert.equal(saved.lastPortableHash, syncedHash);
    // A cloud read can finish after the user has staged a local import.
    await p.stagePortable('x'.repeat(1048577), true);
    assert.equal(saved.pendingPortable.settings.intervalMinutes, 62);
    exported.settings.intervalMinutes = 43;
    json = JSON.stringify(exported);
    await p.synchronize(true);
    assert.equal(saved.pendingPortable.settings.intervalMinutes, 62);
    assert.equal(p.data.settings.intervalMinutes, previous);
    p.data.settings.intervalMinutes = 73;
    p.data.settings.authorName = 'Local device author';
    await p.persist();
    assert.equal(saved.settings.intervalMinutes, 73);
    assert.equal(saved.pendingPortable.settings.intervalMinutes, 62);
  } finally { await state.close(); }
  const reopened = await fixture({}, saved);
  try {
    assert.equal(reopened.plugin.data.settings.intervalMinutes, 62);
    assert.equal(reopened.plugin.data.settings.authorName, 'Local device author');
    assert.equal(reopened.plugin.data.settings.repository, 'example/notes');
    assert.equal(reopened.plugin.data.pendingPortable, undefined);
    await reopened.plugin.openSettings('配置备份');
    assert.equal(reopened.settingsRoot.querySelector('[data-eg-pending-config]').hidden, true);
  } finally { await reopened.close(); }
});

test('desktop sync rejects a growing settings file without reading beyond its checked size', async () => {
  const state = await fixture();
  try {
    const p = state.plugin, records = [], ranges = [];
    const name = 'EasyNotesSync.settings.json';
    const content = new TextEncoder().encode(JSON.stringify({
      version: 1, plugin: 'easynotessync', language: 'zh', settings: { autoSync: false, intervalMinutes: 86 },
    }));
    const storage = p.engine.storage;
    let statReads = 0, fullReads = 0, growing = true;
    storage.adapter.stat = async path => path === name ? {
      type: 'file', size: growing && ++statReads > 1 ? 1048577 : content.length, ctime: 1, mtime: 1,
    } : null;
    storage.readNativeRange = async (...args) => { ranges.push(args); return content; };
    storage.read = async () => { fullReads++; return content; };
    storage.text = async () => { fullReads++; return new TextDecoder().decode(content); };
    p.data.readPortableOnSync = true;
    p.engine.sync = async () => {};
    p.records.save = async record => records.push(record);
    await p.synchronize(true);
    assert.equal(fullReads, 0);
    assert.deepEqual(ranges, [[name, 0, content.length]]);
    assert.equal(p.data.pendingPortable, undefined);
    assert.equal(records.at(-1).result, 'success');
    assert.match(records.at(-1).message, /超过 1 MiB/);
    growing = false;
    await p.synchronize(true);
    assert.equal(p.data.pendingPortable.settings.intervalMinutes, 86);
  } finally { await state.close(); }
});

test('mobile sync stops reading a growing settings resource and stages a stable file', async () => {
  const state = await fixture({ isMobile: true, isTablet: true });
  try {
    const p = state.plugin, records = [];
    const name = 'EasyNotesSync.settings.json';
    const content = new TextEncoder().encode(JSON.stringify({
      plugin: 'easynotessync', version: 1, language: 'zh', settings: { autoSync: false, intervalMinutes: 86 },
    }));
    const storage = p.engine.storage;
    let fullReads = 0, sent = 0, cancelled = false, growing = true, durable = false;
    storage.adapter.stat = async path => path === name
      ? { type: 'file', size: durable ? 1048577 : content.length, ctime: 1, mtime: 1 } : null;
    storage.adapter.getResourcePath = () => 'http://localhost/settings-test';
    storage.read = async () => { fullReads++; return content; };
    state.window.fetch = async () => new Response(new ReadableStream({
      pull(controller) {
        sent++;
        if (sent === 1) controller.enqueue(content);
        else if (growing) { durable = true; controller.enqueue(new Uint8Array([32])); }
        else controller.close();
      },
      cancel() { cancelled = true; },
    }));
    p.data.readPortableOnSync = true;
    p.engine.sync = async () => {};
    p.records.save = async record => records.push(record);
    await p.synchronize(true);
    assert.equal(fullReads, 0);
    assert.equal(cancelled, true);
    assert.equal(p.data.pendingPortable, undefined);
    assert.equal(records.at(-1).result, 'success');
    assert.match(records.at(-1).message, /在读取期间发生变化/);
    growing = durable = false;
    sent = 0;
    await p.synchronize(true);
    assert.equal(fullReads, 0);
    assert.equal(p.data.pendingPortable.settings.intervalMinutes, 86);
  } finally { await state.close(); }
});

test('language changes keep history search, author and date filters', async () => {
  const state = await fixture();
  try {
    state.setHistory([
      { oid: 'aaaaaaaa', commit: { message: 'planning', author: { name: 'Alice', timestamp: 1704067200 }, parent: [] } },
      { oid: 'bbbbbbbb', commit: { message: 'planning', author: { name: 'Bob', timestamp: 1704067200 }, parent: [] } },
      { oid: 'cccccccc', commit: { message: 'notes', author: { name: 'Alice', timestamp: 1704067200 }, parent: [] } },
    ]);
    await state.view.showPage('历史与恢复');
    const root = state.view.contentEl;
    const search = root.querySelector('[aria-label="搜索已加载历史"]');
    search.value = 'planning'; search.dispatchEvent(new state.window.Event('input'));
    const author = root.querySelector('[aria-label="按作者筛选"]');
    author.value = 'Alice'; author.dispatchEvent(new state.window.Event('change'));
    const from = root.querySelector('[aria-label="起始日期"]');
    from.value = '2023-12-31'; from.dispatchEvent(new state.window.Event('change'));
    await state.plugin.openSettings(); state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(40);
    assert.equal(root.querySelector('[aria-label="Search loaded history"]').value, 'planning');
    assert.equal(root.querySelector('[aria-label="Filter by author"]').value, 'Alice');
    assert.equal(root.querySelector('[aria-label="Start date"]').value, '2023-12-31');
    assert.equal(root.querySelectorAll('.eg-history-entry').length, 1);
    assert.match(root.querySelector('.eg-history-entry').textContent, /Alice/);
  } finally { await state.close(); }
});

test('phone and tablet language changes keep the sync draft and working navigation', async () => {
  for (const device of [{ isMobile: true, isPhone: true }, { isMobile: true, isTablet: true }]) {
    const state = await fixture(device);
    try {
      const input = state.view.contentEl.querySelector('[aria-label="标题"]');
      input.value = '手机与平板草稿'; input.dispatchEvent(new state.window.Event('input', { bubbles: true }));
      await state.plugin.openSettings(); state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(40);
      assert.equal(state.view.contentEl.querySelector('[aria-label="Title"]').value, '手机与平板草稿');
      assert.ok(state.view.contentEl.classList.contains(device.isPhone ? 'eg-phone' : 'eg-tablet'));
      state.view.contentEl.querySelector('[aria-label="History"]').click(); await delay(20);
      assert.equal(state.view.tab, '历史与恢复');
      state.view.contentEl.querySelector('[aria-label="Sync"]').click(); await delay(20);
      assert.equal(state.view.contentEl.querySelector('[aria-label="Title"]').value, '手机与平板草稿');
    } finally { await state.close(); }
  }
});

test('native plugin settings show all groups and keep settings out of the sidebar', async () => {
  const state = await fixture({ isMobile: true, isPhone: true });
  try {
    await state.plugin.openSettings();
    const root = state.settingsRoot;
    assert.deepEqual([...root.querySelectorAll('[data-eg-settings-target]')].map(section => section.getAttribute('data-eg-settings-target')),
      ['网盘连接', '连接与仓库', '自动同步', '文件与附件', '配置备份', '日志']);
    await visitSettingsSection(state, '连接与仓库');
    assert.ok(root.querySelector('[aria-label="代码托管平台"]'));
    assert.doesNotMatch(root.textContent, /阈值（MB）/);
    assert.doesNotMatch(root.textContent, /生成公钥和私钥/);
    assert.match(root.textContent, /邮箱/);
    assert.doesNotMatch(root.textContent, /同步记录/);
    assert.equal(state.view.contentEl.querySelector('[aria-label="代码托管平台"]'), null);
    assert.equal(state.view.tab, '同步');
    await visitSettingsSection(state, '自动同步');
    const interval = [...root.querySelectorAll('.setting-item')].find(item => item.textContent.includes('间隔（分钟）')).querySelector('input');
    interval.value = '45'; interval.dispatchEvent(new state.window.Event('input')); await delay(10);
    assert.equal(state.plugin.data.settings.intervalMinutes, 45);
    state.plugin.engine.running = true; state.settingsTab.updateStatus();
    assert.ok([...root.querySelectorAll('[data-eg-operation]')].every(control => control.disabled));
    assert.ok(root.contains(interval)); assert.equal(interval.value, '45');
    state.plugin.engine.running = false; state.settingsTab.updateStatus();
    state.settingsTab.hide();
    await state.settingsTab.render();
    assert.ok(root.contains(interval));
  } finally { await state.close(); }
});

test('settings deep link opens the tab registered with the plugin manifest ID', async () => {
  const state = await fixture();
  try {
    const opened = [];
    const openTab = state.app.setting.openTabById;
    const open = state.app.setting.open;
    state.app.setting.open = () => { open(); openTab(pluginManifest.id); };
    state.app.setting.openTabById = id => { opened.push(id); state.plugin.settingsTab.hide(); openTab(id); };
    await state.plugin.openSettings('自动同步');
    assert.deepEqual(opened, [pluginManifest.id]);
    assert.equal(state.settingsRoot.querySelector('[data-eg-settings-section="自动同步"]').hidden, false);
  } finally { await state.close(); }
});

test('settings navigation keeps drafts and opens sections in both languages', async () => {
  const state = await fixture({ isMobile: true, isPhone: true });
  try {
    let historyReads = 0;
    state.plugin.engine.hasHistory = async () => { historyReads++; return false; };
    await state.plugin.openSettings();
    const root = state.settingsRoot;
    assert.equal(root.querySelector('[data-eg-settings-navigation]').hidden, false);
    assert.equal(root.querySelector('[data-eg-settings-section]'), null);
    assert.equal(historyReads, 0);
    const git = root.querySelector('[data-eg-settings-target="连接与仓库"]');
    git.dispatchEvent(new state.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await state.settingsTab.renderTask;
    assert.ok(historyReads > 0);
    assert.equal(root.ownerDocument.activeElement, root.querySelector('.eg-settings-back'));
    const draft = root.querySelector('input[type="password"]');
    draft.value = 'unsaved draft'; draft.dispatchEvent(new state.window.Event('input', { bubbles: true }));
    root.querySelector('[aria-label="返回设置"]').click(); await delay(10);
    root.querySelector('[data-eg-settings-target="自动同步"]').click(); await delay(10);
    assert.equal(root.querySelector('[data-eg-settings-section="自动同步"]').hidden, false);
    assert.equal(root.querySelector('[data-eg-settings-section="文件与附件"]'), null);
    root.querySelector('[aria-label="返回设置"]').click(); await delay(10);
    assert.equal(root.querySelector('[data-eg-settings-navigation]').hidden, false);
    root.querySelector('[data-eg-settings-target="连接与仓库"]').click(); await delay(10);
    assert.equal(root.querySelector('input[type="password"]').value, 'unsaved draft');
    root.querySelector('[aria-label="返回设置"]').click(); await delay(10);
    state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(30);
    root.querySelector('[data-eg-settings-target="自动同步"]').click(); await delay(10);
    assert.ok(root.querySelector('[aria-label="Back to settings"]'));
  } finally { await state.close(); }
});

test('an inline LFS preview survives real engine notifications without losing the displayed comparison', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.diffExtensions = 'md,pdf,png';
    const image = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const pointer = new TextEncoder().encode(`version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 8\n`);
    state.setChanges([{ path: 'image.png', kind: '修改' }]);
    state.plugin.engine.blob = async () => pointer;
    state.plugin.engine.storage.read = async () => image;
    state.plugin.engine.storage.adapter.stat = async () => ({ type: 'file', size: image.length });
    state.view.selectedChange = 'image.png';
    for (const method of ['state', 'changes', 'head', 'blob', 'historyFileSize', 'reviewStatus', 'storage', 'transaction']) state.realEngine[method] = state.plugin.engine[method];
    let fail = true;
    state.realEngine.status = '同步完成';
    state.realEngine.lfs.smudge = async () => {
      state.realEngine.report('正在下载附件');
      if (fail) throw new Error('offline');
      return image;
    };
    state.plugin.engine = state.realEngine;
    await requestLocalChanges(state);
    const comparison = state.view.contentEl.querySelector('.eg-comparison');
    [...comparison.querySelectorAll('button')].find(item => item.textContent === '下载并预览附件').click(); await delay(30);
    assert.ok(state.view.contentEl.querySelector('.eg-comparison') === comparison, 'the displayed comparison should stay mounted');
    assert.match(comparison.querySelector('[role="alert"]').textContent, /offline/);
    assert.equal(state.realEngine.status, '同步完成');
    fail = false;
    [...comparison.querySelectorAll('button')].find(item => item.textContent === '下载失败，点击重试').click(); await delay(30);
    assert.equal(comparison.querySelectorAll('img').length, 2);
    assert.equal(state.realEngine.status, '同步完成');
    await state.view.onClose();
  } finally { await state.close(); }
});

test('file changes during a preview download refresh afterward and preserve the commit description', async () => {
  const state = await fixture();
  try {
    await requestLocalChanges(state);
    state.plugin.data.settings.refreshIntervalSeconds = 0.1;
    for (const method of ['state', 'changes', 'head', 'blob', 'reviewStatus', 'storage', 'transaction']) state.realEngine[method] = state.plugin.engine[method];
    let finish;
    state.realEngine.lfs.smudge = () => new Promise(resolve => { finish = resolve; });
    state.plugin.engine = state.realEngine;
    const input = state.view.contentEl.querySelector('[aria-label="标题"]');
    input.value = 'keep this description'; input.dispatchEvent(new state.window.Event('input'));
    const loading = state.realEngine.attachment(new Uint8Array());
    state.setChanges([{ path: 'note.md', kind: '修改' }, { path: 'second.md', kind: '新增' }]);
    state.modify(); await delay(380);
    assert.match(state.view.contentEl.textContent, /1 个文件有修改/);
    finish(new Uint8Array()); await loading; await delay(150);
    assert.match(state.view.contentEl.textContent, /2 个文件有修改/);
    assert.equal(state.view.contentEl.querySelector('[aria-label="标题"]').value, 'keep this description');
  } finally { await state.close(); }
});

test('phone file details preserve the drafted description and return to the list position', async () => {
  const state = await fixture({ isMobile: true, isPhone: true });
  try {
    await requestLocalChanges(state);
    assert.ok(state.view.contentEl.classList.contains('eg-phone'));
    assert.ok([...state.view.contentEl.querySelectorAll('.eg-button')].every(button => button.classList.contains('eg-touch-button')));
    const input = state.view.contentEl.querySelector('[aria-label="标题"]');
    input.value = 'phone draft'; input.dispatchEvent(new state.window.Event('input'));
    state.view.contentEl.scrollTop = 144;
    let scrolled;
    state.window.HTMLElement.prototype.scrollIntoView = function () { scrolled = this; };
    [...state.view.contentEl.querySelectorAll('button')].find(item => item.textContent === '查看内容').click(); await delay(30);
    assert.ok(state.view.contentEl.querySelector('.eg-body.eg-detail-page'));
    assert.ok(scrolled?.classList.contains('eg-workspace'));
    [...state.view.contentEl.querySelectorAll('button')].find(item => item.textContent === '返回文件列表').click(); await delay(30);
    assert.equal(state.view.contentEl.querySelector('.eg-body.eg-detail-page'), null);
    assert.equal(state.view.contentEl.scrollTop, 144);
    assert.equal(state.view.contentEl.querySelector('[aria-label="标题"]').value, 'phone draft');
  } finally { await state.close(); }
});

test('applying a conflict moves focus to the next available decision', async () => {
  const state = await fixture();
  try {
    const p = state.plugin;
    let paths = ['first.md', 'second.md'];
    p.engine.transaction = async () => ({ id: 'next-conflict', phase: 'conflict', conflicts: paths, resolved: [], applied: [], base: {} });
    p.engine.conflictVersions = async () => ({ local: new TextEncoder().encode('local\n'), remote: new TextEncoder().encode('remote\n'), merged: null });
    p.engine.resolveConflicts = async () => { paths = ['second.md']; };
    await state.view.showPage('需要处理');
    const root = state.view.contentEl;
    root.querySelector('.eg-conflict-picker-options button').click();
    await delay(20);
    root.querySelector('[aria-label="first.md 本机"]').click();
    const apply = root.querySelector('[aria-label="应用选择"]');
    apply.focus();
    apply.click();
    await delay(30);
    assert.ok(root.querySelector('[aria-label="second.md 本机"]'));
    assert.equal(state.window.document.activeElement?.getAttribute('aria-label'), 'second.md 本机');
  } finally { await state.close(); }
});

test('tablet and phone resizing preserve conflict choices and focus and respect busy state', async () => {
  const state = await fixture({ isMobile: true, isTablet: true });
  try {
    state.setTransaction({ id: 'tablet-conflict', phase: 'conflict', conflicts: ['note.md'] });
    await state.view.showPage('需要处理');
    const input = state.view.contentEl.querySelector('input[value="remote"]');
    input.closest('label').click(); input.focus();
    state.platform.isPhone = true; state.platform.isTablet = false;
    state.window.dispatchEvent(new state.window.Event('resize'));
    assert.ok(state.view.contentEl.classList.contains('eg-phone'));
    assert.ok(state.view.contentEl.querySelector('input[value="remote"]') === input);
    assert.equal(input.checked, true); assert.ok(state.window.document.activeElement === input);
    state.platform.isPhone = false; state.platform.isTablet = true;
    state.window.dispatchEvent(new state.window.Event('resize'));
    assert.ok(state.view.contentEl.classList.contains('eg-tablet'));
    state.plugin.engine.running = true; state.view.updateStatus(false);
    assert.equal(input.disabled, true); assert.equal(input.checked, true);
    state.plugin.engine.running = false; state.view.updateStatus(false);
    assert.equal(input.disabled, false);
  } finally { await state.close(); }
});

test('comparison controls adapt between phone and tablet without rebuilding the selected comparison', async () => {
  const state = await fixture({ isMobile: true, isPhone: true });
  try {
    state.view.compare('note.md', new TextEncoder().encode('old\n'), new TextEncoder().encode('new\n'));
    const modal = state.modals.at(-1);
    const control = modal.contentEl.querySelector('[data-eg-compare-mode="columns"]');
    assert.equal(control.textContent, '上下比较');
    control.click();
    const comparison = modal.contentEl.querySelector('.eg-compare');
    state.platform.isPhone = false; state.platform.isTablet = true;
    state.window.dispatchEvent(new state.window.Event('resize'));
    assert.equal(control.textContent, '双栏比较');
    assert.equal(control.getAttribute('aria-pressed'), 'true');
    assert.ok(modal.contentEl.querySelector('.eg-compare') === comparison);
    assert.ok(modal.contentEl.classList.contains('eg-tablet'));
    modal.close();
    state.platform.isPhone = true; state.platform.isTablet = false;
    state.window.dispatchEvent(new state.window.Event('resize'));
    assert.equal(control.textContent, '双栏比较');
  } finally { await state.close(); }
});

test('mixed per-region UI selections apply only after every region is chosen', async () => {
  const state = await fixture();
  try {
    const bytes = text => new TextEncoder().encode(text);
    state.setTransaction({ id: 'regions', phase: 'conflict', conflicts: ['note.md'] });
    state.plugin.engine.conflictVersions = async () => ({ base: bytes('one\n\ntwo\n\nthree'),
      local: bytes('local one\n\ntwo\n\nlocal three'), remote: bytes('remote one\n\ntwo\n\nremote three'), merged: null });
    let applied;
    state.plugin.engine.resolveConflicts = async selections => { applied = selections; state.setTransaction(null); };
    await state.view.showPage('需要处理');
    const rows = state.view.contentEl.querySelectorAll('.eg-conflict-row');
    assert.equal(rows.length, 2);
    rows[0].querySelectorAll('label')[0].click();
    const apply = [...state.view.contentEl.querySelectorAll('button')].find(button => button.textContent === '应用选择');
    assert.equal(apply.disabled, true);
    rows[1].querySelectorAll('label')[1].click();
    assert.equal(apply.disabled, false);
    apply.click(); await delay(30);
    assert.equal(applied[0].choice, 'edit');
    assert.equal(applied[0].edited, 'local one\n\ntwo\n\nremote three');
  } finally { await state.close(); }
});

test('column checkboxes reflect mixed selection, select all, clear and lock while applying', async () => {
  const state = await fixture();
  try {
    state.setTransaction({ id: 'column-selection', conflicts: ['one.md'] });
    const bytes = text => new TextEncoder().encode(text);
    state.plugin.engine.conflictVersions = async () => ({ local: bytes('a\nshared\nb'), remote: bytes('x\nshared\ny'), merged: null });
    await state.view.showPage('需要处理');
    const root = state.view.contentEl;
    const local = () => root.querySelector('[data-eg-conflict-all="local"]');
    const remote = () => root.querySelector('[data-eg-conflict-all="remote"]');
    assert.equal(local().checked, false); assert.equal(local().indeterminate, false);
    root.querySelector('.eg-conflict-option').click();
    assert.equal(local().indeterminate, true); assert.equal(local().getAttribute('aria-checked'), 'mixed');
    assert.equal(remote().indeterminate, false);
    root.querySelectorAll('.eg-conflict-row')[1].querySelector('input[value="remote"]').click();
    assert.equal(remote().indeterminate, true);
    await state.view.render();
    assert.equal(local().indeterminate, true); assert.equal(remote().indeterminate, true);
    local().closest('label').click();
    assert.equal(local().checked, true); assert.equal(local().indeterminate, false);
    assert.equal(remote().checked, false); assert.equal(remote().indeterminate, false);
    local().click();
    assert.equal(root.querySelectorAll('[data-eg-conflict-choice]:checked').length, 0);
    remote().click();
    assert.equal(remote().checked, true); assert.equal(local().checked, false);
    state.plugin.engine.running = true; state.view.updateStatus(false);
    assert.equal(local().disabled, true); assert.equal(remote().disabled, true);
    state.plugin.engine.running = false; state.view.updateStatus(false);
    assert.equal(local().disabled, false); assert.equal(remote().checked, true);
  } finally { await state.close(); }
});

test('history lists the commit title and displays its multiline description on selection', async () => {
  const state = await fixture();
  try {
    state.setHistory([{ oid: 'revision', commit: { message: '修改笔记\n\n修正标题\n补上来源\n', author: { name: 'A', timestamp: 1 }, parent: [] } }]);
    await state.view.showPage('历史与恢复');
    const root = state.view.contentEl;
    assert.equal(root.querySelector('.eg-history-message').textContent, '修改笔记');
    root.querySelector('.eg-history-entry').click();
    await delay(15);
    assert.equal(root.querySelector('.eg-detail-pane h3').textContent, '修改笔记');
    assert.equal(root.querySelector('.eg-history-description').textContent, '修正标题\n补上来源');
  } finally { await state.close(); }
});

test('opening sync uses the right sidebar and reuses the existing view', async () => {
  const state = await fixture();
  try {
    state.leaves.length = 0;
    let rightCalls = 0; let loaded = 0; let revealed;
    const leaf = { view: state.view, loadIfDeferred: async () => { loaded++; }, setViewState: async value => {
      assert.equal(value.type, 'easy-github'); state.leaves.push(leaf);
    } };
    state.plugin.app.workspace.getRightLeaf = split => { assert.equal(split, false); rightCalls++; return leaf; };
    state.plugin.app.workspace.getLeaf = () => { throw new Error('unexpected editor tab'); };
    state.plugin.app.workspace.revealLeaf = async value => { revealed = value; };
    assert.ok(await state.plugin.open() === state.view);
    assert.ok(revealed === leaf); assert.equal(rightCalls, 1);
    await state.plugin.open(); assert.equal(rightCalls, 1); assert.equal(loaded, 2);
  } finally { await state.close(); }
});
test('conflict action reuses one editor tab without replacing the note or rebuilding on progress', async () => {
  const state = await fixture();
  try {
    state.setTransaction({ id: 'central-test', conflicts: ['note.md'] });
    const note = { view: { getViewType: () => 'markdown' } };
    state.leaves.push(note);
    let revealed, reads = 0;
    const read = state.plugin.engine.conflictVersions;
    state.plugin.engine.conflictVersions = async path => { reads++; return read(path); };
    state.app.workspace.revealLeaf = async leaf => { revealed = leaf; };
    await Promise.all([state.plugin.openPage('需要处理'), state.plugin.openPage('需要处理')]);
    const [editor] = state.app.workspace.getLeavesOfType('easynotessync-conflicts');
    assert.equal(revealed, editor);
    assert.equal(state.view.tab, '同步');
    assert.deepEqual(state.app.workspace.getLeavesOfType('markdown'), [note]);
    const root = editor.view.contentEl;
    assert.ok(root.querySelector('.eg-conflict-option'));
    assert.equal(root.querySelector('.eg-main-tabs'), null);
    assert.equal(reads, 1);
    for (let index = 0; index < 20; index++) editor.view.updateStatus(true);
    await state.plugin.openPage('需要处理');
    assert.equal(reads, 1);
    assert.equal(state.app.workspace.getLeavesOfType('easynotessync-conflicts').length, 1);
    await editor.view.onClose();
    assert.equal(root.children.length, 0);
  } finally { await state.close(); }
});
test('reopening an existing conflict document picks up a new Git conflict', async () => {
  const state = await fixture();
  try {
    state.setTransaction(null);
    await state.plugin.openPage('需要处理');
    const editor = state.app.workspace.getLeavesOfType('easynotessync-conflicts')[0].view;
    assert.match(editor.contentEl.textContent, /没有需要处理的冲突/);
    state.setTransaction({ id: 'new-conflict', phase: 'conflict', conflicts: ['note.md'] });
    await state.plugin.openPage('需要处理');
    assert.match(editor.contentEl.textContent, /note\.md/);
    assert.ok(editor.contentEl.querySelector('[data-eg-conflict-choice]'));
  } finally { await state.close(); }
});
test('reopening an existing conflict document picks up a new cloud conflict', async () => {
  const state = await fixture();
  try {
    const records = [];
    const bytes = text => new TextEncoder().encode(text);
    let reads = 0;
    state.plugin.cloud = { conflicts: async () => { reads++; return records; }, versions: async () => ({
      conflict: records[0], local: bytes('local'), remote: bytes('remote'),
    }) };
    await state.plugin.openPage('需要处理');
    const editor = state.app.workspace.getLeavesOfType('easynotessync-conflicts')[0].view;
    assert.match(editor.contentEl.textContent, /没有需要处理的冲突/);
    records.push({ path: 'cloud.md', reason: '不同', local: 'a', remote: 'b' });
    reads = 0;
    await state.plugin.openPage('需要处理');
    assert.match(editor.contentEl.textContent, /cloud\.md/);
    assert.equal(reads, 1);
  } finally { await state.close(); }
});
test('reopening a conflict document discards inventory from a replaced cloud connection', async () => {
  const state = await fixture();
  try {
    await state.plugin.openPage('需要处理');
    const editor = state.app.workspace.getLeavesOfType('easynotessync-conflicts')[0].view;
    let release, obsoletePreviews = 0;
    state.plugin.cloud = { conflicts: () => new Promise(resolve => { release = resolve; }), versions: async () => { obsoletePreviews++; } };
    const reopening = state.plugin.openPage('需要处理');
    await delay(0);
    state.plugin.cloud = { conflicts: async () => [] };
    release([{ path: 'old-cloud.md' }]);
    await reopening;
    assert.equal(obsoletePreviews, 0);
    assert.match(editor.contentEl.textContent, /没有需要处理的冲突/);
    assert.doesNotMatch(editor.contentEl.textContent, /old-cloud\.md/);
  } finally { await state.close(); }
});

test('reopening an apply conflict refreshes the live local size even when the journal is unchanged', async () => {
  const state = await fixture();
  try {
    state.setTransaction({ id: 'same-journal', phase: 'apply', conflicts: ['recording.wav'] });
    const engine = state.plugin.engine;
    let size = 101;
    engine.storage.adapter.stat = async () => ({ type: 'file', size: size * 1048576, mtime: size, ctime: 1 });
    engine.conflictVersions = async () => { throw Error('full file preview must not run'); };
    await state.plugin.openPage('需要处理');
    const editor = state.app.workspace.getLeavesOfType('easynotessync-conflicts')[0].view;
    const root = editor.contentEl;
    assert.match(root.textContent, /101\.00 MiB/);
    const select = root.querySelector('[data-eg-conflict-select]');
    select.value = 'remote'; select.dispatchEvent(new state.window.Event('change'));
    await state.plugin.openPage('需要处理');
    assert.equal(root.querySelector('[data-eg-conflict-select]'), select);
    size = 103;
    await state.plugin.openPage('需要处理');
    assert.match(root.textContent, /103\.00 MiB/);
    assert.equal(root.querySelector('[data-eg-conflict-select]').value, '');
    assert.equal(root.querySelector('[aria-label="应用选择"]').disabled, true);
  } finally { await state.close(); }
});

test('refreshing the conflict document preserves an unchanged selection when another conflict appears', async () => {
  const state = await fixture();
  try {
    state.setTransaction({ id: 'draft-test', phase: 'conflict', conflicts: ['note.md'] });
    const records = []; const bytes = text => new TextEncoder().encode(text);
    state.plugin.cloud = { conflicts: async () => records, versions: async () => ({
      conflict: records[0], local: bytes('local'), remote: bytes('remote'),
    }) };
    await state.plugin.openPage('需要处理');
    const editor = state.app.workspace.getLeavesOfType('easynotessync-conflicts')[0].view;
    editor.contentEl.querySelector('[data-eg-conflict-choice]').click();
    records.push({ path: 'cloud.md', reason: '不同', local: 'a', remote: 'b' });
    await state.plugin.openPage('需要处理');
    assert.equal(editor.contentEl.querySelector('[data-eg-conflict-choice]').checked, true);
    assert.match(editor.contentEl.textContent, /cloud\.md/);
  } finally { await state.close(); }
});
test('native settings open the requested section even with a broken journal', async () => {
  const state = await fixture();
  try {
    const visited = [];
    state.window.HTMLElement.prototype.scrollIntoView = function () { visited.push(this.getAttribute('data-eg-settings-section')); };
    state.plugin.engine.transaction = async () => { throw new Error('broken journal'); };
    await state.view.render();
    await state.plugin.openSettings();
    assert.ok(state.settingsRoot.querySelector('[data-eg-settings-target="连接与仓库"]'));
    assert.ok(state.settingsRoot.querySelector('[data-eg-settings-target="网盘连接"]'));
    assert.equal(state.settingsRoot.querySelector('[data-eg-settings-navigation]').hidden, false);
    await state.plugin.openSettings('自动同步'); assert.equal(visited.at(-1), '自动同步');
    await visitSettingsSection(state, '连接与仓库');
    const input = state.settingsRoot.querySelector('input[type="password"]');
    input.value = 'unsubmitted draft';
    await visitSettingsSection(state, '日志');
    assert.ok(state.settingsRoot.contains(input)); assert.equal(input.value, 'unsubmitted draft');
  } finally { await state.close(); }
});

test('compact tools keep accessible names and short visible captions', async () => {
  const state = await fixture();
  try {
    const root = state.view.contentEl;
    const tool = root.querySelector('[aria-label="检查远程更新"]');
    assert.ok(tool.classList.contains('eg-tool-button'));
    assert.equal(tool.getAttribute('title'), '检查远程更新');
    assert.equal(tool.getAttribute('data-eg-short-label'), '检查');
    const sync = root.querySelector('[aria-label="保存并同步"]');
    assert.equal(sync.getAttribute('data-eg-short-label'), '同步');
    await state.plugin.openSettings('连接与仓库');
    assert.equal(state.settingsRoot.querySelector('.eg-help').open, false);
    assert.ok(state.settingsRoot.querySelector('[aria-label="打开 GitHub 创建访问令牌"]'));
  } finally { await state.close(); }
});

test('native settings adopt a detected Git repository and preserve credential references', async () => {
  const state = await fixture();
  try {
    const found = { provider: 'github', repository: 'desktop/notes', remote: 'origin', branch: 'master',
      authorName: 'Desktop author', authorEmail: 'desktop@example.com', url: 'https://github.com/desktop/notes.git', remotes: ['origin'] };
    state.plugin.engine.storage.adapter.exists = async () => false;
    state.plugin.engine.existingRepository = async () => found;
    state.plugin.engine.validateExisting = async () => found;
    let protectedFiles = false;
    state.plugin.engine.protectExistingFiles = async () => { protectedFiles = true; };
    state.plugin.engine.report = () => {};
    const secret = state.plugin.data.tokenSecret;
    await state.plugin.openSettings('连接与仓库');
    const adopt = state.settingsRoot.querySelector('[aria-label="接入仓库"]');
    assert.ok(adopt); assert.match(state.settingsRoot.textContent, /origin · master/);
    adopt.click(); await delay(30);
    assert.equal(state.plugin.data.settings.repositoryMode, 'existing');
    assert.equal(state.plugin.data.settings.repository, 'desktop/notes');
    assert.equal(state.plugin.data.settings.branch, 'master');
    assert.match(state.plugin.data.settings.authorName, /^ENSYC-\d{8}$/);
    assert.equal(state.plugin.data.tokenSecret, secret); assert.equal(protectedFiles, true);
    assert.ok(state.settingsRoot.querySelector('[aria-label="重新识别"]'));
  } finally { await state.close(); }
});
test('failed existing-repository adoption restores settings and reports a busy repository', async () => {
  const state = await fixture();
  try {
    state.plugin.engine.storage.adapter.exists = async () => false;
    state.plugin.engine.validateExisting = async () => ({ provider: 'github', repository: 'desktop/notes', remote: 'origin', branch: 'main', authorName: '', authorEmail: '' });
    state.plugin.engine.protectExistingFiles = async () => {};
    const previous = JSON.stringify(state.plugin.data.settings);
    state.plugin.saveData = async () => { throw new Error('persist failed'); };
    await assert.rejects(state.plugin.adoptExistingRepository(), /persist failed/);
    assert.equal(JSON.stringify(state.plugin.data.settings), previous);
    state.plugin.engine.running = true;
    await assert.rejects(state.plugin.adoptExistingRepository(), /已有操作/);
  } finally { await state.close(); }
});

test('existing repository stays disconnected if protecting internal files fails', async () => {
  const state = await fixture();
  try {
    state.plugin.engine.storage.adapter.exists = async () => false;
    state.plugin.engine.validateExisting = async () => ({ provider: 'github', repository: 'desktop/notes', remote: 'origin', branch: 'main', authorName: '', authorEmail: '' });
    state.plugin.engine.protectExistingFiles = async () => { throw new Error('exclude write failed'); };
    const previous = JSON.stringify(state.plugin.data.settings); let writes = 0;
    state.plugin.saveData = async () => { writes++; };
    await assert.rejects(state.plugin.adoptExistingRepository(), /exclude write failed/);
    assert.equal(JSON.stringify(state.plugin.data.settings), previous);
    assert.equal(writes, 0);
  } finally { await state.close(); }
});

test('the 100 MB default upgrades previous defaults while retaining custom LFS thresholds', async () => {
  for (const [version, threshold, expected] of [[1, 30, 100], [0, 10, 100], [1, 64, 64], [2, 30, 30]]) {
    const state = await fixture({}, { settingsVersion: version, settings: { repository: 'example/notes', lfsThresholdMB: threshold } });
    try { assert.equal(state.plugin.data.settings.lfsThresholdMB, expected); assert.equal(state.plugin.data.settingsVersion, 9); }
    finally { await state.close(); }
  }
});

test('settings no longer display a separate local regex editor', async () => {
  const state = await fixture();
  try {
    await state.plugin.openSettings('文件与附件');
    const editor = state.settingsRoot.querySelector('[aria-label="排除正则"]');
    assert.equal(editor, null);
  } finally { await state.close(); }
});

test('native settings group related rows in shared cards with headings outside', async () => {
  const state = await fixture();
  try {
    await state.plugin.openSettings('自动同步');
    const root = state.settingsRoot;
    assert.equal(root.querySelectorAll('.eg-settings-card').length, 1);
    const section = root.querySelector('[data-eg-settings-section="自动同步"]');
    assert.equal(section.querySelectorAll('.eg-settings-card').length, 1);
    assert.equal(section.querySelectorAll('.eg-sync-settings-group').length, 3);
    assert.equal(section.querySelector('summary').textContent, '自动同步');
    assert.equal(root.querySelector('[aria-label="复制诊断信息"]'), null);
  } finally { await state.close(); }
});

test('startup repository measurement waits for an idle slot before running once', async () => {
  const state = await fixture(), original = state.window.setTimeout;
  try {
    const scheduled = []; let checks = 0;
    state.window.setTimeout = (fn, ms) => { scheduled.push({ fn, ms }); return scheduled.length; };
    state.plugin.checkGitSize = async () => { checks++; };
    state.events.get('layout-ready')();
    const initial = scheduled.find(timer => timer.ms === 300000);
    scheduled.length = 0;
    state.plugin.engine.running = true; initial.fn();
    assert.equal(checks, 0);
    assert.equal(scheduled.length, 1);
    state.plugin.engine.running = false; scheduled.pop().fn();
    assert.equal(checks, 1);
    assert.equal(scheduled.length, 0);
  } finally { state.window.setTimeout = original; await state.close(); }
});

test('simultaneous storage requests count the repository once and skip its LFS cache', async () => {
  const state = await fixture();
  try {
    const p = state.plugin, visited = [];
    p.engine.gitdir = '.git';
    p.engine.storage.adapter.stat = async path => path === '.git' ? { type: 'folder' } : { type: 'file', size: 8 };
    p.engine.storage.adapter.list = async path => {
      visited.push(path);
      if (path === '.git') return { files: ['.git/HEAD'], folders: ['.git/objects', '.git/lfs'] };
      assert.equal(path, '.git/objects');
      return { files: ['.git/objects/data'], folders: [] };
    };
    const first = p.gitStorageBytes(), second = p.gitStorageBytes();
    assert.deepEqual(await Promise.all([first, second]), [16, 16]);
    assert.deepEqual(visited, ['.git', '.git/objects']);
    assert.equal(await p.gitStorageBytes(), 16);
    assert.equal(visited.length, 4);
  } finally { await state.close(); }
});

test('closing the storage dialog stops disk reads unless another measurement still needs them', async () => {
  const state = await fixture();
  try {
    const p = state.plugin, adapter = p.engine.storage.adapter;
    p.engine.gitdir = '.git';
    for (const shared of [false, true]) {
      let release, entered, stats = 0;
      const listed = new Promise(resolve => { entered = resolve; });
      adapter.stat = async path => path === '.git' ? { type: 'folder' } : (stats++, { type: 'file', size: 4 });
      adapter.list = async () => { entered(); await new Promise(resolve => { release = resolve; }); return { files: ['.git/a', '.git/b'], folders: [] }; };
      const dialog = p.showGitStorage();
      await listed;
      const background = shared ? p.gitStorageBytes() : undefined;
      state.modals.at(-1).close();
      release();
      await dialog;
      if (shared) assert.equal(await background, 8);
      assert.equal(stats, shared ? 2 : 0);
    }
  } finally { await state.close(); }
});

test('storage measurement counts a submodule named lfs but excludes its own LFS cache', async () => {
  const state = await fixture();
  try {
    const p = state.plugin, submodule = '.git/modules/lfs';
    const tree = {
      '.git': { files: ['.git/HEAD'], folders: ['.git/modules', '.git/lfs'] },
      '.git/modules': { files: [], folders: [submodule] },
      [submodule]: { files: [submodule + '/HEAD'], folders: [submodule + '/objects', submodule + '/lfs'] },
      [submodule + '/objects']: { files: [submodule + '/objects/pack'], folders: [] },
    };
    p.engine.gitdir = '.git';
    p.engine.storage.adapter.stat = async path => tree[path] ? { type: 'folder' } : { type: 'file', size: 10 };
    p.engine.storage.adapter.list = async path => { assert.ok(tree[path], path); return tree[path]; };
    assert.equal(await p.gitStorageBytes(), 30);
  } finally { await state.close(); }
});

test('storage dialog opens before measurement and stays closed after dismissal', async () => {
  const state = await fixture();
  try {
    const p = state.plugin;
    let finish;
    p.gitStorageBytes = () => new Promise(resolve => { finish = resolve; });
    const pending = p.showGitStorage();
    const modal = state.modals.at(-1);
    assert.ok(modal.modalEl.isConnected);
    assert.match(modal.contentEl.textContent, /正在统计/);
    modal.close();
    finish(1024 ** 3);
    await pending;
    assert.equal(modal.modalEl.isConnected, false);
    assert.equal(modal.contentEl.querySelector('button'), null);
    await p.showGitStorage(1024 ** 3);
    assert.match(state.modals.at(-1).contentEl.textContent, /1\.00 GiB/);
    for (const [bytes, label] of [[0, '0 B'], [900, '900 B'], [1536, '1.50 KiB'], [2097152, '2.00 MiB']]) {
      await p.showGitStorage(bytes);
      assert.ok(state.modals.at(-1).contentEl.textContent.includes(label));
    }
  } finally { await state.close(); }
});

test('history retention is previewed on demand for the private repository and invalid counts are blocked', async () => {
  const state = await fixture();
  try {
    const calls = [];
    state.plugin.engine.previewHistoryRetention = async count => { calls.push(count); return { count: 3, depth: 2, hasOlder: true }; };
    await state.plugin.showGitStorage(0);
    const modal = state.modals.at(-1);
    const input = modal.contentEl.querySelector('input[type=number]');
    const preview = [...modal.contentEl.querySelectorAll('button')].find(button => button.textContent === '预览保留结果');
    assert.equal(input.value, '100'); assert.deepEqual(calls, []);
    for (const [value, blocked] of [['0', true], ['1.5', true], ['10001', true], ['2', false]]) {
      input.value = value; input.dispatchEvent(new state.window.Event('input')); assert.equal(preview.disabled, blocked);
    }
    preview.click(); await delay(5);
    assert.deepEqual(calls, [2]); assert.match(modal.contentEl.textContent, /预计保留 3 条提交/);
    input.value = '7'; input.dispatchEvent(new state.window.Event('input'));
    assert.doesNotMatch(modal.contentEl.textContent, /预计保留/);
    modal.close();
    state.plugin.data.settings.repositoryMode = 'existing';
    await state.plugin.showGitStorage(0);
    assert.equal(state.modals.at(-1).contentEl.querySelector('input[type=number]'), null);
    assert.match(state.modals.at(-1).contentEl.textContent, /历史清理仅适用于由 EasyNotesSync 管理的本地仓库/);
  } finally { await state.close(); }
});

test('desktop history cleanup requires an explicit preview and confirmation', async () => {
  const state = await fixture();
  try {
    const plugin = state.plugin, calls = [];
    plugin.engine.nativeHistory = {};
    plugin.engine.head = async () => 'verified-head';
    plugin.engine.previewHistoryRetention = async () => ({ count: 3, depth: 2, hasOlder: true });
    plugin.engine.cleanLocalHistory = async (...args) => { calls.push(args); return 3; };
    plugin.gitStorageBytes = async () => 512;
    await plugin.showGitStorage(1024);
    const content = state.modals.at(-1).contentEl;
    const buttons = [...content.querySelectorAll('button')];
    const preview = buttons.find(item => item.textContent === '预览保留结果');
    const confirm = buttons.find(item => item.textContent === '确认清理本机历史');
    assert.equal(confirm.hidden, true);
    const input = content.querySelector('input[type=number]');
    input.value = '2'; input.dispatchEvent(new state.window.Event('input'));
    preview.click(); await delay(5);
    assert.equal(confirm.hidden, false); assert.deepEqual(calls, []);
    confirm.click(); await delay(5);
    assert.deepEqual(calls[0].slice(0, 3), [2, 'verified-head', 3]);
    assert.equal(calls[0][3](), true);
    assert.match(content.textContent, /已保留 3 条/);
    assert.match(content.textContent, /512 B/);
    preview.click(); await delay(5);
    plugin.data.settings.repository = 'other/notes';
    confirm.click(); await delay(5);
    assert.equal(calls[0][3](), false);
    assert.equal(calls.length, 1);
    assert.match(content.textContent, /仓库已变化/);
    state.modals.at(-1).close();
    plugin.data.settings.repository = '';
    await plugin.showGitStorage(1024);
    const unbound = state.modals.at(-1).contentEl;
    unbound.querySelector('[aria-label="预览保留结果"]').click(); await delay(5);
    assert.match(unbound.textContent, /预计保留 3 条/);
    assert.equal(unbound.querySelector('[aria-label="确认清理本机历史"]').hidden, true);
    assert.match(unbound.textContent, /连接 Git 仓库并同步/);
  } finally { await state.close(); }
});

test('history cleanup keeps its success message when the storage refresh fails', async () => {
  const state = await fixture();
  try {
    const { plugin } = state;
    plugin.engine.nativeHistory = {};
    plugin.engine.head = async () => 'verified-head';
    plugin.engine.previewHistoryRetention = async () => ({ count: 3, depth: 2, hasOlder: true });
    plugin.engine.cleanLocalHistory = async () => 3;
    plugin.gitStorageBytes = async () => { throw new Error('storage unavailable'); };
    await plugin.showGitStorage(1024);
    const { contentEl } = state.modals.at(-1);
    contentEl.querySelector('[aria-label="预览保留结果"]').click(); await delay(5);
    contentEl.querySelector('[aria-label="确认清理本机历史"]').click(); await delay(5);
    const [storage, result] = contentEl.querySelectorAll('[role=status]');
    assert.match(result.textContent, /已保留 3 条本机提交/);
    assert.match(storage.textContent, /清理后空间统计失败.*storage unavailable/);
    assert.doesNotMatch(storage.textContent, /1\.00 KiB/);
  } finally { await state.close(); }
});

test('stopping tracking of plugin directories lists the scope and waits for confirmation', async () => {
  const state = await fixture();
  try {
    let calls = 0;
    const directories = ['.obsidian/plugins/easynotessync', '.obsidian/plugins/easy-github'];
    state.plugin.pluginProtection = { tracked: true, directories, untrack: async () => { calls++; } };
    await state.plugin.openSettings('连接与仓库');
    const action = state.settingsRoot.querySelector('[aria-label="停止跟踪，保留本机文件"]');
    action.click();
    const dialog = state.modals.at(-1);
    assert.deepEqual([...dialog.contentEl.querySelectorAll('li')].map(row => row.textContent), directories);
    dialog.contentEl.querySelector('[aria-label="取消"]').click();
    assert.equal(calls, 0);
    action.click();
    state.modals.at(-1).contentEl.querySelector('[aria-label="确认停止跟踪并保留本地文件"]').click();
    await delay(10);
    assert.equal(calls, 1);
    assert.equal(state.plugin.pluginProtection.tracked, false);
  } finally { await state.close(); }
});

test('Git settings enable scheduled cleanup explicitly and save its interval and count', async () => {
  const state = await fixture();
  try {
    const p = state.plugin;
    p.engine.nativeHistory = {};
    p.data.settings.repository = 'example/notes';
    await p.openSettings('连接与仓库');
    const rows = [...state.settingsRoot.querySelectorAll('.setting-item')];
    const toggle = rows.find(row => row.textContent.includes('自动清理本机历史')).querySelector('input');
    const days = state.settingsRoot.querySelector('[aria-label="清理间隔（天）"]');
    const keep = state.settingsRoot.querySelector('[aria-label="本机历史保留条数"]');
    assert.equal(toggle.checked, false);
    assert.equal(days.value, '30'); assert.equal(keep.value, '100');
    toggle.checked = true; toggle.dispatchEvent(new state.window.Event('change')); await delay(5);
    assert.equal(p.data.historyCleanup.binding, p.historyCleanupBinding());
    assert.ok(Date.now() - p.data.historyCleanup.last < 5000);
    days.value = '7'; days.dispatchEvent(new state.window.Event('blur'));
    keep.value = '20'; keep.dispatchEvent(new state.window.Event('blur')); await delay(5);
    assert.equal(p.data.settings.historyCleanupDays, 7); assert.equal(p.data.settings.historyCleanupKeep, 20);
    toggle.checked = false; toggle.dispatchEvent(new state.window.Event('change')); await delay(5);
    assert.equal(p.data.historyCleanup, undefined);
  } finally { await state.close(); }
});

test('automatic history cleanup waits for opt-in, due time, idle sync and the bound repository', async () => {
  const state = await fixture();
  try {
    const p = state.plugin, settings = p.data.settings, calls = [], records = [];
    settings.repository = 'test/notes'; settings.branch = 'main';
    p.engine.nativeHistory = {};
    p.engine.head = async () => 'same-head';
    p.engine.previewHistoryRetention = async keep => { calls.push(keep); return { count: keep, depth: keep, hasOlder: true }; };
    p.engine.cleanLocalHistory = async (keep, head, count, active) => {
      assert.equal(active(), true); assert.deepEqual([keep, head, count], [100, 'same-head', 100]); return count;
    };
    p.saveRecord = async record => records.push(record); p.persist = async () => {};
    await p.runHistoryCleanup(); assert.equal(calls.length, 0);
    const schedule = { binding: p.historyCleanupBinding(), last: Date.now() };
    p.data.historyCleanup = schedule;
    await p.runHistoryCleanup(); assert.equal(calls.length, 0);
    schedule.last -= 30 * 86400000;
    settings.branch = 'other'; await p.runHistoryCleanup(); settings.branch = 'main';
    p.engine.running = true; await p.runHistoryCleanup(); p.engine.running = false;
    assert.equal(calls.length, 0);
    await p.runHistoryCleanup(); await p.runHistoryCleanup();
    assert.deepEqual(calls, [100]); assert.equal(records[0].result, 'success');
    schedule.last -= 31 * 86400000;
    p.engine.cleanLocalHistory = async (_keep, _head, _count, active) => {
      p.data.historyCleanup = undefined;
      assert.equal(active(), false);
      throw Error('自动清理已取消');
    };
    await p.runHistoryCleanup();
    assert.equal(records.length, 1);
    assert.equal(p.cleanupRetryAt, 0);
    p.data.historyCleanup = schedule;
    p.engine.cleanLocalHistory = async () => { throw Error('offline'); };
    const previous = schedule.last;
    await p.runHistoryCleanup(); await p.runHistoryCleanup();
    assert.deepEqual(calls, [100, 100, 100]); assert.equal(schedule.last, previous); assert.equal(records[1].result, 'failure');
  } finally { await state.close(); }
});

test('automatic history cleanup defers when transfers pause during the final checks', async () => {
  const state = await fixture();
  try {
    const p = state.plugin;
    p.data.settings.repository = 'test/notes';
    p.engine.nativeHistory = {};
    p.engine.head = async () => 'same-head';
    p.engine.previewHistoryRetention = async () => ({ count: 100, depth: 100, hasOlder: true });
    const schedule = { binding: p.historyCleanupBinding(), last: Date.now() - 31 * 86400000 };
    const previous = schedule.last;
    p.data.historyCleanup = schedule;
    const records = [];
    let writes = 0;
    p.saveRecord = async record => records.push(record);
    p.persist = async () => {};
    p.engine.cleanLocalHistory = async (keep, _head, _count, active) => {
      p.engine.transfers.pause();
      if (!active()) throw Error('自动清理已取消');
      writes++;
      return keep;
    };
    await p.runHistoryCleanup();
    assert.equal(writes, 0);
    assert.equal(schedule.last, previous);
    assert.equal(records.length, 0);
    assert.equal(p.cleanupRetryAt, 0);
    p.engine.transfers.resume();
    p.engine.cleanLocalHistory = async keep => { writes++; return keep; };
    await p.runHistoryCleanup();
    assert.equal(writes, 1);
    assert.equal(records[0].result, 'success');
  } finally { await state.close(); }
});

test('repository storage warning starts at five GiB and honors the saved dismissal', async () => {
  const state = await fixture();
  try {
    const p = state.plugin, limit = 5 * 1024 ** 3;
    let bytes = limit - 1, checks = 0;
    p.gitStorageBytes = async () => { checks++; return bytes; };
    await p.checkGitSize(); assert.equal(state.modals.length, 0);
    bytes = limit;
    await p.checkGitSize(); assert.equal(state.modals.length, 1);
    assert.match(state.modals[0].contentEl.textContent, /5\.00 GiB/);
    const toggle = state.modals[0].contentEl.querySelector('input[type=checkbox]');
    toggle.checked = true; toggle.dispatchEvent(new state.window.Event('change'));
    let saved = 0;
    p.persist = async () => { saved++; };
    state.modals[0].close();
    await delay(0);
    assert.equal(saved, 1); assert.equal(p.data.dismissGitSizeWarning, true);
    await p.checkGitSize(); assert.equal(checks, 2);
    p.data.dismissGitSizeWarning = false;
    await p.checkGitSize();
    state.modals.at(-1).close(); assert.equal(saved, 1);
    await p.checkGitSize();
    const last = state.modals.at(-1), retryToggle = last.contentEl.querySelector('input[type=checkbox]');
    retryToggle.checked = true; retryToggle.dispatchEvent(new state.window.Event('change'));
    p.persist = async () => { throw new Error('write failed'); };
    last.close(); await delay(0);
    assert.equal(p.data.dismissGitSizeWarning, false);
    assert.match(state.notices.at(-1), /提醒设置保存失败.*write failed/);
  } finally { await state.close(); }
});

test('a storage warning discards the old size if the repository changes', async () => {
  const state = await fixture();
  try {
    const p = state.plugin;
    let reads = 0;
    p.gitStorageBytes = async () => ++reads === 1 ? 5 * 1024 ** 3 : 512;
    await p.checkGitSize();
    p.data.settings.repository = 'other/notes';
    state.modals.at(-1).contentEl.querySelector('[aria-label="仓库空间"]').click();
    await delay(5);
    assert.equal(reads, 2);
    assert.match(state.modals.at(-1).contentEl.textContent, /512 B/);
  } finally { await state.close(); }
});

test('startup sync waits 30 seconds and respects disabling before the timer fires', async () => {
  const state = await fixture();
  const original = state.window.setTimeout;
  try {
    let callback; let delayMs; let syncs = 0;
    state.window.setTimeout = (fn, ms) => { callback = fn; delayMs = ms; return 123; };
    state.plugin.cloud = {};
    state.plugin.data.settings.syncOnOpen = true;
    state.plugin.synchronize = async () => { syncs++; };
    state.events.get('layout-ready')();
    assert.equal(delayMs, 30000);
    state.plugin.data.settings.syncOnOpen = false; callback();
    assert.equal(syncs, 0);
    state.plugin.data.settings.syncOnOpen = true;
    state.plugin.data.settings.startupDelaySeconds = 0;
    state.events.get('layout-ready')(); assert.equal(delayMs, 0); callback();
    assert.equal(syncs, 1);
  } finally { state.window.setTimeout = original; await state.close(); }
});

test('startup sync defers while paused or busy and only runs once when idle', async () => {
  const state = await fixture();
  const original = state.window.setTimeout;
  try {
    let next, calls = 0;
    const { plugin } = state;
    state.window.setTimeout = fn => { next = fn; return 123; };
    plugin.cloud = {};
    plugin.data.settings.syncOnOpen = true;
    plugin.synchronize = async () => { calls++; };
    const runTimer = () => { const callback = next; next = undefined; callback(); };
    state.events.get('layout-ready')();
    plugin.engine.transfers.paused = true;
    runTimer();
    assert.equal(calls, 0);
    plugin.engine.transfers.paused = false;
    plugin.engine.running = true;
    runTimer();
    assert.equal(calls, 0);
    plugin.engine.running = false;
    runTimer();
    assert.equal(calls, 1);
    assert.equal(next, undefined);

    state.events.get('layout-ready')();
    plugin.engine.transfers.paused = true;
    runTimer();
    plugin.engine.transfers.paused = false;
    plugin.lastAutoCheck = Date.now();
    runTimer();
    assert.equal(calls, 1);
    assert.equal(next, undefined);
  } finally { state.window.setTimeout = original; await state.close(); }
});

test('sync read rate applies from preflight through completion and accepts zero', async () => {
  const state = await fixture();
  try {
    const readRate = state.realEngine.storage.readRateMiB;
    await state.plugin.openSettings('自动同步');
    const input = state.settingsRoot.querySelector('[aria-label="同步读取限速（MiB/s）"]');
    const concurrency = state.settingsRoot.querySelector('[aria-label="同时传输的文件数"]');
    assert.equal(concurrency.value, '3');
    concurrency.value = '2'; concurrency.dispatchEvent(new state.window.Event('change')); await delay(5);
    assert.equal(state.plugin.data.settings.transferConcurrency, 2);
    assert.equal(input.value, '16');
    assert.equal(readRate(), 0);
    let writes = 0;
    const persist = state.plugin.persist.bind(state.plugin);
    state.plugin.persist = async () => { writes++; await persist(); };
    for (const draft of ['2', '25', '256']) {
      input.value = draft; input.dispatchEvent(new state.window.Event('input'));
    }
    assert.equal(writes, 0);
    for (const [value, expected] of [['256', 256], ['257', 256], ['0', 0], ['1', 1]]) {
      input.value = value;
      input.dispatchEvent(new state.window.Event('input'));
      input.dispatchEvent(new state.window.KeyboardEvent('keydown', { key: 'Enter' }));
      input.dispatchEvent(new state.window.Event('blur'));
      await delay(5);
      assert.equal(state.plugin.data.settings.syncReadMiBPerSecond, expected);
      assert.equal(input.value, String(expected));
    }
    assert.equal(writes, 3);
    const startup = state.settingsRoot.querySelector('[aria-label="启动后延迟（秒）"]');
    startup.value = '86400'; startup.dispatchEvent(new state.window.Event('blur'));
    await delay(5);
    assert.equal(state.plugin.data.settings.startupDelaySeconds, 86400);
    startup.value = ''; startup.dispatchEvent(new state.window.Event('blur'));
    assert.equal(startup.value, '86400');
    state.plugin.persist = async () => { throw new Error('write failed'); };
    startup.value = '0'; startup.dispatchEvent(new state.window.Event('blur'));
    await delay(0);
    assert.equal(startup.value, '86400');
    assert.equal(state.plugin.data.settings.startupDelaySeconds, 86400);
    assert.match(state.notices.at(-1), /write failed/);
    state.plugin.persist = persist;
    const observed = [];
    state.plugin.verifySyncDestination = async () => { observed.push(readRate()); return true; };
    state.plugin.engine.needsSync = async () => { observed.push(readRate()); return false; };
    await state.plugin.synchronize(false);
    assert.deepEqual(observed, [1, 1]);
    assert.equal(readRate(), 0);
  } finally { await state.close(); }
});

test('advanced retry interval is bounded and preserved', async () => {
  const state = await fixture();
  try {
    await state.plugin.openSettings('自动同步');
    const input = state.settingsRoot.querySelector('[aria-label="失败后重试间隔（分钟）"]');
    assert.equal(input.value, '3');
    input.value = '5'; input.dispatchEvent(new state.window.Event('blur')); await delay(10);
    assert.equal(state.plugin.retryDelayMinutes, 5);
    input.value = '0'; input.dispatchEvent(new state.window.Event('blur')); await delay(10);
    assert.equal(state.plugin.retryDelayMinutes, 5);
  } finally { await state.close(); }
});

test('storage rules enable presets, edit a rule and preserve invalid drafts', async () => {
  const state = await fixture();
  try {
    await state.plugin.openSettings('文件与附件');
    assert.equal(state.settingsRoot.querySelector('[aria-label="启用规则"]'), null);
    assert.match(state.settingsRoot.textContent, /空文件夹不会同步/);
    assert.match(state.settingsRoot.textContent, /Git · ≤ 50 MiB/);
    assert.match(state.settingsRoot.textContent, /网盘 · ≤ 200 MiB/);
    assert.match(state.settingsRoot.textContent, /忽略 · > 200 MiB/);
    assert.equal(state.plugin.data.settings.storageRules.length, 7);
    [...state.settingsRoot.querySelectorAll('button')].find(button => button.getAttribute('aria-label') === '编辑规则').click(); await delay(10);
    const modal = state.modals.at(-1); const inputs = [null, modal.contentEl.querySelector('[aria-label="匹配规则"]')];
    assert.equal(modal.contentEl.querySelectorAll('.setting-item').length, 4);
    inputs[1].value = '['; inputs[1].dispatchEvent(new state.window.Event('input'));
    [...modal.contentEl.querySelectorAll('button')].find(button => button.getAttribute('aria-label') === '保存规则').click(); await delay(10);
    assert.match(modal.contentEl.textContent, /Glob 语法有误/); assert.equal(inputs[1].value, '[');
    inputs[1].value = '**/*.mp4'; inputs[1].dispatchEvent(new state.window.Event('input'));
    [...modal.contentEl.querySelectorAll('button')].find(button => button.getAttribute('aria-label') === '保存规则').click(); await delay(20);
    state.modals.at(-1).contentEl.querySelector('[aria-label="仓库共享"]').click(); await delay(30);
    assert.equal(state.plugin.data.settings.storageRules[0].pattern, '**/*.mp4');
    const ruleIds = state.plugin.data.settings.storageRules.map(rule => rule.id);
    const rules = state.settingsRoot.querySelector('.eg-routing');
    assert.equal(rules.querySelector('[aria-label="上移规则"]').disabled, true);
    rules.querySelector('[aria-label="下移规则"]').click();
    await delay(20);
    state.modals.at(-1).contentEl.querySelector('[aria-label="仓库共享"]').click(); await delay(30);
    assert.deepEqual([...state.plugin.data.settings.storageRules.slice(0, 2)].map(rule => rule.id), [ruleIds[1], ruleIds[0]]);
  } finally { await state.close(); }
});

test('rule controls wait for a pending save before accepting another change', async () => {
  const state = await fixture();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  try {
    const persist = state.plugin.persist.bind(state.plugin);
    state.plugin.persist = async () => { await gate; await persist(); };
    await state.plugin.openSettings('文件与附件');
    const toggles = () => [...state.settingsRoot.querySelectorAll('.eg-routing .eg-rule-list > .setting-item input[type=checkbox]')].slice(-2);
    const [first, second] = toggles();
    first.click();
    assert.equal(second.disabled, true);
    second.click();
    assert.equal(second.checked, true);
    release();
    await delay(30);
    assert.deepEqual(toggles().map(toggle => [toggle.checked, toggle.disabled]), [[false, false], [true, false]]);
    toggles()[1].click();
    await delay(30);
    assert.deepEqual(Array.from(state.plugin.data.settings.storageRules.slice(-2), rule => rule.enabled), [false, false]);
  } finally { release(); await state.close(); }
});

test('saving a rule preserves expanded help, transfer controls and keyboard focus', async () => {
  const state = await fixture();
  try {
    await state.plugin.openSettings('文件与附件');
    const root = state.settingsRoot.querySelector('.eg-routing');
    const transfer = root.querySelector('.eg-transfer-settings');
    const help = root.querySelector('.eg-rule-help');
    transfer.open = help.open = true;
    const lastToggle = () => [...root.querySelectorAll('.setting-item input[type=checkbox]')].at(-1);
    const toggle = lastToggle();
    toggle.focus();
    toggle.click();
    await delay(30);
    assert.equal(lastToggle().checked, false);
    assert.equal(root.querySelector('.eg-transfer-settings') === transfer, true);
    assert.equal(root.querySelector('.eg-rule-help') === help, true);
    assert.equal(transfer.open && help.open, true);
    assert.equal(root.ownerDocument.activeElement === lastToggle(), true);
    const lastRule = lastToggle().closest('[data-eg-rule-id]').dataset.egRuleId;
    const moveUp = lastToggle().closest('[data-eg-rule-id]').querySelector('[aria-label="上移规则"]');
    moveUp.focus();
    moveUp.click();
    await delay(30);
    assert.equal(state.plugin.data.settings.storageRules.at(-2).id, lastRule);
    assert.equal(root.ownerDocument.activeElement.closest('[data-eg-rule-id]')?.dataset.egRuleId, lastRule);
    assert.equal(root.ownerDocument.activeElement.getAttribute('aria-label'), '上移规则');
  } finally { await state.close(); }
});

test('routing rule changes pass the selected ignore scope and closing the prompt preserves the rule', async () => {
  const state = await fixture();
  try {
    const settings = state.plugin.data.settings;
    const applied = [];
    state.plugin.engine.refreshRoutingIgnores = async () => {
      applied.push(settings.routingIgnoreScope);
      if (settings.routingIgnoreScope === 'local') return { overrideExample: '附件/big file.pdf' };
    };
    await state.plugin.openSettings('文件与附件');
    const edit = async max => {
      const row = [...state.settingsRoot.querySelectorAll('.eg-routing .setting-item')]
        .find(element => element.querySelector('.setting-item-name')?.textContent === '笔记、代码和图片');
      row.querySelector('[aria-label="编辑规则"]').click();
      const editor = state.modals.at(-1);
      const input = editor.contentEl.querySelector('[aria-label="大小条件"]');
      input.value = `(,${max}]`;
      input.dispatchEvent(new state.window.Event('input'));
      editor.contentEl.querySelector('[aria-label="保存规则"]').click();
      return state.modals.at(-1);
    };
    const cancelled = await edit(49);
    assert.match(cancelled.contentEl.textContent, /其他位置已有的规则仍会生效/);
    cancelled.close();
    await delay(10);
    assert.deepEqual(applied, []);
    assert.equal(settings.storageRules.find(rule => rule.id === 'text').sizeCondition, '(,50]');
    state.modals.at(-2).close();
    const preparing = await edit(49);
    state.plugin.currentSync = Promise.resolve();
    preparing.contentEl.querySelector('[aria-label="仅本机"]').click();
    await delay(25);
    state.plugin.currentSync = undefined;
    assert.deepEqual(applied, []);
    assert.equal(settings.storageRules.find(rule => rule.id === 'text').sizeCondition, '(,50]');
    state.modals.at(-2).close();
    for (const [index, [label, scope]] of [
      ['仓库共享', 'shared'], ['仅本机', 'local'], ['两处都写', 'both'], ['仅保存传输规则', 'none'],
    ].entries()) {
      const max = 49 - index;
      const prompt = await edit(max);
      prompt.contentEl.querySelector(`[aria-label="${label}"]`).click();
      await delay(25);
      assert.equal(settings.storageRules.find(rule => rule.id === 'text').sizeCondition, `(,${max}]`);
      assert.equal(applied.at(-1), scope);
      if (scope === 'local') assert.ok(state.notices.includes('共享 .gitignore 优先，请检查该文件的规则：附件/big file.pdf'));
    }
    assert.deepEqual(applied, ['shared', 'local', 'both', 'none']);
  } finally { await state.close(); }
});

test('English rule editor translates preset labels and destinations without rewriting user names', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.storageRules.push({ id: 'custom-rule', name: '图片', pattern: '', channel: 'ignore', enabled: true });
    await state.plugin.openSettings('文件与附件');
    state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(30);
    assert.match(state.settingsRoot.textContent, /Empty folders are not synced/);
    const rows = [...state.settingsRoot.querySelectorAll('.eg-routing .setting-item-name')].map(item => item.textContent);
    assert.ok(rows.includes('Obsidian (excluding this plugin)'));
    assert.ok(rows.includes('图片'));
    state.settingsRoot.querySelectorAll('[aria-label="Edit rule"]')[1].click(); await delay(10);
    const modal = state.modals.at(-1);
    assert.equal(modal.contentEl.querySelector('input').value, 'Obsidian (excluding this plugin)');
    const dropdown = modal.contentEl.querySelector('select');
    assert.equal(dropdown.querySelector('option[value="cloud"]').textContent, 'Cloud drive');
    assert.equal(dropdown.querySelector('option[value="ignore"]').textContent, 'Ignore');
    modal.contentEl.querySelector('[aria-label="Save rule"]').click(); await delay(20);
    assert.equal(state.plugin.data.settings.storageRules[1].name, 'Obsidian（除去本插件）');
    assert.equal(state.plugin.data.settings.storageRules.at(-1).name, '图片');
    state.plugin.engine.refreshRoutingIgnores = async () => ({ overrideExample: '附件/big file.pdf' });
    const gitRow = [...state.settingsRoot.querySelectorAll('.eg-routing .setting-item')]
      .find(row => row.querySelector('.setting-item-name')?.textContent === 'Notes, code, and images');
    gitRow.querySelector('[aria-label="Edit rule"]').click();
    const gitEditor = state.modals.at(-1);
    const limit = gitEditor.contentEl.querySelector('[aria-label="Size condition"]');
    limit.value = '(,49]';
    limit.dispatchEvent(new state.window.Event('input'));
    gitEditor.contentEl.querySelector('[aria-label="Save rule"]').click();
    const scope = state.modals.at(-1);
    assert.match(scope.contentEl.textContent, /Existing rules elsewhere still apply/);
    scope.contentEl.querySelector('[aria-label="This device only"]').click();
    await delay(20);
    assert.ok(state.notices.includes('Shared .gitignore rules take precedence. Check the rules that apply to 附件/big file.pdf.'));
    state.plugin.engine.routingPreview = async () => [
      { path: 'custom.png', size: 1, channel: 'ignore', rule: '图片', ruleId: 'custom-rule', tracked: false },
      { path: 'large.zip', size: 1, channel: 'cloud', rule: '大文件', ruleId: 'large', tracked: false },
    ];
    state.settingsRoot.querySelector('[aria-label="Preview rules"]').click(); await delay(20);
    const preview = state.modals.at(-1).contentEl.textContent;
    assert.match(preview, /custom\.png · Ignore · 图片/);
    assert.match(preview, /large\.zip · Cloud drive · Large files/);
  } finally { await state.close(); }
});

test('closing the rule preview cancels its file scan and ignores late results', async () => {
  const state = await fixture();
  try {
    let signal, finish;
    state.plugin.engine.routingPreview = options => {
      signal = options.signal;
      return new Promise(resolve => { finish = resolve; });
    };
    await state.plugin.openSettings('文件与附件');
    state.settingsRoot.querySelector('[aria-label="预览规则"]').click();
    const modal = state.modals.at(-1);
    modal.close();
    assert.equal(signal.aborted, true);
    finish([{ path: 'late.md', channel: 'git', rule: '笔记' }]);
    await delay(10);
    assert.doesNotMatch(modal.contentEl.textContent, /late\.md/);
  } finally { await state.close(); }
});

test('changing a fragment limit to 100 requires confirmation', async () => {
  const state = await fixture();
  try {
    await state.plugin.openSettings('文件与附件');
    const input = state.settingsRoot.querySelector('[aria-label="网盘分片大小（MiB）"]');
    input.value = '100';
    input.dispatchEvent(new state.window.Event('input'));
    assert.equal(state.plugin.data.settings.storageChunkMB, 50);
    input.closest('.setting-item').querySelector('[aria-label="应用分片大小"]').click();
    const confirmation = state.modals.at(-1);
    assert.match(confirmation.contentEl.textContent, /按原清单还原/);
    assert.equal(state.plugin.data.settings.storageChunkMB, 50);
    confirmation.contentEl.querySelector('[aria-label="确定"]').click();
    await delay(20);
    assert.equal(state.plugin.data.settings.storageChunkMB, 100);
  } finally { await state.close(); }
});

test('upload modal displays real statuses and official Quark login is completed explicitly', async () => {
  const state = await fixture();
  try {
    state.plugin.engine.transfers = { list: async () => [{ id: '1', path: 'image.png', connection: 'GitHub / example/notes', size: 1024,
      status: '失败', startedAt: 1, error: 'token=secret' }] };
    await state.plugin.openTransfers();
    assert.equal(state.view.tab, '传输');
    state.view.contentEl.querySelector('[data-eg-group="transfer/finished/lfs"]').open = true;
    await delay(10);
    assert.match(state.view.contentEl.textContent, /image.png/);
    state.view.contentEl.querySelector('[data-eg-group="transfer/info/1"]').open = true;
    await delay(10);
    assert.doesNotMatch(state.view.contentEl.textContent, /secret/);
    await state.plugin.openSettings('网盘连接');
    state.plugin.quark.beginLogin = async () => ({ url: 'https://pan.quark.cn/auth', pageCode: 'p', clientDeviceId: 'd', deviceId: 'd' });
    [...state.settingsRoot.querySelectorAll('button')].find(button => button.getAttribute('aria-label') === '连接夸克').click(); await delay(30);
    assert.equal(state.plugin.data.quark.login.pageCode, 'p');
    assert.ok([...state.settingsRoot.querySelectorAll('button')].some(button => button.getAttribute('aria-label') === '完成授权'));
    assert.equal(state.plugin.quarkAuth, null);
  } finally { await state.close(); }
});

test('damaged cloud ownership records keep native settings accessible and pause synchronization', async () => {
  const state = await fixture();
  try {
    state.plugin.engine.storage.json = async () => { throw new Error('corrupt'); };
    await state.plugin.setupCloud();
    assert.match(state.plugin.engine.cloudOwnershipError, /归属记录读取失败/);
    await state.plugin.openSettings('网盘连接');
    assert.match(state.settingsRoot.textContent, /归属记录读取失败/);
    assert.ok([...state.settingsRoot.querySelectorAll('button')].some(button => button.getAttribute('aria-label') === '重试读取'));
  } finally { await state.close(); }
});

test('cloud ownership recovered from a directory remains protected after switching providers', async () => {
  const state = await fixture();
  try {
    const connection = state.plugin.data.quark;
    connection.folder = { fid: 'folder', name: 'notes' };
    connection.accountId = 'user';
    state.secrets.set(connection.secret, JSON.stringify({ accessToken: 'token', refreshToken: 'refresh', userId: 'user', deviceId: 'device' }));
    let owned = [];
    state.plugin.engine.storage.json = async path => path === '.easy-github/cloud-owned.json' ? owned :
      { base: { 'movie.mp4': 'hash' }, conflicts: [] };
    state.plugin.engine.storage.atomicJson = async (path, value) => { if (path === '.easy-github/cloud-owned.json') owned = [...value]; };
    await state.plugin.setupCloud();
    assert.equal(state.plugin.engine.cloudOwned.has('movie.mp4'), true);
    state.plugin.data.settings.storageRules = [{ id: 'notes', name: 'Notes', pattern: '**/*.md', channel: 'git', enabled: true }];
    assert.equal(state.plugin.cloud.skipLocalBySize('movie.mp4', 1), true);
    assert.equal(state.plugin.cloud.skipLocalBySize('note.md', 1), false);
    state.plugin.data.settings.storageRules = [];
    assert.equal(state.plugin.cloud.skipLocalBySize('movie.mp4', 1), false);
    state.plugin.data.cloudProvider = 'onedrive';
    await state.plugin.setupCloud();
    assert.equal(state.plugin.engine.cloudOwned.has('movie.mp4'), true);
  } finally { await state.close(); }
});

test('cloud connection errors and switching instructions follow the language selected on the settings home', async () => {
  const state = await fixture();
  try {
    const plugin = state.plugin;
    state.secrets.set(plugin.data.quark.secret, JSON.stringify({ accessToken: 'token', refreshToken: 'refresh', userId: 'user', deviceId: 'device' }));
    plugin.engine.storage.json = async () => ({ invalid: true });
    await plugin.setupCloud();
    await plugin.openSettings();
    state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(30);
    await visitSettingsSection(state, '网盘连接');
    assert.match(state.settingsRoot.querySelector('.eg-error').textContent, /Restore the cloud file ownership record before syncing\. Invalid cloud file ownership record\./);
    const selector = state.settingsRoot.querySelector('[data-eg-cloud-provider]');
    assert.equal(selector.querySelector('option[value="quark"]').textContent, 'Quark Drive');
    selector.value = 'dropbox'; selector.dispatchEvent(new state.window.Event('change')); await delay(0);
    assert.equal(selector.value, 'quark');
    assert.equal(state.notices.at(-1), 'Disconnect the current cloud drive before connecting another one.');
    state.settingsRoot.querySelector('.eg-settings-back').click(); await delay(0);
    state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(30);
    await visitSettingsSection(state, '网盘连接');
    assert.match(state.settingsRoot.querySelector('.eg-error').textContent, /归属记录读取失败.*归属记录格式有误/);
    assert.equal(state.settingsRoot.querySelector('[data-eg-cloud-provider] option[value="quark"]').textContent, '夸克网盘');
  } finally { await state.close(); }
});

test('switching cloud providers while an older connection is loading leaves the new connection usable', async () => {
  const state = await fixture();
  try {
    const plugin = state.plugin, connection = plugin.data.quark;
    connection.folder = { fid: 'folder', name: 'notes' }; connection.accountId = 'user';
    state.secrets.set(connection.secret, JSON.stringify({ accessToken: 'token', refreshToken: 'refresh', userId: 'user', deviceId: 'device' }));
    let entered, release;
    const pending = new Promise(resolve => { entered = resolve; });
    plugin.engine.storage.json = async path => {
      if (path === '.easy-github/cloud-owned.json') return [];
      entered(); await new Promise(resolve => { release = resolve; });
      return { base: {}, conflicts: [] };
    };
    const first = plugin.setupCloud(); await pending;
    plugin.data.cloudProvider = 'dropbox';
    const next = plugin.setupCloud();
    await delay(0); release(); await Promise.all([first, next]);
    assert.equal(plugin.cloud, undefined);
    assert.equal(plugin.cloudIdentity, undefined);
    assert.equal(plugin.engine.cloudEnabled, false);
    assert.equal(plugin.engine.cloudOwnershipError, '');
  } finally { await state.close(); }
});

test('failed ownership recovery blocks cloud and Git synchronization', async () => {
  const state = await fixture();
  try {
    const connection = state.plugin.data.quark;
    connection.folder = { fid: 'folder', name: 'notes' }; connection.accountId = 'user';
    state.secrets.set(connection.secret, JSON.stringify({ accessToken: 'token', refreshToken: 'refresh', userId: 'user', deviceId: 'device' }));
    state.plugin.engine.storage.json = async path => path === '.easy-github/cloud-owned.json' ? [] : { base: { 'movie.mp4': 'hash' }, conflicts: [] };
    state.plugin.engine.storage.atomicJson = async () => { throw new Error('disk full'); };
    await state.plugin.setupCloud();
    assert.equal(state.plugin.cloud, undefined);
    assert.equal(state.plugin.engine.cloudEnabled, false);
    assert.match(state.plugin.engine.cloudOwnershipError, /归属记录保存失败.*disk full/);
  } finally { await state.close(); }
});

test('a different Quark account reports the folder mismatch without describing it as disk corruption', async () => {
  const state = await fixture();
  try {
    const plugin = state.plugin, connection = plugin.data.quark;
    connection.folder = { fid: 'folder', name: 'notes' }; connection.accountId = 'original';
    state.secrets.set(connection.secret, JSON.stringify({ accessToken: 'token', refreshToken: 'refresh', userId: 'different', deviceId: 'device' }));
    plugin.engine.storage.json = async () => [];
    await plugin.setupCloud();
    assert.equal(plugin.engine.cloudEnabled, false);
    assert.equal(plugin.engine.cloudOwnershipError, '授权账号与同步目录所属账号不一致');
  } finally { await state.close(); }
});


test('connection groups and file groups preserve their collapse state across refreshes', async () => {
  const state = await fixture();
  try {
    await requestLocalChanges(state);
    await state.plugin.openSettings();
    const root = state.settingsRoot;
    for (const section of ['连接与仓库', '网盘连接', '文件与附件', '自动同步']) await visitSettingsSection(state, section);
    const connection = root.querySelector('[data-eg-settings-section="连接与仓库"]');
    const cloud = root.querySelector('[data-eg-settings-section="网盘连接"]');
    assert.equal(connection.querySelector('summary').textContent, 'Git 连接');
    assert.deepEqual([...connection.querySelectorAll('[data-eg-group^="connection/"] > summary')].map(item => item.textContent), ['Git', 'Git LFS', '提交身份']);
    assert.equal(connection.querySelectorAll('.eg-connection-cards > .eg-settings-card').length, 3);
    assert.match(cloud.textContent, /超过 50 MiB/);
    assert.doesNotMatch(cloud.textContent, /超过 100 MiB/);
    assert.match(root.querySelector('.eg-routing').textContent, /超过 100 MiB/);
    const settings = state.plugin.data.settings;
    for (const [quark, general, effective] of [[30, 50, 30], [40, 30, 30]]) {
      settings.quarkChunkThresholdMB = quark;
      settings.storageChunkMB = general;
      assert.equal(state.plugin.quarkChunkSettings().threshold, effective * 1048576);
      assert.equal(state.plugin.quarkChunkSettings().partSize, effective * 1048576);
    }
    assert.ok(cloud.querySelector('[aria-label="连接夸克"]'));
    assert.equal(cloud.querySelector('[aria-label="OneDrive Client ID"]'), null);
    connection.querySelector('[data-eg-group="connection/git"]').open = false;
    cloud.querySelector('[data-eg-group="connection/cloud"]').open = true;
    root.querySelector('[data-eg-settings-section="自动同步"]').open = false;
    await state.settingsTab.render();
    await visitSettingsSection(state, '连接与仓库');
    assert.equal(root.querySelector('[data-eg-group="connection/git"]').open, false);
    await visitSettingsSection(state, '网盘连接');
    assert.equal(root.querySelector('[data-eg-group="connection/cloud"]').open, true);

    await state.plugin.openSettings('自动同步');
    assert.equal(root.querySelector('[data-eg-settings-section="自动同步"]').open, true);
    const group = state.view.contentEl.querySelector('[data-eg-group="changes/修改"]');
    group.open = false;
    await state.view.render();
    assert.equal(state.view.contentEl.querySelector('[data-eg-group="changes/修改"]').open, false);
  } finally { await state.close(); }
});

test('live diagnostic records redact credentials before display and export', async () => {
  const state = await fixture();
  try {
    const p = state.plugin;
    p.activeRecordId = 'active'; p.engine.running = true; p.engine.phase = 'push';
    p.engine.status = 'provider returned private-test-value';
    p.credentials = () => ['private-test-value'];
    p.records.previewRecords = async () => [{ id: 'active', result: 'running', message: 'started' }];
    const [row] = await p.visibleRecords();
    assert.equal(row.phase, 'push');
    assert.equal(row.message, 'provider returned [已隐藏凭据]');
  } finally { await state.close(); }
});

test('copied diagnostics redact before JSON escaping and remain parseable', async () => {
  const state = await fixture();
  try {
    const credential = 'test"credential';
    state.plugin.credentials = () => [credential];
    state.plugin.records.previewRecords = async () => [{ id: 'record', phase: 'idle', result: 'success', operation: credential, message: 'Bearer example', startedAt: 12 }];
    let raw;
    let denied = true;
    Object.defineProperty(state.window.navigator, 'clipboard', { configurable: true, value: {
      async writeText(text) {
        if (denied) throw new Error('clipboard denied');
        raw = text;
      },
    } });
    await state.plugin.openSettings('日志');
    const copy = state.settingsRoot.querySelector('[aria-label="复制诊断信息"]');
    copy.click();
    await delay(0);
    assert.match(state.notices.at(-1), /clipboard denied/);
    assert.equal(copy.disabled, false);
    denied = false;
    copy.click();
    await delay(0);
    const [record] = JSON.parse(raw);
    assert.equal(record.operation, '[已隐藏凭据]');
    assert.equal(record.message, '[已隐藏授权]');
    assert.equal(record.startedAt, 12);
  } finally { await state.close(); }
});

test('failed log refresh keeps visible records and allows a successful retry', async () => {
  const state = await fixture();
  try {
    const record = { id: 'one', startedAt: 1, result: 'success', phase: 'idle', message: 'first result' };
    state.plugin.records.previewRecords = async () => [record];
    await state.plugin.openSettings('日志');
    const root = state.settingsRoot;
    const row = root.querySelector('details[data-eg-record]');
    const copy = root.querySelector('[data-eg-copy-log]');
    assert.ok(copy);
    row.open = true;
    state.plugin.records.previewRecords = async () => { throw new Error('read unavailable'); };
    await state.settingsTab.renderSettingsLog(root, true);
    assert.equal(root.querySelector('details[open]'), row);
    assert.equal(root.querySelector('[data-eg-copy-log]'), copy);
    assert.match(root.querySelector('.eg-error').textContent, /read unavailable/);
    const refresh = root.querySelector('[aria-label="刷新"]');
    assert.equal(refresh.disabled, false);
    state.plugin.records.previewRecords = async () => [{ ...record, message: 'updated result' }];
    refresh.focus();
    refresh.click();
    await delay(0);
    assert.ok(root.querySelector('[aria-label="刷新"]') === refresh);
    assert.ok(state.window.document.activeElement === refresh);
    assert.equal(root.querySelector('.eg-error'), null);
    assert.match(root.querySelector('details[open]').textContent, /updated result/);
    assert.equal(root.querySelectorAll('[data-eg-copy-log]').length, 1);
    assert.notEqual(root.querySelector('[data-eg-copy-log]'), copy);
  } finally { await state.close(); }
});

test('a late log refresh preserves the newer result and expanded row', async () => {
  const state = await fixture();
  try {
    const initial = { id: 'one', startedAt: 1, result: 'success', phase: 'idle', message: 'initial' };
    state.plugin.records.previewRecords = async () => [initial];
    await state.plugin.openSettings('日志');
    const root = state.settingsRoot;
    root.querySelector('details[data-eg-record]').open = true;
    let finish;
    state.plugin.records.previewRecords = () => new Promise(resolve => { finish = resolve; });
    const slow = state.settingsTab.renderSettingsLog(root, true);
    state.plugin.records.previewRecords = async () => [{ ...initial, message: 'newest response' }];
    await state.settingsTab.renderSettingsLog(root, true);
    finish([{ ...initial, message: 'obsolete response' }]);
    await slow;
    assert.match(root.querySelector('details[open]').textContent, /newest response/);
    assert.doesNotMatch(root.textContent, /obsolete response/);
    assert.equal(root.querySelectorAll('details[data-eg-record]').length, 1);
  } finally { await state.close(); }
});

test('settings logs load on demand, order newest first and mount details only for open rows', async () => {
  const state = await fixture();
  try {
    let reads = 0;
    state.plugin.records.previewRecords = async () => { reads++; return [
      { id: 'one', startedAt: 1, result: 'success', phase: 'idle', message: 'saved' },
      { id: 'two', destinationId: state.plugin.syncDestinationId(), startedAt: 90000, finishedAt: 91400, result: 'failure', phase: 'push', message: 'offline' },
      { id: 'old-failure', startedAt: 2, result: 'failure', phase: 'idle', message: 'busy' },
    ]; };
    await state.plugin.openSettings();
    await state.settingsTab.render();
    await state.view.render();
    assert.equal(reads, 0);
    await visitSettingsSection(state, '日志');
    assert.equal(reads, 1);
    const log = state.settingsRoot.querySelector('.eg-settings-log');
    const rows = [...log.querySelectorAll('details')];
    assert.equal(rows.length, 3);
    assert.doesNotMatch(rows[1].querySelector('summary').textContent, /完成/);
    assert.ok(rows.every(row => !row.open && row.children.length === 1));
    assert.match(rows[0].querySelector('summary').textContent, / · 失败 · 上传版本/);
    assert.ok(rows[0].querySelector('summary strong'));
    assert.equal(log.querySelectorAll('.clickable-icon svg').length, 2);
    assert.doesNotMatch(log.textContent, /offline|saved/);
    rows[0].open = true; rows[0].dispatchEvent(new state.window.Event('toggle'));
    assert.match(rows[0].textContent, /offline/);
    assert.match(rows[0].textContent, /耗时 1.4 秒/);
    const retry = rows[0].querySelector('[aria-label="重试同步"]');
    state.plugin.currentSync = Promise.resolve();
    state.plugin.updateSyncControls();
    assert.equal(retry.disabled, true);
    const status = state.settingsRoot.querySelector('[data-eg-settings-status]');
    assert.equal(status.hidden, false);
    assert.equal(status.textContent, '正在准备同步');
    state.plugin.prechecking = true;
    state.plugin.updateSyncControls();
    assert.equal(status.textContent, '正在检查更新');
    state.plugin.prechecking = false;
    state.plugin.currentSync = undefined;
    state.plugin.updateSyncControls();
    assert.equal(retry.disabled, false);
    assert.equal(status.hidden, true);
    const originalBranch = state.plugin.data.settings.branch;
    let attempts = 0;
    state.plugin.synchronize = async () => { attempts++; };
    state.plugin.data.settings.branch = 'another-branch';
    retry.click(); await delay(0);
    assert.equal(attempts, 0);
    state.plugin.data.settings.branch = originalBranch;
    retry.click(); await delay(0);
    assert.equal(attempts, 1);
    rows[0].open = false; rows[0].dispatchEvent(new state.window.Event('toggle'));
    assert.equal(rows[0].children.length, 1);
    rows[0].open = true; rows[0].dispatchEvent(new state.window.Event('toggle'));
    await state.view.render();
    assert.equal(reads, 1);
    state.settingsRoot.querySelector('[aria-label="刷新"]').click(); await delay(20);
    assert.equal(reads, 2);
    assert.equal(log.querySelectorAll('details[open]').length, 1);
    assert.match(log.querySelector('details[open]').textContent, /offline/);
    assert.ok(state.settingsRoot.querySelector('[aria-label="复制诊断信息"]'));
    let rejectRead;
    state.plugin.records.previewRecords = () => new Promise((_, reject) => { rejectRead = reject; });
    log.querySelector('[aria-label="刷新"]').click();
    assert.match(log.textContent, /正在读取/);
    assert.equal(log.querySelector('[aria-label="刷新"]').getAttribute('aria-disabled'), 'true');
    rejectRead(new Error('test read failure')); await delay(20);
    assert.match(log.textContent, /test read failure/);
    assert.match(log.querySelector('details[open]').textContent, /offline/);
    assert.equal(log.querySelector('[aria-label="刷新"]').hasAttribute('aria-disabled'), false);
    state.plugin.records.previewRecords = async () => [];
    log.querySelector('[aria-label="刷新"]').click(); await delay(20);
    assert.match(log.textContent, /暂无记录/);
    assert.doesNotMatch(log.textContent, /test read failure|正在读取/);
    let finishRead;
    state.plugin.records.previewRecords = () => new Promise(resolve => { finishRead = resolve; });
    log.querySelector('[aria-label="刷新"]').click();
    state.settingsRoot.querySelector('.eg-settings-back').click();
    finishRead([{ id: 'late', startedAt: 3, result: 'success', phase: 'idle', message: 'done' }]);
    await delay(10);
    assert.equal(log.querySelectorAll('.eg-log-record').length, 0);
  } finally { await state.close(); }
});

test('sync errors remain translatable after the interface language changes', async () => {
  const state = await fixture();
  try {
    const records = [];
    state.plugin.records.save = async record => { records.push({ ...record }); };
    state.plugin.engine.sync = async () => { throw '分支名称格式不正确'; };
    await state.plugin.openSettings();
    state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(30);
    await state.plugin.synchronize(true);
    assert.equal(records.at(-1).message, '分支名称格式不正确');
    assert.ok(state.notices.some(notice => /branch/i.test(notice)));
    state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(30);
    assert.match(state.view.contentEl.textContent, /分支名称格式不正确/);
  } finally { await state.close(); }
});

test('sync failure hides custom credentials even if the connection is removed during the operation', async () => {
  const state = await fixture();
  try {
    const secret = 'custom-platform-credential-123';
    state.secrets.set(state.plugin.data.tokenSecret, secret);
    const records = [];
    state.plugin.records.save = async record => { records.push({ ...record }); };
    state.plugin.engine.sync = async () => {
      state.secrets.delete(state.plugin.data.tokenSecret);
      throw `Unexpected provider response: ${secret}`;
    };
    await state.plugin.synchronize(true);
    assert.doesNotMatch(state.plugin.engine.status, /custom-platform-credential-123/);
    assert.doesNotMatch(records.at(-1).message, /custom-platform-credential-123/);
    assert.ok(state.notices.every(notice => !notice.includes(secret)));
  } finally { await state.close(); }
});

test('AAC login uses a masked transient input and persists tokens only in secret storage', async () => {
  const state = await fixture();
  try {
    await state.plugin.openSettings('网盘连接');
    state.plugin.setupCloud = async () => {};
    state.setRequestHandler(async options => {
      assert.equal(new URL(options.url).pathname, '/agent/v1/oauth/agent_auth_code');
      assert.equal(new URL(options.url).searchParams.get('agent_auth_code'), 'AAC-fixture');
      const value = { status: 0, data: { access_token: 'access-fixture', refresh_token: 'refresh-fixture', user_id: 'user', device_id: 'device' } };
      return { status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify(value)).buffer };
    });
    state.settingsRoot.querySelector('[aria-label="授权码登录"]').click(); await delay(10);
    const modal = state.modals.at(-1);
    const input = modal.contentEl.querySelector('[aria-label="夸克授权码"]');
    assert.equal(input.type, 'password'); input.value = 'AAC-fixture';
    modal.contentEl.querySelector('[aria-label="登录"]').click(); await delay(30);
    assert.equal(input.value, '');
    assert.equal(state.plugin.quarkAuth.userId, 'user');
    assert.doesNotMatch(JSON.stringify(state.plugin.data), /AAC-fixture|access-fixture|refresh-fixture/);
    assert.ok(state.settingsRoot.querySelector('[aria-label="选择网盘目录"]'));
  } finally { await state.close(); }
});

test('switching Quark accounts restores each account’s selected directory without mixing credentials', async () => {
  const state = await fixture();
  try {
    const connection = state.plugin.data.quark;
    connection.accountId = 'one'; connection.folder = { fid: 'folder-one', name: '目录一' };
    state.secrets.set(connection.secret, JSON.stringify({ accessToken: 'token-one', refreshToken: 'refresh-one', userId: 'one', deviceId: 'device-one' }));
    state.setRequestHandler(async options => {
      const code = new URL(options.url).searchParams.get('agent_auth_code');
      const id = code === 'switch-two' ? 'two' : 'one';
      const result = { status: 0, data: { access_token: `token-${id}`, refresh_token: `refresh-${id}`, user_id: id, device_id: `device-${id}` } };
      return { status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify(result)).buffer };
    });
    state.secrets.set(connection.secret, '');
    await state.plugin.quark.loginWithCode('switch-two');
    assert.equal(connection.accountId, 'two'); assert.equal(connection.folder, undefined);
    connection.folder = { fid: 'folder-two', name: '目录二' };
    state.secrets.set(connection.secret, '');
    await state.plugin.quark.loginWithCode('switch-one');
    assert.equal(connection.accountId, 'one'); assert.equal(connection.folder.fid, 'folder-one');
    await state.plugin.quark.loginWithCode('switch-two');
    assert.equal(connection.folder.fid, 'folder-two');
    assert.doesNotMatch(JSON.stringify(state.plugin.data), /token-one|token-two|refresh-one|refresh-two/);
  } finally { await state.close(); }
});

test('returning to a Quark account shows its restored directory after login', async () => {
  const state = await fixture();
  try {
    const connection = state.plugin.data.quark;
    connection.accountId = 'two'; connection.folder = { fid: 'folder-two', name: '目录二' };
    connection.accountFolders = [{ userId: 'one', folder: { fid: 'folder-one', name: '目录一' } }];
    state.plugin.setupCloud = async () => {};
    state.setRequestHandler(async () => ({ status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify({ status: 0,
      data: { access_token: 'a', refresh_token: 'r', user_id: 'one', device_id: 'd' } })).buffer }));
    await state.plugin.openSettings('网盘连接');
    state.settingsRoot.querySelector('[aria-label="授权码登录"]').click(); await delay(10);
    const modal = state.modals.at(-1); modal.contentEl.querySelector('[aria-label="夸克授权码"]').value = 'fixture';
    modal.contentEl.querySelector('[aria-label="登录"]').click(); await delay(30);
    assert.equal(connection.folder.fid, 'folder-one');
    assert.ok(state.notices.some(text => text.includes('夸克已连接 · 目录一')));
  } finally { await state.close(); }
});

test('an old Quark folder with unknown ownership is not attached to a newly signed-in account', async () => {
  const state = await fixture();
  try {
    const connection = state.plugin.data.quark;
    connection.folder = { fid: 'legacy-folder', name: '旧目录' };
    state.setRequestHandler(async () => ({ status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify({ status: 0,
      data: { access_token: 'new-token', refresh_token: 'new-refresh', user_id: 'new-user', device_id: 'new-device' } })).buffer }));
    await assert.rejects(state.plugin.quark.loginWithCode('fixture'), /所属账号不明/);
    assert.equal(connection.folder.fid, 'legacy-folder');
    assert.equal(state.plugin.quarkAuth, null);
  } finally { await state.close(); }
});

test('failed Quark account switching restores the previous account and directory', async () => {
  const state = await fixture();
  try {
    const connection = state.plugin.data.quark;
    connection.accountId = 'one'; connection.folder = { fid: 'folder-one', name: '目录一' };
    const previous = JSON.stringify({ accessToken: 'old', refreshToken: 'r1', userId: 'one', deviceId: 'd1' });
    state.secrets.set(connection.secret, previous);
    state.setRequestHandler(async () => ({ status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify({ status: 0,
      data: { access_token: 'new', refresh_token: 'r2', user_id: 'two', device_id: 'd2' } })).buffer }));
    let calls = 0; state.plugin.persist = async () => { if (++calls === 1) throw new Error('写入失败'); };
    await assert.rejects(state.plugin.quark.loginWithCode('fixture'), /写入失败/);
    assert.equal(state.plugin.quarkAuth.userId, 'one');
    assert.equal(connection.accountId, 'one'); assert.equal(connection.folder.fid, 'folder-one');
    assert.equal(connection.accountFolders, undefined);
  } finally { await state.close(); }
});


test('closing the Quark authorization dialog prevents a late login response from connecting', async () => {
  const state = await fixture();
  try {
    await state.plugin.openSettings('网盘连接');
    let release; let began; const started = new Promise(resolve => { began = resolve; });
    state.setRequestHandler(async () => {
      began(); await new Promise(resolve => { release = resolve; });
      return { status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify({ status: 0,
        data: { access_token: 'late', refresh_token: 'late-refresh', user_id: 'user', device_id: 'device' } })).buffer };
    });
    state.settingsRoot.querySelector('[aria-label="授权码登录"]').click(); await delay(10);
    const modal = state.modals.at(-1); modal.contentEl.querySelector('[aria-label="夸克授权码"]').value = 'AAC-test';
    modal.contentEl.querySelector('[aria-label="登录"]').click(); await started;
    modal.close(); release(); await delay(30);
    assert.equal(state.plugin.quarkAuth, null);
  } finally { await state.close(); }
});

test('closing Quark login during credential storage rolls back the connection', async () => {
  const state = await fixture();
  try {
    await state.plugin.openSettings('网盘连接');
    state.setRequestHandler(async () => ({ status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify({ status: 0,
      data: { access_token: 'pending-access', refresh_token: 'refresh', user_id: 'user', device_id: 'device' } })).buffer }));
    let release; let began; const started = new Promise(resolve => { began = resolve; });
    const wait = new Promise(resolve => { release = resolve; });
    const original = state.app.secretStorage.setSecret;
    state.app.secretStorage.setSecret = async (key, value) => {
      if (value.includes('pending-access')) { began(); await wait; }
      return original(key, value);
    };
    state.settingsRoot.querySelector('[aria-label="授权码登录"]').click(); await delay(10);
    const modal = state.modals.at(-1); modal.contentEl.querySelector('[aria-label="夸克授权码"]').value = 'AAC-test';
    modal.contentEl.querySelector('[aria-label="登录"]').click(); await started;
    modal.close(); release(); await delay(30);
    assert.equal(state.plugin.quarkAuth, null);
    assert.equal(state.plugin.data.quark.accountId, undefined);
  } finally { await state.close(); }
});

test('refreshing an existing Quark account does not rewrite unrelated plugin settings', async () => {
  const state = await fixture();
  try {
    const connection = state.plugin.data.quark; connection.accountId = 'user';
    state.secrets.set(connection.secret, JSON.stringify({ accessToken: 'old', refreshToken: 'old-refresh', userId: 'user', deviceId: 'device' }));
    let writes = 0; state.plugin.saveData = async () => { writes++; };
    state.setRequestHandler(async options => {
      const url = new URL(options.url);
      const value = url.pathname.endsWith('/rotate') ? { status: 0, data: { access_token: 'new', refresh_token: 'new-refresh' } }
        : url.searchParams.get('access_token') === 'old' ? { status: 1, errno: 11001 } : { status: 0, data: {} };
      return { status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify(value)).buffer };
    });
    await state.plugin.quark.userInfo();
    assert.equal(state.plugin.quarkAuth.accessToken, 'new');
    assert.equal(writes, 0);
  } finally { await state.close(); }
});

test('Git connection errors leave cloud authorization available', async () => {
  const state = await fixture();
  try {
    state.plugin.engine.hasHistory = async () => { throw new Error('Git history unavailable'); };
    await state.plugin.openSettings('连接与仓库');

    assert.match(state.settingsRoot.textContent, /Git history unavailable/);
    await visitSettingsSection(state, '网盘连接');
    assert.ok(state.settingsRoot.querySelector('[data-eg-group="connection/cloud"]'));
    assert.ok(state.settingsRoot.querySelector('[aria-label="授权码登录"]'));
  } finally { await state.close(); }
});

test('disconnected sync overview opens without reading the transaction journal', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.repository = '';
    state.plugin.cloud = undefined;
    let reads = 0;
    state.plugin.engine.transaction = async () => { reads++; return null; };
    await state.view.showPage('同步');
    assert.equal(reads, 0);
    assert.match(state.view.contentEl.textContent, /选择同步方式/);
  } finally { await state.close(); }
});

test('unbound desktop vault automatically detects a parent repository without binding it', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-parent-auto-'));
  const state = await fixture();
  try {
    execFileSync('git', ['-C', root, 'init', '-b', 'main'], { stdio: 'pipe' });
    await fs.promises.mkdir(path.join(root, 'notes'));
    state.app.vault.adapter.getBasePath = () => path.join(root, 'notes');
    state.window.require = name => name === 'fs' ? fs : name === 'path' ? path : undefined;
    state.plugin.data.settings.repository = '';
    await state.plugin.openSettings('连接与仓库');
    assert.match(state.settingsRoot.textContent, /检测到上级 Git 仓库/);
    assert.match(state.settingsRoot.textContent, /请先为上级仓库配置远端/);
    assert.equal(state.plugin.data.settings.repository, '');
    assert.equal(state.plugin.data.settings.repositoryMode, undefined);
  } finally { await state.close(); await fs.promises.rm(root, { recursive: true, force: true }); }
});

test('desktop parent repository inspection displays safe details and Git locks', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-parent-ui-'));
  const state = await fixture();
  const run = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  try {
    run('init', '-b', 'main'); run('config', 'user.name', 'Test'); run('config', 'user.email', 'test@example.invalid');
    await fs.promises.mkdir(path.join(root, 'notes')); await fs.promises.writeFile(path.join(root, 'notes', 'note.md'), 'initial');
    run('add', '.');
    const link = execFileSync('git', ['-C', root, 'hash-object', '-w', '--stdin'], { input: '../../outside', encoding: 'utf8' }).trim();
    run('update-index', '--add', '--cacheinfo', `120000,${link},notes/link`); run('commit', '-m', 'initial');
    run('remote', 'add', 'origin', 'https://user:secret@github.com/example/notes.git');
    run('update-ref', 'refs/remotes/origin/main', 'HEAD');
    await fs.promises.writeFile(path.join(root, '.git', 'index.lock'), 'busy');
    state.plugin.engine.parentSync = async () => {};
    state.plugin.engine.storage.adapter.exists = async () => false;
    state.setTransaction(null);
    state.app.vault.adapter.getBasePath = () => path.join(root, 'notes');
    state.window.require = name => name === 'fs' ? fs : name === 'path' ? path : undefined;
    state.plugin.data.settings.repository = '';
    await state.plugin.openSettings('连接与仓库');
    const section = state.settingsRoot.querySelector('.eg-existing-repository');
    assert.ok(section);
    assert.equal(section.querySelector('[aria-label="检查上级仓库"]'), null);
    assert.match(section.textContent, /GitHub · example\/notes · main/);
    assert.doesNotMatch(section.textContent, /远程缓存 · 一致/);
    const details = section.querySelector('details');
    details.open = true;
    details.dispatchEvent(new state.window.Event('toggle'));
    for (let i = 0; i < 100 && !section.textContent.includes('远程缓存 · 一致'); i++) await delay(10);
    assert.match(section.textContent, /远程缓存 · 一致/);
    assert.match(section.textContent, /符号链接 · notes\/link/);
    assert.match(section.textContent, /暂存区正被其他 Git 操作使用/);
    assert.doesNotMatch(section.textContent, /secret/);
    assert.equal(await fs.promises.readFile(path.join(root, '.git', 'index.lock'), 'utf8'), 'busy');
    run('remote', 'set-url', 'origin', 'https://github.com/example/other.git');
    section.querySelector('[aria-label="接入上级仓库"]').click();
    for (let i = 0; i < 100 && !state.notices.some(n => n.includes('仓库已变化')); i++) await delay(10);
    assert.ok(state.notices.some(n => n.includes('仓库已变化')));
    assert.equal(state.plugin.data.settings.parentBinding, undefined);
  } finally { await state.close(); await fs.promises.rm(root, { recursive: true, force: true }); }
});


test('cloud provider selection is disabled while busy and unavailable platforms cannot replace a connection', async () => {
  const state = await fixture();
  try {
    await state.plugin.openSettings('网盘连接');
    const select = state.settingsRoot.querySelector('[aria-label="网盘平台"]');
    assert.ok(select);
    assert.deepEqual([...select.options].map(option => option.value), ['quark', 'onedrive', 'dropbox']);
    assert.equal(select.querySelector('option[value="dropbox"]').disabled, false);
    assert.match(state.settingsRoot.textContent, /WebDAV（实验中）/);
    state.plugin.currentSync = Promise.resolve();
    state.plugin.updateSyncControls();
    assert.equal(select.disabled, true);
    const operations = [...state.settingsRoot.querySelectorAll('[data-eg-operation]')];
    assert.ok(operations.length > 0);
    assert.ok(operations.every(control => control.disabled));
    select.value = 'onedrive'; select.dispatchEvent(new state.window.Event('change')); await delay(10);
    assert.equal(select.value, 'quark');
    assert.equal(state.plugin.data.cloudProvider, 'quark');
    state.plugin.currentSync = undefined;
    state.plugin.updateSyncControls();
    assert.equal(select.disabled, false);
    state.plugin.engine.running = true; state.settingsTab.updateStatus();
    assert.equal(select.disabled, true);
    select.value = 'google'; select.dispatchEvent(new state.window.Event('change')); await delay(10);
    assert.equal(select.value, 'quark');
    assert.equal(state.plugin.data.cloudProvider, 'quark');
    state.plugin.engine.running = false; state.settingsTab.updateStatus();
    assert.equal(select.disabled, false);
    select.value = 'google'; select.dispatchEvent(new state.window.Event('change')); await delay(10);
    assert.equal(select.value, 'quark');
    assert.equal(state.plugin.data.cloudProvider, 'quark');
  } finally { await state.close(); }
});

test('Dropbox and WebDAV settings do not start unvalidated cloud sync', async () => {
  const state = await fixture();
  try {
    await state.plugin.openSettings('网盘连接');
    let select = state.settingsRoot.querySelector('[aria-label="网盘平台"]');
    select.value = 'dropbox'; select.dispatchEvent(new state.window.Event('change')); await delay(50);
    assert.equal(state.plugin.data.cloudProvider, 'dropbox');
    assert.equal(state.plugin.engine.cloudEnabled, false);
    assert.match(state.settingsRoot.textContent, /首次同步前请先选择目录/);
    select = state.settingsRoot.querySelector('[aria-label="网盘平台"]');
    const dav = [...state.settingsRoot.querySelectorAll('summary')].find(el => el.textContent.includes('WebDAV')).parentElement;
    state.secrets.set(state.plugin.data.webdavSecret, 'null');
    dav.parentElement.open = true;
    dav.parentElement.dispatchEvent(new state.window.Event('toggle'));
    dav.open = true; dav.dispatchEvent(new state.window.Event('toggle'));
    assert.equal(state.plugin.data.cloudProvider, 'dropbox');
    assert.equal(state.plugin.engine.cloudEnabled, false);
    assert.match(dav.textContent, /测试上传和下载会创建临时文件/);
    assert.ok(dav.querySelector('[aria-label="测试上传和下载"]'));
    state.secrets.delete(state.plugin.data.webdavSecret);
    const field = label => [...state.settingsRoot.querySelectorAll('.setting-item')].find(row =>
      row.querySelector('.setting-item-name')?.textContent === label).querySelector('input');
    for (const [name, value] of [['账号', 'invalid:account'], ['应用密码', 'test-password']]) {
      const input = field(name); input.value = value; input.dispatchEvent(new state.window.Event('input'));
    }
    state.settingsRoot.querySelector('[aria-label="保存配置"]').click(); await delay(10);
    assert.ok(!state.secrets.get(state.plugin.data.webdavSecret));
    state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(30);
    select = state.settingsRoot.querySelector('[data-eg-cloud-provider]');
    assert.equal(select.value, 'dropbox');
    assert.match(state.settingsRoot.textContent, /WebDAV \(experimental\)/);
    assert.match(state.settingsRoot.textContent, /Server URL/);
    assert.match(state.settingsRoot.textContent, /App password/);
    assert.match(state.settingsRoot.textContent, /Save configuration/);
    assert.match(state.settingsRoot.textContent, /with a temporary file/);
    assert.doesNotMatch(state.settingsRoot.textContent, /通用 WebDAV 配置|保存配置|账号|清除配置/);
  } finally { await state.close(); }
});

test('English Nutstore settings explain the connection test and missing credentials', async () => {
  const state = await fixture();
  try {
    await state.plugin.openSettings('网盘连接');
    state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(30);
    await state.plugin.loginJianguoyun();
    const modal = state.modals.at(-1);
    assert.equal(modal.titleEl.textContent, 'Connect to Nutstore');
    assert.match(modal.contentEl.textContent, /File sync is not yet available/);
    assert.match(modal.contentEl.textContent, /Nutstore account/);
    modal.contentEl.querySelector('.mod-cta').click(); await delay(10);
    assert.match(modal.contentEl.querySelector('[role="status"]').textContent, /Enter your Nutstore account and app password/);
  } finally { await state.close(); }
});

test('duplicate Google sign-in and plugin unload leave no browser callback listener', async () => {
  const state = await fixture();
  const http = await import('node:http');
  const servers = [];
  let opened;
  const listening = new Promise(resolve => { opened = resolve; });
  try {
    state.plugin.data.googleDriveClientId = 'test.apps.googleusercontent.com';
    state.window.require = () => ({ createServer() { const server = http.createServer(); servers.push(server); return server; } });
    state.window.open = () => { opened(); };
    const pending = state.plugin.loginGoogleDesktop();
    await listening;
    await state.plugin.loginGoogleDesktop();
    assert.equal(servers.length, 1);
    assert.equal(servers[0].listening, true);
    state.plugin.onunload();
    await pending;
    assert.equal(servers[0].listening, false);
    assert.equal(state.plugin.googleDriveAuth, null);
  } finally { for (const server of servers) server.close(); await state.close(); }
});

test('future cloud application IDs can be saved without changing the active provider', async () => {
  const state = await fixture();
  try {
    await state.plugin.openSettings('网盘连接');
    const group = state.settingsRoot.querySelector('[data-eg-group="connection/other-apps"]');
    assert.equal(group.open, false);
    assert.doesNotMatch(group.textContent, /Google Drive Client ID|Dropbox App Key/);
    group.open = true;
    group.dispatchEvent(new state.window.Event('toggle'));
    const rows = [...state.settingsRoot.querySelectorAll('.setting-item')];
    const google = rows.find(row => row.textContent.includes('Google Drive Client ID')).querySelector('input');
    const dropbox = rows.find(row => row.textContent.includes('Dropbox App Key')).querySelector('input');
    const initialId = state.plugin.data.googleDriveClientId;
    google.value = 'google-client'; google.dispatchEvent(new state.window.Event('input'));
    assert.equal(state.plugin.data.googleDriveClientId, initialId);
    google.dispatchEvent(new state.window.KeyboardEvent('keydown', { key: 'Enter' }));
    google.dispatchEvent(new state.window.Event('blur'));
    dropbox.value = ' dropbox-key '; dropbox.dispatchEvent(new state.window.Event('blur')); await delay(20);
    assert.equal(state.plugin.data.googleDriveClientId, 'google-client');
    assert.equal(state.plugin.data.dropboxAppKey, 'dropbox-key');
    assert.equal(state.plugin.data.cloudProvider, 'quark');
    assert.match(state.settingsRoot.textContent, /文件同步尚未开放/);
    state.secrets.set(state.plugin.data.googleDriveSecret, JSON.stringify({ clientId: 'google-client', accessToken: 'test' }));
    await state.plugin.openSettings('网盘连接');
    const clientInput = () => [...state.settingsRoot.querySelectorAll('.setting-item')]
      .find(row => row.textContent.includes('Google Drive Client ID')).querySelector('input');
    assert.equal(clientInput().disabled, true);
    state.settingsRoot.querySelector('[aria-label="断开 Google Drive"]').click(); await delay(20);
    assert.equal(clientInput().disabled, false);
    assert.equal(clientInput().value, 'google-client');
    state.plugin.persist = async () => { throw new Error('save failed'); };
    clientInput().value = 'replacement';
    clientInput().dispatchEvent(new state.window.Event('blur')); await delay(20);
    assert.equal(clientInput().value, 'google-client');
    assert.equal(state.plugin.data.googleDriveClientId, 'google-client');
  } finally { await state.close(); }
});

test('a connected Quark account cannot start Dropbox login from the secondary settings', async () => {
  const state = await fixture();
  try {
    state.secrets.set(state.plugin.data.quark.secret, JSON.stringify({ accessToken: 'a', refreshToken: 'r', userId: 'u', deviceId: 'd' }));
    await state.plugin.openSettings('网盘连接');
    assert.doesNotMatch(state.settingsRoot.textContent, /登录 Dropbox/);
    await assert.rejects(state.plugin.loginDropbox(), /选择 Dropbox/);
    const select = state.settingsRoot.querySelector('[aria-label="网盘平台"]');
    select.value = 'dropbox'; select.dispatchEvent(new state.window.Event('change')); await delay(10);
    assert.equal(select.value, 'quark');
    assert.equal(state.plugin.dropboxAuth, null);
  } finally { await state.close(); }
});

test('Dropbox authorization stores tokens in protected storage and cancel prevents late storage', async () => {
  const state = await fixture();
  try {
    state.plugin.data.dropboxAppKey = 'appkey123';
    state.setRequestHandler(async options => ({ status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify(
      options.url.endsWith('/users/get_current_account') ? { account_id: 'account', name: { display_name: 'Test' } }
        : { access_token: 'access-private', refresh_token: 'refresh-private', account_id: 'account', expires_in: 3600 })).buffer }));
    state.plugin.data.cloudProvider = 'dropbox';
    state.plugin.data.dropboxFolders = [
      { accountId: 'other-account', path: '/unrelated', name: 'Unrelated folder' },
      { accountId: 'account', path: '/remembered', name: 'Remembered folder' },
    ];
    await state.plugin.openSettings('网盘连接'); await state.plugin.loginDropbox();
    let modal = state.modals.at(-1), input = modal.contentEl.querySelector('[aria-label="Dropbox 授权码"]');
    input.value = 'example-code'; input.dispatchEvent(new state.window.Event('input'));
    modal.contentEl.querySelector('[aria-label="确认授权"]').click(); await delay(30);
    assert.equal(state.plugin.dropboxAuth?.accountId, 'account');
    assert.equal(state.plugin.engine.cloudEnabled, true);
    assert.equal(state.plugin.cloud.connection, 'Dropbox / Remembered folder');
    assert.doesNotMatch(JSON.stringify(state.plugin.data), /access-private|refresh-private/);
    await state.plugin.disconnectDropbox(); assert.equal(state.plugin.dropboxAuth, null);
    assert.equal(state.plugin.engine.cloudEnabled, false);
    assert.equal(state.plugin.data.dropboxFolders[1].path, '/remembered');
    let release; state.setRequestHandler(async () => new Promise(resolve => { release = resolve; }));
    await state.plugin.loginDropbox(); modal = state.modals.at(-1); input = modal.contentEl.querySelector('[aria-label="Dropbox 授权码"]');
    input.value = 'example-code'; input.dispatchEvent(new state.window.Event('input'));
    modal.contentEl.querySelector('[aria-label="确认授权"]').click(); await delay(5); modal.close();
    release({ status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify({ access_token: 'late', refresh_token: 'late-refresh', account_id: 'account', expires_in: 3600 })).buffer });
    await delay(20); assert.equal(state.plugin.dropboxAuth, null);
  } finally { await state.close(); }
});

test('English Dropbox settings and folder picker label the root and folder input', async () => {
  const state = await fixture();
  try {
    const data = state.plugin.data;
    data.cloudProvider = 'dropbox'; data.dropboxAppKey = 'appkey123';
    state.secrets.set(data.dropboxSecret, JSON.stringify({ appKey: 'appkey123', accessToken: 'access', refreshToken: 'refresh', accountId: 'account', expiresAt: Date.now() + 3600000 }));
    state.setRequestHandler(async () => ({ status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify({ entries: [], has_more: false, cursor: 'end' })).buffer }));
    await state.plugin.openSettings('网盘连接');
    state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(30);
    assert.match(state.settingsRoot.textContent, /Dropbox authorized/);
    state.settingsRoot.querySelector('[aria-label="Choose Dropbox folder"]').click(); await delay(20);
    const modal = state.modals.at(-1);
    assert.equal(modal.contentEl.querySelector('.eg-folder-path').textContent, 'App folder');
    assert.match(modal.contentEl.textContent, /No subfolders/);
    assert.ok(modal.contentEl.querySelector('input[aria-label="New folder"]'));
  } finally { await state.close(); }
});

test('a failed Dropbox folder save preserves a newer selection', async () => {
  const state = await fixture();
  try {
    const plugin = state.plugin, data = plugin.data;
    data.cloudProvider = 'dropbox'; data.dropboxAppKey = 'appkey123';
    state.secrets.set(data.dropboxSecret, JSON.stringify({ appKey: 'appkey123', accessToken: 'access', refreshToken: 'refresh', accountId: 'account', expiresAt: Date.now() + 3600000 }));
    state.setRequestHandler(async () => ({ status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify({ entries: [], has_more: false, cursor: 'end' })).buffer }));
    await plugin.openSettings('网盘连接');
    state.settingsRoot.querySelector('[aria-label="选择 Dropbox 目录"]').click(); await delay(20);
    let reject;
    const persist = plugin.persist.bind(plugin);
    plugin.persist = () => { plugin.persist = persist; return new Promise((_, fail) => { reject = fail; }); };
    state.modals.at(-1).contentEl.querySelector('[aria-label="使用此目录"]').click(); await delay(10);
    assert.equal(data.dropboxFolders[0].path, '');
    const newer = [{ accountId: 'account', path: '/newer', name: 'newer' }];
    data.dropboxFolders = newer;
    reject(new Error('write failed')); await delay(30);
    assert.deepEqual(data.dropboxFolders, newer);
  } finally { await state.close(); }
});

test('Dropbox authorization refuses a different account and late refresh cannot reconnect after disconnect', async () => {
  const state = await fixture();
  try {
    state.plugin.data.dropboxAppKey = 'appkey123';
    state.setRequestHandler(async options => ({ status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify(
      options.url.endsWith('/users/get_current_account') ? { account_id: 'different', name: { display_name: 'Other' } }
        : { access_token: 'access', refresh_token: 'refresh', account_id: 'account', expires_in: 3600 })).buffer }));
    state.plugin.data.cloudProvider = 'dropbox';
    await state.plugin.openSettings('网盘连接'); await state.plugin.loginDropbox();
    const modal = state.modals.at(-1), input = modal.contentEl.querySelector('[aria-label="Dropbox 授权码"]');
    input.value = 'code'; input.dispatchEvent(new state.window.Event('input'));
    modal.contentEl.querySelector('[aria-label="确认授权"]').click(); await delay(20);
    assert.equal(state.plugin.dropboxAuth, null); modal.close();
    state.secrets.set(state.plugin.data.dropboxSecret, JSON.stringify({ appKey: 'appkey123', accessToken: 'old', refreshToken: 'refresh', accountId: 'account', expiresAt: 0 }));
    let release; state.setRequestHandler(async () => new Promise(resolve => { release = resolve; }));
    const pending = state.plugin.prepareDropbox(); await delay(5); await state.plugin.disconnectDropbox();
    release({ status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify({ access_token: 'late', expires_in: 3600 })).buffer });
    await assert.rejects(pending, /连接已变化/); assert.equal(state.plugin.dropboxAuth, null);
  } finally { await state.close(); }
});


test('directory picker shows official Quark folders and navigates with their original FIDs', async () => {
  const state = await fixture();
  try {
    state.secrets.set(state.plugin.data.quark.secret, JSON.stringify({ accessToken: 'a', refreshToken: 'r', userId: 'u', deviceId: 'd' }));
    let fail = true;
    state.setRequestHandler(async options => {
      assert.equal(new URL(options.url).pathname, '/open/v1/file/list');
      const parent = JSON.parse(options.body).parent_fid;
      if (parent === 'signed|folder' && fail) { fail = false; throw new Error('temporary listing failure'); }
      const files = parent === '0' ? [
        { fid: 'signed|folder', filename: 'Obsidian笔记', file_type: '0', size: 0 },
        { fid: 'image', filename: 'photo.png', file_type: 1, size: 10 },
      ] : [];
      const result = { status: 0, data: { file_list: files, last_page: true } };
      return { status: 200, headers: {}, arrayBuffer: new TextEncoder().encode(JSON.stringify(result)).buffer };
    });
    await state.plugin.openSettings('网盘连接');
    state.settingsRoot.querySelector('[aria-label="选择网盘目录"]').click(); await delay(20);
    const modal = state.modals.at(-1);
    assert.ok(modal.contentEl.querySelector('[aria-label="Obsidian笔记"]'));
    assert.equal(modal.contentEl.querySelector('[aria-label="photo.png"]'), null);
    modal.contentEl.querySelector('[aria-label="Obsidian笔记"]').click(); await delay(20);
    assert.match(modal.contentEl.textContent, /temporary listing failure/);
    modal.contentEl.querySelector('[aria-label="重试"]').click(); await delay(20);
    assert.match(modal.contentEl.textContent, /暂无子文件夹/);
    modal.contentEl.querySelector('[aria-label="上一级"]').click(); await delay(20);
    assert.ok(modal.contentEl.querySelector('[aria-label="Obsidian笔记"]'));
    let created;
    state.plugin.quark.createFolder = () => new Promise(resolve => { created = resolve; });
    modal.contentEl.querySelector('[aria-label="创建文件夹"]').click();
    modal.contentEl.querySelector('[aria-label="Obsidian笔记"]').click(); await delay(20);
    created(); await delay(20);
    assert.match(modal.contentEl.querySelector('.eg-folder-path').textContent, /Obsidian笔记/);
    modal.close();
  } finally { await state.close(); }
});

test('a connected Quark account can switch directories and return to the previous one', async () => {
  const state = await fixture();
  try {
    state.secrets.set(state.plugin.data.quark.secret, JSON.stringify({ accessToken: 'a', refreshToken: 'r', userId: 'u', deviceId: 'd' }));
    state.plugin.data.quark.folder = { fid: 'old', name: '旧目录' };
    const opened = [];
    state.plugin.quark.list = async fid => fid === '0' ? [
      { fid: 'old', file_name: '旧目录', dir: true, size: 0 },
      { fid: 'new', file_name: '新目录', dir: true, size: 0 },
    ] : [];
    state.plugin.setupCloud = async () => { opened.push(state.plugin.data.quark.folder.fid); };
    state.plugin.importCloudSetup = async () => {};
    const choose = async name => {
      await state.plugin.openSettings('网盘连接');
      state.settingsRoot.querySelector('[aria-label="选择网盘目录"]').click(); await delay(10);
      const modal = state.modals.at(-1);
      modal.contentEl.querySelector(`[aria-label="${name}"]`).click(); await delay(10);
      modal.contentEl.querySelector('[aria-label="使用此目录"]').click(); await delay(20);
    };
    await choose('新目录'); assert.equal(state.plugin.data.quark.folder.fid, 'new');
    await choose('旧目录'); assert.equal(state.plugin.data.quark.folder.fid, 'old');
    assert.deepEqual(opened, ['new', 'old']);
  } finally { await state.close(); }
});

test('a failed Quark directory switch restores the previous selection', async () => {
  const state = await fixture();
  try {
    state.secrets.set(state.plugin.data.quark.secret, JSON.stringify({ accessToken: 'a', refreshToken: 'r', userId: 'u', deviceId: 'd' }));
    state.plugin.data.quark.folder = { fid: 'old', name: '旧目录' };
    state.plugin.quark.list = async fid => fid === '0' ? [{ fid: 'new', file_name: '新目录', dir: true, size: 0 }] : [];
    state.plugin.setupCloud = async () => { state.plugin.engine.cloudOwnershipError = state.plugin.data.quark.folder.fid === 'new' ? '读取失败' : ''; };
    state.plugin.importCloudSetup = async () => { throw new Error('must not import'); };
    await state.plugin.openSettings('网盘连接');
    state.settingsRoot.querySelector('[aria-label="选择网盘目录"]').click(); await delay(10);
    const modal = state.modals.at(-1);
    modal.contentEl.querySelector('[aria-label="新目录"]').click(); await delay(10);
    modal.contentEl.querySelector('[aria-label="使用此目录"]').click(); await delay(20);
    assert.equal(state.plugin.data.quark.folder.fid, 'old');
    assert.ok(state.notices.some(text => text.includes('读取失败')));
  } finally { await state.close(); }
});

test('a failed directory rollback disables cloud sync and reports that settings were not restored', async () => {
  const state = await fixture();
  try {
    state.secrets.set(state.plugin.data.quark.secret, JSON.stringify({ accessToken: 'a', refreshToken: 'r', userId: 'u', deviceId: 'd' }));
    state.plugin.data.quark.folder = { fid: 'old', name: '旧目录' };
    state.plugin.quark.list = async fid => fid === '0' ? [{ fid: 'new', file_name: '新目录', dir: true, size: 0 }] : [];
    state.plugin.setupCloud = async () => { state.plugin.engine.cloudOwnershipError = '读取失败'; };
    let writes = 0; state.plugin.persist = async () => { if (++writes === 2) throw new Error('磁盘写入失败'); };
    await state.plugin.openSettings('网盘连接');
    state.settingsRoot.querySelector('[aria-label="选择网盘目录"]').click(); await delay(10);
    const modal = state.modals.at(-1);
    modal.contentEl.querySelector('[aria-label="新目录"]').click(); await delay(10);
    modal.contentEl.querySelector('[aria-label="使用此目录"]').click(); await delay(20);
    assert.equal(state.plugin.data.quark.folder.fid, 'old');
    assert.equal(state.plugin.cloud, undefined);
    assert.equal(state.plugin.engine.cloudEnabled, false);
    assert.match(state.plugin.engine.cloudOwnershipError, /未能保存/);
    assert.ok(state.notices.some(text => text.includes('未能保存')));
  } finally { await state.close(); }
});

test('a Quark directory picker cannot bind a folder after its account changes', async () => {
  const state = await fixture();
  try {
    const secret = state.plugin.data.quark.secret;
    state.secrets.set(secret, JSON.stringify({ accessToken: 'a', refreshToken: 'r', userId: 'one', deviceId: 'd1' }));
    state.plugin.quark.list = async fid => fid === '0' ? [{ fid: 'old-folder', file_name: '原账号目录', dir: true, size: 0 }] : [];
    let setups = 0; state.plugin.setupCloud = async () => { setups++; };
    await state.plugin.openSettings('网盘连接');
    state.settingsRoot.querySelector('[aria-label="选择网盘目录"]').click(); await delay(10);
    const modal = state.modals.at(-1);
    modal.contentEl.querySelector('[aria-label="原账号目录"]').click(); await delay(10);
    state.secrets.set(secret, JSON.stringify({ accessToken: 'b', refreshToken: 'r2', userId: 'two', deviceId: 'd2' }));
    modal.contentEl.querySelector('[aria-label="使用此目录"]').click(); await delay(20);
    assert.equal(state.plugin.data.quark.folder, undefined);
    assert.equal(setups, 0);
    assert.ok(state.notices.some(text => text.includes('网盘连接已变化')));
  } finally { await state.close(); }
});


test('default routing presets preserve custom rules and disabled LFS preferences', async () => {
  const fresh = await fixture();
  const disabled = await fixture({}, { settings: { lfs: false } });
  const custom = [{ id: 'one', name: '自定义', pattern: '^视频/', sizeCondition: '>20,<100', channel: 'git', enabled: true }];
  const existing = await fixture({}, { settings: { storageRules: custom } });
  try {
    assert.equal(fresh.plugin.data.settings.storageRules.length, 7);
    assert.equal(fresh.plugin.data.settings.storageRules.find(rule => rule.id === 'text').sizeCondition, '(,50]');
    assert.equal(fresh.plugin.data.settings.storageRules[0].channel, 'ignore');
    assert.equal(disabled.plugin.data.settings.storageRules[0].enabled, true);
    assert.equal(existing.plugin.data.previousRegexRules[0].name, '自定义');
    assert.equal(existing.plugin.data.settings.autoSync, false);
    assert.equal(existing.plugin.data.settings.syncOnOpen, false);
    await fresh.plugin.openSettings('文件与附件');
    fresh.settingsRoot.querySelector('[aria-label="添加规则"]').click(); await delay(10);
    const modal = fresh.modals.at(-1);
    assert.match(fresh.settingsRoot.textContent, /Glob 匹配说明/);
    assert.match(fresh.settingsRoot.textContent, /不区分大小写/);
    assert.match(fresh.settingsRoot.textContent, /第一条同时满足路径和大小条件/);
    assert.ok([...fresh.settingsRoot.querySelectorAll('.eg-rule-help code')].some(item => item.textContent === '**/*.{mp3,mp4}'));
    assert.equal(modal.contentEl.querySelectorAll('.setting-item').length, 4);
    assert.equal(modal.contentEl.querySelector('input').value, '新规则');
    assert.equal(modal.contentEl.querySelector('[aria-label="存入位置"]').options.length, 5);
    const pattern = modal.contentEl.querySelector('[aria-label="匹配规则"]');
    pattern.value = '**/*.mp4'; pattern.dispatchEvent(new fresh.window.Event('input'));
    modal.contentEl.querySelector('[aria-label="添加匹配行"]').click(); await delay(10);
    assert.ok(pattern.value.endsWith('\n'));
    const size = modal.contentEl.querySelector('[aria-label="大小条件"]');
    size.value = '(20,100)'; size.dispatchEvent(new fresh.window.Event('input'));
    modal.contentEl.querySelector('[aria-label="保存规则"]').click(); await delay(20);
    fresh.modals.at(-1).contentEl.querySelector('[aria-label="仓库共享"]').click(); await delay(30);
    const rules = fresh.plugin.data.settings.storageRules;
    assert.equal(rules[3].sizeCondition, '(20,100)');
    assert.equal(routeFile('movie.mp4', 40 * 1048576, compileRules(rules)).id, rules[3].id);
    assert.equal(routeFile('.hidden/movie.mp4', 40 * 1048576, compileRules(rules)).channel, 'ignore');
  } finally { await fresh.close(); await disabled.close(); await existing.close(); }
});

test('only unchanged prior default rules migrate to size-based routing', async () => {
  const old = legacyPresetRules();
  const original = await fixture({}, { settingsVersion: 6, settings: { storageRules: old } });
  const sizeDefault = await fixture({}, { settingsVersion: 7, settings: { storageRules: sizePresetRules() } });
  const split = await fixture({}, { settingsVersion: 9, settings: { storageRules: formerSplitTypePreset() } });
  const custom = old.map(rule => ({ ...rule })); custom[3].channel = 'manual';
  const modified = await fixture({}, { settingsVersion: 6, settings: { storageRules: custom } });
  try {
    assert.equal(original.plugin.data.settings.storageRules.find(rule => rule.id === 'git-large').sizeCondition, '(50,200]');
    assert.equal(split.plugin.data.settings.storageRules.length, 7);
    assert.equal(routeFile('unknown.custom', 200 * 1048576, compileRules(split.plugin.data.settings.storageRules)).channel, 'manual');
    assert.equal(routeFile('unknown.custom', 200 * 1048576 + 1, compileRules(split.plugin.data.settings.storageRules)).channel, 'ignore');
    assert.equal(sizeDefault.plugin.data.settings.storageRules.find(rule => rule.id === 'media').sizeCondition, '(,200]');
    assert.equal(modified.plugin.data.settings.storageRules.find(rule => rule.id === custom[3].id).channel, 'manual');
  } finally { await original.close(); await sizeDefault.close(); await split.close(); await modified.close(); }
});

test('upgrading regex rules saves a backup and pauses automatic sync', async () => {
  const old = [{ id: 'old', name: '私人规则', pattern: '^private/', channel: 'ignore', enabled: true }];
  const state = await fixture({}, { settingsVersion: 4, settings: { storageRules: old, autoSync: true, syncOnOpen: true } });
  try {
    assert.deepEqual(JSON.parse(JSON.stringify(state.plugin.data.previousRegexRules)), old);
    assert.equal(state.plugin.data.settings.autoSync, false);
    assert.equal(state.plugin.data.settings.syncOnOpen, false);
    assert.equal(state.plugin.data.settingsVersion, 9);
    assert.ok(state.plugin.data.settings.storageRules.some(rule => rule.pattern.includes('**/')));
    await state.plugin.openSettings('文件与附件');
    assert.match(state.settingsRoot.textContent, /旧正则规则已备份/);
  } finally { await state.close(); }
});


test('OneDrive range downloads count active requests and hold later requests during pause', async () => {
  const state = await fixture({ isMobile: true });
  const transfers = state.plugin.engine.transfers;
  try {
    let calls = 0;
    state.window.fetch = async (_url, { headers }) => {
      assert.equal(transfers.requests, 1);
      if (++calls === 1) transfers.pause();
      const range = headers.Range.slice('bytes='.length);
      return new Response(Uint8Array.of(calls), { status: 206, headers: { 'content-range': `bytes ${range}/2` } });
    };
    const request = state.plugin.makeOneDrive('folder', 'drive', () => {}).rangeRequest(2);
    const url = 'https://example.test/download';
    assert.equal((await request(url, 'GET', { Range: 'bytes=0-0' })).body[0], 1);
    assert.equal(transfers.requests, 0);
    const next = request(url, 'GET', { Range: 'bytes=1-1' });
    await delay(0);
    assert.equal(calls, 1);
    transfers.resume();
    assert.equal((await next).body[0], 2);
  } finally { await state.close(); }
});

test('OneDrive settings hide the app ID and keep credentials in secret storage', async () => {
  const state = await fixture();
  try {
    await state.plugin.openSettings('网盘连接');
    const provider = state.settingsRoot.querySelector('[aria-label="网盘平台"]');
    assert.equal(provider.querySelector('option[value="onedrive"]').disabled, false);
    assert.equal(provider.querySelector('option[value="onedrive"]').textContent, 'OneDrive');
    provider.value = 'onedrive'; provider.dispatchEvent(new state.window.Event('change')); await delay(20);
    const clientId = state.plugin.data.onedrive.clientId;
    assert.equal(state.settingsRoot.querySelector('[aria-label="OneDrive Client ID"]'), null);
    assert.match(state.settingsRoot.textContent, /按自动同步设置同步 OneDrive/);
    state.plugin.onedrive.begin = async () => ({ userCode: 'ABCD-EFGH', verificationUri: 'https://microsoft.com/devicelogin' });
    state.plugin.onedrive.finish = async (_login, signal) => {
      signal.throwIfAborted();
      state.secrets.set(state.plugin.data.onedrive.secret, JSON.stringify({ clientId, accessToken: 'one-access', refreshToken: 'one-refresh', driveId: 'drive', accountName: 'Test account' }));
    };
    state.settingsRoot.querySelector('[aria-label="登录 OneDrive"]').click(); await delay(30);
    assert.match(state.settingsRoot.textContent, /Test account/);
    state.settingsTab.updateStatus();
    assert.ok(state.settingsRoot.querySelector('[data-eg-cloud-provider]').disabled);
    assert.match(state.settingsRoot.textContent, /请先断开当前网盘，再连接其他网盘/);
    assert.equal(state.settingsRoot.querySelector('[aria-label="OneDrive Client ID"]'), null);
    assert.doesNotMatch(JSON.stringify(state.plugin.data), /one-access|one-refresh/);
    state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(30);
    assert.match(state.settingsRoot.textContent, /Not selected/);
    assert.match(state.settingsRoot.textContent, /Disconnect the current cloud drive before connecting another one/);
    state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(30);
    state.settingsRoot.querySelector('[aria-label="断开 OneDrive"]').click(); await delay(20);
    assert.equal(state.plugin.onedriveAuth, null);
    assert.ok(state.settingsRoot.querySelector('[aria-label="登录 OneDrive"]'));
    assert.equal(state.settingsRoot.querySelector('[data-eg-cloud-provider]').disabled, false);
  } finally { await state.close(); }
});

test('switching away from OneDrive cancels the outstanding request for a device code', async () => {
  const state = await fixture();
  try {
    await assert.rejects(state.plugin.loginOneDrive(), /选择 OneDrive/);
    state.plugin.data.cloudProvider = 'onedrive';
    await state.plugin.openSettings('网盘连接');
    let release;
    state.plugin.onedrive.begin = () => new Promise(resolve => { release = resolve; });
    let polls = 0;
    state.plugin.onedrive.finish = async () => { polls++; };
    const login = state.plugin.loginOneDrive();
    const select = state.settingsRoot.querySelector('[aria-label="网盘平台"]');
    select.value = 'dropbox'; select.dispatchEvent(new state.window.Event('change')); await delay(30);
    assert.equal(state.plugin.data.cloudProvider, 'dropbox');
    assert.equal(state.plugin.onedriveAbort.signal.aborted, true);
    release({ userCode: 'expired', verificationUri: 'https://microsoft.com/devicelogin' });
    await login;
    assert.equal(polls, 0);
    assert.equal(state.plugin.onedriveAuth, null);
  } finally { await state.close(); }
});

test('switching clouds closes an open OneDrive authorization and ignores its late result', async () => {
  const state = await fixture();
  try {
    state.plugin.data.cloudProvider = 'onedrive';
    await state.plugin.openSettings('网盘连接');
    state.plugin.onedrive.begin = async () => ({ userCode: 'TEST-CODE', verificationUri: 'https://microsoft.com/devicelogin' });
    let finish;
    state.plugin.onedrive.finish = () => new Promise(resolve => { finish = resolve; });
    const login = state.plugin.loginOneDrive();
    await delay(0);
    const modal = state.modals.at(-1);
    assert.equal(modal.modalEl.isConnected, true);
    const select = state.settingsRoot.querySelector('[aria-label="网盘平台"]');
    select.value = 'dropbox'; select.dispatchEvent(new state.window.Event('change')); await delay(20);
    finish(); await login;
    assert.equal(state.plugin.data.cloudProvider, 'dropbox');
    assert.equal(modal.modalEl.isConnected, false);
    assert.equal(state.plugin.onedriveAbort, undefined);
  } finally { await state.close(); }
});

test('unloading closes the active Dropbox authorization modal', async () => {
  const state = await fixture();
  try {
    state.plugin.data.cloudProvider = 'dropbox';
    await state.plugin.loginDropbox();
    const modal = state.modals.at(-1);
    assert.equal(modal.modalEl.isConnected, true);
    state.plugin.onunload();
    assert.equal(modal.modalEl.isConnected, false);
    assert.equal(state.plugin.dropboxAbort, undefined);
  } finally { await state.close(); }
});

test('a failed OneDrive authorization remains dismissible when the provider changes', async () => {
  const state = await fixture();
  try {
    state.plugin.data.cloudProvider = 'onedrive';
    await state.plugin.openSettings('网盘连接');
    state.plugin.onedrive.begin = async () => ({ userCode: 'TEST-CODE', verificationUri: 'https://microsoft.com/devicelogin' });
    state.plugin.onedrive.finish = async () => { throw new Error('Expired authorization'); };
    await state.plugin.loginOneDrive();
    const modal = state.modals.at(-1);
    assert.match(modal.contentEl.querySelector('[role="status"]').textContent, /Expired authorization/);
    state.plugin.cancelCloudLogin('onedrive');
    assert.equal(modal.modalEl.isConnected, false);
  } finally { await state.close(); }
});

test('OneDrive folder picker keeps choices per account and activates synchronization', async () => {
  const state = await fixture();
  try {
    state.plugin.engine.storage.json = async () => null;
    const connection = state.plugin.data.onedrive;
    connection.clientId = '12345678-1234-1234-1234-123456789abc';
    state.plugin.data.cloudProvider = 'onedrive';
    const auth = { clientId: connection.clientId, accessToken: 'access', refreshToken: 'refresh', expiresAt: Date.now() + 3600000, driveId: 'one', accountName: 'One' };
    state.secrets.set(connection.secret, JSON.stringify(auth));
    state.plugin.onedrive.listFolders = async id => id === 'root' ? [{ id: 'notes', name: '笔记' }] : [];
    await state.plugin.openSettings('网盘连接');
    assert.match(state.settingsRoot.textContent, /按自动同步设置同步 OneDrive/);
    assert.equal(state.settingsRoot.querySelector('[aria-label="连接夸克"]'), null);
    assert.doesNotMatch(state.settingsRoot.textContent, /试传.*OneDrive/);
    state.settingsRoot.querySelector('[aria-label="选择 OneDrive 目录"]').click(); await delay(20);
    const modal = state.modals.at(-1);
    modal.contentEl.querySelector('[aria-label="笔记"]').click(); await delay(20);
    modal.contentEl.querySelector('[aria-label="使用此目录"]').click(); await delay(30);
    assert.equal(connection.accountFolders[0].driveId, 'one');
    assert.equal(connection.accountFolders[0].id, 'notes');
    assert.equal(state.plugin.engine.cloudEnabled, true);
    assert.ok(state.plugin.cloud);
    const selectedCloud = state.plugin.cloud;
    connection.accountFolders[0].id = 'other';
    assert.throws(() => selectedCloud.drive.assertConnection(), /连接已变化/);
    connection.accountFolders[0].id = 'notes';
    assert.match(state.settingsRoot.textContent, /笔记/);
    state.secrets.set(connection.secret, JSON.stringify({ ...auth, driveId: 'two', accountName: 'Two' }));
    await state.settingsTab.render();
    assert.match(state.settingsRoot.textContent, /尚未选择/);
    state.secrets.set(connection.secret, JSON.stringify(auth));
    await state.settingsTab.render(); assert.match(state.settingsRoot.textContent, /笔记/);
    assert.doesNotMatch(JSON.stringify(state.plugin.data), /access|refresh/);
  } finally { await state.close(); }
});

test('OneDrive folder selection rolls back when the provider changes during save', async () => {
  const state = await fixture();
  try {
    const plugin = state.plugin, connection = plugin.data.onedrive;
    connection.clientId = '12345678-1234-1234-1234-123456789abc';
    plugin.data.cloudProvider = 'onedrive';
    state.secrets.set(connection.secret, JSON.stringify({ clientId: connection.clientId, accessToken: 'access', refreshToken: 'refresh', expiresAt: Date.now() + 3600000, driveId: 'one', accountName: 'One' }));
    plugin.onedrive.listFolders = async () => [];
    await plugin.openSettings('网盘连接');
    state.settingsRoot.querySelector('[aria-label="选择 OneDrive 目录"]').click(); await delay(20);
    let resume;
    const persist = plugin.persist.bind(plugin);
    plugin.persist = async () => {
      plugin.persist = persist;
      await new Promise(resolve => { resume = resolve; });
      await persist();
    };
    state.modals.at(-1).contentEl.querySelector('[aria-label="使用此目录"]').click(); await delay(10);
    assert.equal(connection.accountFolders[0].id, 'root');
    plugin.data.cloudProvider = 'dropbox';
    resume(); await delay(30);
    assert.equal(connection.accountFolders, undefined);
    assert.equal(plugin.data.cloudProvider, 'dropbox');
  } finally { await state.close(); }
});

test('OneDrive folder picker filters rows and shows the current path', async () => {
  const state = await fixture();
  try {
    const connection = state.plugin.data.onedrive;
    connection.clientId = '12345678-1234-1234-1234-123456789abc'; state.plugin.data.cloudProvider = 'onedrive';
    state.secrets.set(connection.secret, JSON.stringify({ clientId: connection.clientId, accessToken: 'access', refreshToken: 'refresh', expiresAt: Date.now() + 3600000, driveId: 'one', accountName: 'One' }));
    state.plugin.onedrive.listFolders = async id => id === 'root' ? [
      ...Array.from({ length: 1000 }, (_, i) => ({ id: String(i), name: 'A' + i })), { id: 'notes', name: 'ZZZ笔记' },
      { id: 'accent', name: 'Cafe\u0301' },
    ] : [];
    await state.plugin.openSettings('网盘连接'); state.settingsRoot.querySelector('[aria-label="选择 OneDrive 目录"]').click(); await delay(30);
    const modal = state.modals.at(-1); const filter = modal.contentEl.querySelector('[aria-label="筛选文件夹"]');
    const rows = () => modal.contentEl.querySelectorAll('.eg-folder-row');
    assert.equal(rows().length, 20);
    modal.contentEl.querySelector('[aria-label="显示更多文件夹"]').click();
    assert.equal(rows().length, 40);
    assert.ok(!modal.contentEl.querySelector('[aria-label="ZZZ笔记"]'));
    filter.value = 'CAFÉ'; filter.dispatchEvent(new state.window.Event('input'));
    assert.equal(rows().length, 1);
    assert.equal(rows()[0].getAttribute('aria-label'), 'Cafe\u0301');
    filter.value = 'ZZZ笔记'; filter.dispatchEvent(new state.window.Event('input'));
    const target = modal.contentEl.querySelector('[role="group"][aria-label="子文件夹"] button[aria-label="ZZZ笔记"]');
    assert.ok(target);
    assert.equal(target.getAttribute('role'), null);
    assert.equal(target.tabIndex, 0);
    assert.equal(rows().length, 1);
    assert.equal(modal.contentEl.querySelector('[aria-label="ZZZ笔记"]').hidden, false);
    modal.contentEl.querySelector('[aria-label="ZZZ笔记"]').click(); await delay(30);
    assert.match(modal.contentEl.querySelector('.eg-folder-path').textContent, /网盘根目录 \/ ZZZ笔记/);
    assert.ok(modal.contentEl.querySelector('[aria-label="上一级"]'));
  } finally { await state.close(); }
});

test('English folder picker preserves user folder names that resemble interface labels', async () => {
  const state = await fixture();
  try {
    state.plugin.engine.storage.json = async () => null;
    const connection = state.plugin.data.onedrive;
    connection.clientId = '12345678-1234-1234-1234-123456789abc';
    state.plugin.data.cloudProvider = 'onedrive';
    state.secrets.set(connection.secret, JSON.stringify({ clientId: connection.clientId, accessToken: 'access', refreshToken: 'refresh', expiresAt: Date.now() + 3600000, driveId: 'one', accountName: 'One' }));
    state.plugin.onedrive.listFolders = async id => id === 'root' ? [{ id: 'pictures', name: '图片' }] : [];
    await state.plugin.openSettings('网盘连接');
    state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(30);
    state.settingsRoot.querySelector('[aria-label="Choose OneDrive folder"]').click(); await delay(20);
    const modal = state.modals.at(-1);
    assert.match(modal.contentEl.textContent, /Cloud drive root/);
    assert.ok(modal.contentEl.querySelector('[aria-label="图片"]'));
    assert.equal(modal.contentEl.querySelector('[aria-label="Images"]'), null);
    modal.contentEl.querySelector('[aria-label="图片"]').click(); await delay(20);
    modal.contentEl.querySelector('[aria-label="Use this folder"]').click(); await delay(20);
    assert.equal(connection.accountFolders[0].id, 'pictures');
    assert.equal(connection.accountFolders[0].name, '图片');
  } finally { await state.close(); }
});

test('OneDrive folder picker discards results after switching accounts', async () => {
  const state = await fixture();
  try {
    const connection = state.plugin.data.onedrive;
    connection.clientId = '12345678-1234-1234-1234-123456789abc';
    state.plugin.data.cloudProvider = 'onedrive';
    const auth = { clientId: connection.clientId, accessToken: 'access', refreshToken: 'refresh', expiresAt: Date.now() + 3600000, driveId: 'one', accountName: 'One' };
    state.secrets.set(connection.secret, JSON.stringify(auth));
    let release; const gate = new Promise(resolve => { release = resolve; });
    state.plugin.onedrive.listFolders = async () => { await gate; return [{ id: 'stale', name: '旧目录' }]; };
    await state.plugin.openSettings('网盘连接');
    state.settingsRoot.querySelector('[aria-label="选择 OneDrive 目录"]').click(); await delay(10);
    const modal = state.modals.at(-1);
    state.secrets.set(connection.secret, JSON.stringify({ ...auth, driveId: 'two', accountName: 'Two' }));
    release(); await delay(20);
    assert.match(modal.contentEl.textContent, /连接或目录已变化/);
    assert.equal(modal.contentEl.querySelector('[aria-label="旧目录"]'), null);
    assert.equal(connection.accountFolders, undefined);
  } finally { await state.close(); }
});

test('OneDrive folder picker creates a folder and refreshes the current directory', async () => {
  const state = await fixture();
  try {
    const connection = state.plugin.data.onedrive;
    connection.clientId = '12345678-1234-1234-1234-123456789abc'; state.plugin.data.cloudProvider = 'onedrive';
    state.secrets.set(connection.secret, JSON.stringify({ clientId: connection.clientId, accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3600000, driveId: 'one', accountName: 'One' }));
    const folders = []; state.plugin.onedrive.listFolders = async () => folders.slice();
    state.plugin.onedrive.createFolder = async (parent, name) => { assert.equal(parent, 'root'); folders.push({ id: 'new', name }); };
    await state.plugin.openSettings('网盘连接'); state.settingsRoot.querySelector('[aria-label="选择 OneDrive 目录"]').click(); await delay(20);
    const modal = state.modals.at(-1); const input = modal.contentEl.querySelector('[aria-label="OneDrive 新文件夹名称"]');
    input.value = '我的同步'; input.dispatchEvent(new state.window.Event('input'));
    const create = modal.contentEl.querySelector('[aria-label="创建文件夹"]');
    assert.equal(create.parentElement, input.parentElement);
    input.dispatchEvent(new state.window.KeyboardEvent('keydown', { key: 'Enter', isComposing: true }));
    await delay(0);
    assert.equal(folders.length, 0);
    input.dispatchEvent(new state.window.KeyboardEvent('keydown', { key: 'Enter' }));
    await delay(20);
    assert.ok(modal.contentEl.querySelector('[aria-label="我的同步"]'));
  } finally { await state.close(); }
});


test('disconnect during OneDrive credential storage cannot restore the connection', async () => {
  const state = await fixture();
  try {
    const clientId = '12345678-1234-1234-1234-123456789abc'; state.plugin.data.onedrive.clientId = clientId;
    const controller = new AbortController(); state.plugin.onedriveAbort = controller;
    const encode = value => new TextEncoder().encode(JSON.stringify(value)).buffer;
    state.setRequestHandler(async options => ({ status: 200, headers: {}, arrayBuffer: encode(options.url.includes('graph.microsoft.com')
      ? { id: 'drive' } : { access_token: 'late-access', refresh_token: 'late-refresh', expires_in: 3600 }) }));
    let release; let began; const started = new Promise(resolve => { began = resolve; });
    const wait = new Promise(resolve => { release = resolve; });
    const original = state.app.secretStorage.setSecret;
    state.app.secretStorage.setSecret = async (key, value) => {
      if (value.includes('late-access')) { began(); await wait; }
      return original(key, value);
    };
    const login = { clientId, deviceCode: 'device', interval: 0, expiresAt: Date.now() + 10000 };
    const finishing = state.plugin.onedrive.finish(login, controller.signal);
    await started;
    const disconnect = state.plugin.disconnectOneDrive(); release();
    await assert.rejects(finishing); await disconnect;
    assert.equal(state.plugin.onedriveAuth, null);
  } finally { await state.close(); }
});

test('changing the OneDrive application ID during credential storage rolls back the login', async () => {
  const state = await fixture();
  try {
    const clientId = '12345678-1234-1234-1234-123456789abc'; state.plugin.data.onedrive.clientId = clientId;
    const encode = value => new TextEncoder().encode(JSON.stringify(value)).buffer;
    state.setRequestHandler(async options => ({ status: 200, headers: {}, arrayBuffer: encode(options.url.includes('graph.microsoft.com')
      ? { id: 'drive' } : { access_token: 'late-access', refresh_token: 'late-refresh', expires_in: 3600 }) }));
    let release; let began; const started = new Promise(resolve => { began = resolve; });
    const wait = new Promise(resolve => { release = resolve; });
    const original = state.app.secretStorage.setSecret;
    state.app.secretStorage.setSecret = async (key, value) => {
      if (value.includes('late-access')) { began(); await wait; }
      return original(key, value);
    };
    const login = { clientId, deviceCode: 'device', interval: 0, expiresAt: Date.now() + 10000 };
    const finishing = state.plugin.onedrive.finish(login, new AbortController().signal);
    await started;
    state.plugin.data.onedrive.clientId = '87654321-1234-1234-1234-123456789abc';
    release();
    await assert.rejects(finishing, /应用配置已变化/);
    assert.equal(state.secrets.get(state.plugin.data.onedrive.secret), '');
  } finally { await state.close(); }
});

test('disconnect during OneDrive token refresh leaves no saved credentials', async () => {
  const state = await fixture();
  try {
    const clientId = '12345678-1234-1234-1234-123456789abc'; state.plugin.data.onedrive.clientId = clientId;
    const key = state.plugin.data.onedrive.secret;
    state.secrets.set(key, JSON.stringify({ clientId, accessToken: 'old', refreshToken: 'refresh', expiresAt: 0, driveId: 'drive', accountName: 'Test' }));
    const encode = value => new TextEncoder().encode(JSON.stringify(value)).buffer;
    state.setRequestHandler(async options => ({ status: 200, headers: {}, arrayBuffer: encode(options.url.includes('graph.microsoft.com')
      ? { id: 'drive' } : { access_token: 'refreshed', refresh_token: 'next', expires_in: 3600 }) }));
    let release; let began; const started = new Promise(resolve => { began = resolve; });
    const wait = new Promise(resolve => { release = resolve; });
    const original = state.app.secretStorage.setSecret;
    state.app.secretStorage.setSecret = async (secret, value) => {
      if (value.includes('refreshed')) { began(); await wait; }
      return original(secret, value);
    };
    const checking = state.plugin.onedrive.checkConnection();
    await started;
    const disconnect = state.plugin.disconnectOneDrive(); release();
    await assert.rejects(checking, /连接已变化/); await disconnect;
    assert.equal(state.plugin.onedriveAuth, null);
  } finally { await state.close(); }
});

test('transfer page contains cloud chunking and distinguishes LFS verification', async () => {
  const state = await fixture();
  try {
    await state.view.showPage('传输');
    const options = [...state.view.contentEl.querySelectorAll('details')].find(item => item.querySelector('summary')?.textContent === '传输与校验');
    assert.equal(options, undefined);
    await state.plugin.openSettings('文件与附件');
    assert.equal(state.settingsRoot.querySelector('[data-eg-settings-section="高级选项"]'), null);
  } finally { await state.close(); }
});

test('sync settings manage exact manual exclusions lazily and preserve other ignore patterns', async () => {
  const state = await fixture();
  try {
    const p = state.plugin;
    let scans = 0;
    p.engine.exclusionPreview = p.engine.routingPreview = async () => { scans++; return []; };
    p.engine.invalidateFile = state.realEngine.invalidateFile.bind(state.realEngine);
    const original = '*.tmp\n/keep/**\n!/keep/file.bin\n# retained\n';
    p.data.settings.exclude = original;
    await p.setManualPathIgnored(' 草稿 [1].bin', true);
    for (let i = 0; i < 20; i++) await p.setManualPathIgnored('dir/' + i + '.bin', true);
    const before = p.data.settings.exclude;
    await p.openSettings('文件与附件');
    const group = state.settingsRoot.querySelector('[data-eg-manual-exclusions]');
    assert.ok(group);
    assert.equal(group.querySelectorAll('button').length, 0);
    group.open = true;
    group.dispatchEvent(new state.window.Event('toggle'));
    await delay(5);
    const remove = () => group.querySelectorAll('[aria-label="取消本机忽略"]');
    assert.equal(remove().length, 20);
    assert.ok(group.textContent.includes(' 草稿 [1].bin'));
    group.querySelector('[aria-label="显示更多文件"]').click(); await delay(5);
    assert.equal(remove().length, 21);
    remove()[0].click(); await delay(5);
    const confirm = () => state.modals.at(-1).contentEl.querySelector('[aria-label="确认移除"]');
    assert.equal(p.data.settings.exclude, before);
    p.currentSync = Promise.resolve();
    confirm().click(); await delay(5);
    assert.equal(p.data.settings.exclude, before);
    p.currentSync = undefined;
    state.modals.at(-1).close();
    remove()[0].click(); await delay(5);
    p.persist = async () => { throw new Error('disk full'); };
    confirm().click(); await delay(5);
    assert.equal(p.data.settings.exclude, before);
    p.persist = async () => {};
    confirm().click(); await delay(5);
    assert.ok(p.data.settings.exclude.startsWith(original));
    assert.doesNotMatch(p.data.settings.exclude, /草稿/);
    assert.equal(remove().length, 20);
    assert.equal(scans, 0);
  } finally { await state.close(); }
});

test('manual transfer rows confirm ignore before a destination has been selected', async () => {
  const state = await fixture();
  try {
    const { realEngine } = state;
    const files = memoryAdapter(realEngine.storage.adapter);
    files.set('manual.bin', new TextEncoder().encode('manual upload'));
    state.plugin.engine.routingPreview = realEngine.routingPreview.bind(realEngine);
    state.plugin.engine.invalidateFile = realEngine.invalidateFile.bind(realEngine);
    assert.deepEqual(Array.from(await state.plugin.ignoredUploadFiles(['manual.bin']), file => file.path), ['manual.bin']);
    await state.view.showPage('传输');
    const pending = state.view.contentEl.querySelector('.eg-pending-uploads');
    pending.open = true;
    pending.dispatchEvent(new state.window.Event('toggle')); await delay(25);
    assert.ok(pending.querySelector('[aria-label="上传"]'));
    pending.querySelector('[aria-label="忽略"]').click(); await delay(25);
    assert.doesNotMatch(state.plugin.data.settings.exclude, /manual\.bin/);
    state.modals.at(-1).contentEl.querySelector('[aria-label="取消"]').click();
    assert.match(pending.textContent, /manual\.bin/);
    pending.querySelector('[aria-label="忽略"]').click(); await delay(25);
    state.modals.at(-1).contentEl.querySelector('[aria-label="确认忽略"]').click(); await delay(25);
    assert.match(state.plugin.data.settings.exclude, /\/manual\.bin/);
    assert.doesNotMatch(pending.textContent, /manual\.bin/);
    assert.match(pending.textContent, /没有待上传的手动文件/);
    assert.equal((await state.plugin.ignoredUploadFiles(['manual.bin'])).length, 0);
    assert.equal(await realEngine.storage.text('manual.bin'), 'manual upload');
    await state.plugin.openSettings('文件与附件');
    const group = state.settingsRoot.querySelector('[data-eg-manual-exclusions]');
    group.open = true;
    group.dispatchEvent(new state.window.Event('toggle')); await delay(5);
    group.querySelector('[aria-label="取消本机忽略"]').click(); await delay(5);
    state.modals.at(-1).contentEl.querySelector('[aria-label="确认移除"]').click(); await delay(25);
    assert.match(pending.textContent, /manual\.bin/);
    assert.equal(await realEngine.storage.text('manual.bin'), 'manual upload');
  } finally { await state.close(); }
});

test('ignoring a row before choosing a destination keeps the next manual page intact', async () => {
  const state = await fixture();
  try {
    const { realEngine } = state;
    const files = memoryAdapter(realEngine.storage.adapter);
    for (let i = 0; i < 21; i++) files.set(`manual-${String(i).padStart(2, '0')}.bin`, new Uint8Array(10));
    state.plugin.engine.routingPreview = realEngine.routingPreview.bind(realEngine);
    state.plugin.engine.invalidateFile = realEngine.invalidateFile.bind(realEngine);
    await state.view.showPage('传输');
    const pending = state.view.contentEl.querySelector('.eg-pending-uploads');
    pending.open = true;
    pending.dispatchEvent(new state.window.Event('toggle')); await delay(25);
    assert.equal(pending.querySelectorAll('[aria-label="忽略"]').length, 20);
    pending.querySelector('[aria-label="忽略"]').click();
    state.modals.at(-1).contentEl.querySelector('[aria-label="确认忽略"]').click(); await delay(25);
    pending.querySelector('[aria-label="更多"]').click(); await delay(5);
    assert.doesNotMatch(pending.textContent, /manual-00\.bin/);
    assert.match(pending.textContent, /manual-20\.bin/);
    assert.equal(pending.querySelectorAll('[aria-label="忽略"]').length, 20);
    assert.equal(pending.querySelector('[aria-label="更多"]'), null);
  } finally { await state.close(); }
});

test('pending uploads wait for a click and use the selected destination', async () => {
  const state = await fixture({ isMobile: true, isPhone: true });
  try {
    state.plugin.engine.cloudOwned = new Set();
    state.plugin.engine.routingPreview = async options => {
      assert.equal(options.manualOnly, true);
      return [
      { path: 'video.mp4', channel: 'manual', size: 10, mtime: 1 },
      { path: 'photo.png', channel: 'manual', size: 20, mtime: 1 },
      ];
    };
    const calls = [];
    state.plugin.uploadDestination = target => target === 'onedrive' ? 'OneDrive / test' : '';
    state.plugin.uploadPending = async (target, paths) => {
      calls.push([target, paths]);
      state.plugin.manualUploads.set(JSON.stringify([state.plugin.manualUploadConnection(target), 'video.mp4']), { size: 10, mtime: 1 });
    };
    await state.view.showPage('传输');
    const body = state.view.contentEl;
    assert.match(body.querySelector('.eg-pending-uploads').textContent, /手动传输/);
    assert.doesNotMatch(body.querySelector('.eg-pending-uploads').textContent, /video\.mp4/);
    const destination = body.querySelector('[aria-label="上传目标"]');
    destination.value = 'onedrive';
    destination.dispatchEvent(new state.window.Event('change')); await delay(30);
    assert.match(body.querySelector('.eg-pending-uploads').textContent, /video\.mp4/);
    const all = body.querySelector('[aria-label="全选未上传文件"]');
    const choices = body.querySelectorAll('.eg-upload-choices input');
    assert.equal(choices.length, 2);
    assert.equal(body.querySelector('[aria-label="开始上传"]').disabled, true);
    all.click();
    assert.ok([...choices].every(choice => choice.checked));
    choices[1].click();
    assert.equal(all.indeterminate, true);
    assert.deepEqual(calls, []);
    body.querySelector('[aria-label="开始上传"]').click();
    await delay(20);
    assert.deepEqual(calls, [['onedrive', ['video.mp4']]]);
    assert.doesNotMatch(body.querySelector('.eg-pending-uploads').textContent, /video\.mp4/);
    assert.match(body.querySelector('.eg-pending-uploads').textContent, /photo\.png/);
    assert.equal(body.querySelector('[aria-label="上传目标"]'), destination);
    assert.equal(destination.value, 'onedrive');
    assert.equal(destination.disabled, false);
  } finally { await state.close(); }
});

test('manual Dropbox upload stops before creating a drive when its folder changes during validation', async () => {
  const state = await fixture();
  try {
    const plugin = state.plugin;
    Object.defineProperty(plugin, 'dropboxAuth', { get: () => ({ accountId: 'a', appKey: 'test' }) });
    plugin.data.dropboxFolders = [{ accountId: 'a', path: '/first', name: 'notes' }];
    plugin.ignoredUploadFiles = async () => {
      plugin.data.dropboxFolders = [{ accountId: 'a', path: '/second', name: 'notes' }];
      return [{ path: 'sample.bin', size: 3, mtime: 1 }];
    };
    plugin.makeDropbox = () => { throw Error('opened changed destination'); };
    await assert.rejects(plugin.uploadPending('dropbox', ['sample.bin']), /上传目录已变化/);
    assert.equal(plugin.manualUploads.size, 0);
  } finally { await state.close(); }
});

test('finishing a manual Dropbox upload after a folder switch leaves the replacement folder pending', async () => {
  const state = await fixture();
  try {
    const plugin = state.plugin;
    Object.defineProperty(plugin, 'dropboxAuth', { get: () => ({ accountId: 'a', appKey: 'test' }) });
    plugin.data.dropboxFolders = [{ accountId: 'a', path: '/first', name: 'notes' }];
    plugin.ignoredUploadFiles = async () => [{ path: 'sample.bin', size: 4, mtime: 1 }];
    plugin.engine.transfers = {
      wait: async () => {}, concurrency: 1,
      parallel: async (paths, run) => { for (const path of paths) await run(path); },
      run: async (_dest, _path, _size, run) => run(async () => {}),
    };
    let sent;
    plugin.makeDropbox = folder => ({ uploadFile: async (path, file) => {
      sent = [folder, path, file.size];
      plugin.data.dropboxFolders = [{ accountId: 'a', path: '/second', name: 'notes' }];
    } });
    await assert.rejects(plugin.uploadPending('dropbox', ['sample.bin']), /上传目录已变化/);
    assert.equal(sent[0], '/first');
    assert.match(sent[1], /^manual\/[a-f0-9]{64}\/sample\.bin$/);
    assert.equal(sent[2], 4);
    assert.equal(plugin.manualUploads.size, 0);
  } finally { await state.close(); }
});

test('manual uploads reuse a content version and place changed contents at a different remote path', async () => {
  const state = await fixture();
  try {
    const plugin = state.plugin;
    Object.defineProperty(plugin, 'dropboxAuth', { get: () => ({ accountId: 'a', appKey: 'test' }) });
    plugin.data.dropboxFolders = [{ accountId: 'a', path: '/first', name: 'notes' }];
    plugin.ignoredUploadFiles = async () => [{ path: 'sample.bin', size: 4, mtime: 1 }];
    plugin.engine.transfers = { wait: async () => {}, concurrency: 1,
      parallel: async (paths, run) => { for (const path of paths) await run(path); },
      run: async (_dest, _path, _size, run) => run(async () => {}) };
    let content = 'one\n';
    plugin.engine.storage.read = async () => new TextEncoder().encode(content);
    const destinations = [];
    plugin.makeDropbox = () => ({ uploadFile: async path => { destinations.push(path); } });
    await plugin.uploadPending('dropbox', ['sample.bin']);
    await plugin.uploadPending('dropbox', ['sample.bin']);
    content = 'two\n';
    await plugin.uploadPending('dropbox', ['sample.bin']);
    assert.equal(destinations[0], destinations[1]);
    assert.notEqual(destinations[0], destinations[2]);
    assert.ok(destinations.every(path => /^manual\/[a-f0-9]{64}\/sample\.bin$/.test(path)));
  } finally { await state.close(); }
});

test('obsolete manual scans are cancelled and cannot replace the reopened list with an error', async () => {
  const state = await fixture();
  try {
    const scans = [];
    state.plugin.ignoredUploadFiles = (_paths, signal) => new Promise((resolve, reject) => scans.push({ signal, resolve, reject }));
    await state.view.showPage('传输');
    const panel = state.view.contentEl.querySelector('.eg-pending-uploads');
    const toggle = open => {
      panel.open = open;
      panel.dispatchEvent(new state.window.Event('toggle'));
    };
    toggle(true);
    const old = scans.at(-1);
    toggle(false);
    toggle(true);
    await delay(10);
    assert.equal(old.signal.aborted, true);
    scans.at(-1).resolve([{ path: 'current.bin' }]);
    await delay(10);
    old.reject(new Error('obsolete scan failed'));
    await delay(10);
    assert.match(panel.textContent, /current\.bin/);
    assert.doesNotMatch(panel.textContent, /obsolete scan failed/);
  } finally { await state.close(); }
});

test('manual upload list requires a refresh when the destination changes during record loading', async () => {
  const state = await fixture();
  try {
    const plugin = state.plugin;
    let folder = '/first';
    plugin.uploadDestination = () => 'Dropbox ' + folder;
    plugin.manualUploadConnection = () => folder;
    plugin.ignoredUploadFiles = async () => [{ path: 'manual.bin', size: 5, mtime: 1 }];
    let finish;
    let begin;
    const reading = new Promise(resolve => { begin = resolve; });
    plugin.engine.transfers.list = async mode => mode === 'saved' ? new Promise(resolve => {
      finish = resolve;
      begin();
    }) : [];
    await state.view.showPage('传输');
    const panel = state.view.contentEl.querySelector('.eg-pending-uploads');
    const selector = panel.querySelector('select');
    selector.value = 'dropbox';
    selector.dispatchEvent(new state.window.Event('change'));
    await reading;
    folder = '/second';
    finish([]);
    await delay(10);
    assert.match(panel.textContent, /上传目录已变化/);
    assert.equal(panel.querySelector('[aria-label="开始上传"]'), null);
    plugin.engine.transfers.list = async () => [];
    panel.querySelector('[aria-label="重试"]').click();
    await delay(10);
    assert.match(panel.textContent, /Dropbox \/second/);
    assert.match(panel.textContent, /manual\.bin/);
  } finally { await state.close(); }
});

test('saved manual upload records hide matching files and allow explicit reupload', async () => {
  const state = await fixture();
  try {
    const plugin = state.plugin;
    plugin.uploadDestination = () => 'OneDrive / test';
    plugin.ignoredUploadFiles = async () => [{ path: 'done.pdf', size: 5, mtime: 1 }, { path: 'changed.pdf', size: 5, mtime: 2 },
      { path: 'other-folder.pdf', size: 5, mtime: 1 }];
    const connectionId = plugin.manualUploadConnectionId(plugin.manualUploadConnection('onedrive'));
    const otherFolderId = plugin.manualUploadConnectionId('different OneDrive directory');
    const saved = { size: 5, status: '完成', manual: true, manualSourceMtime: 1 };
    plugin.engine.transfers.list = async () => [
      { ...saved, path: 'other-folder.pdf', connectionId: otherFolderId },
      { ...saved, path: 'changed.pdf', connectionId },
      { ...saved, path: 'done.pdf', connectionId },
      { ...saved, path: 'done.pdf', connectionId, manualSourceMtime: 0 },
    ];
    assert.equal(plugin.manualUploads.size, 0);
    await state.view.showPage('传输');
    const panel = state.view.contentEl.querySelector('.eg-pending-uploads');
    const selector = panel.querySelector('select'); selector.value = 'onedrive'; selector.dispatchEvent(new state.window.Event('change'));
    await delay(20);
    assert.doesNotMatch(panel.textContent, /done\.pdf/);
    assert.match(panel.textContent, /changed\.pdf/);
    assert.match(panel.textContent, /other-folder\.pdf/);
    panel.querySelector('[aria-label="显示已上传文件"]').click(); await delay(10);
    assert.match(panel.textContent, /done\.pdf/);
  } finally { await state.close(); }
});

test('manual transfers mount twenty choices at a time and select across all pages', async () => {
  const state = await fixture();
  try {
    const files = Array.from({ length: 1000 }, (_, i) => ({ path: 'attachment-' + i, size: 10, mtime: 1 }));
    state.plugin.ignoredUploadFiles = async () => files;
    state.plugin.uploadDestination = () => 'OneDrive / test';
    let uploaded;
    state.plugin.uploadPending = async (_, paths) => { uploaded = paths; };
    await state.view.showPage('传输');
    const root = state.view.contentEl.querySelector('.eg-pending-uploads');
    const target = root.querySelector('select');
    target.value = 'onedrive'; target.dispatchEvent(new state.window.Event('change')); await delay(10);
    const choices = () => [...root.querySelectorAll('.eg-upload-choices input')];
    assert.equal(choices().length, 20);
    root.querySelector('[aria-label="全选未上传文件"]').click();
    root.querySelector('[aria-label="更多"]').click(); await delay(5);
    assert.equal(choices().length, 40);
    assert.ok(choices().every(item => item.checked));
    choices()[20].click();
    root.querySelector('[aria-label="开始上传"]').click(); await delay(20);
    assert.deepEqual(uploaded, files.filter((_, i) => i !== 20).map(file => file.path));
  } finally { await state.close(); }
});

test('a partial manual upload keeps only unfinished selections checked for retry', async () => {
  const state = await fixture();
  try {
    const plugin = state.plugin;
    const files = Array.from({ length: 23 }, (_, i) => ({ path: `sample-${i}.bin`, size: 10, mtime: 1 }));
    const batches = [];
    plugin.ignoredUploadFiles = async () => files;
    plugin.uploadDestination = () => 'OneDrive / test';
    plugin.uploadPending = async (_target, paths, connection, onUploaded) => {
      batches.push(paths);
      if (batches.length !== 1) return;
      plugin.manualUploads.set(JSON.stringify([connection, paths[0]]), { size: 10, mtime: 1 });
      onUploaded?.(paths[0]);
      throw new Error('some files failed');
    };
    await state.view.showPage('传输');
    const root = state.view.contentEl.querySelector('.eg-pending-uploads');
    const target = root.querySelector('select');
    target.value = 'onedrive'; target.dispatchEvent(new state.window.Event('change')); await delay(10);
    root.querySelector('[aria-label="全选未上传文件"]').click();
    root.querySelector('.eg-upload-choices input').click();
    root.querySelector('[aria-label="开始上传"]').click(); await delay(15);
    assert.match(root.textContent, /已上传 1 个文件，剩余 21 个待上传/);
    assert.equal(root.querySelector('.eg-upload-choices input').checked, false);
    const retry = root.querySelector('[aria-label="开始上传"]');
    assert.equal(retry.disabled, false);
    retry.click(); await delay(15);
    assert.deepEqual(batches[0], files.slice(1).map(file => file.path));
    assert.deepEqual(batches[1], files.slice(2).map(file => file.path));
  } finally { await state.close(); }
});

test('switching manual targets shares pending scans and clearing the target discards late results', async () => {
  const state = await fixture();
  try {
    let reads = 0, finish, signal;
    state.plugin.uploadDestination = target => target;
    state.plugin.ignoredUploadFiles = (_paths, activeSignal) => { reads++; signal = activeSignal; return new Promise(resolve => { finish = resolve; }); };
    await state.view.showPage('传输');
    const body = state.view.contentEl;
    const target = body.querySelector('[aria-label="上传目标"]');
    const choose = value => { target.value = value; target.dispatchEvent(new state.window.Event('change')); };
    choose('onedrive'); choose('dropbox'); choose('');
    assert.equal(signal.aborted, true);
    finish([{ path: 'late.mp4', size: 10, mtime: 1 }]); await delay(10);
    assert.equal(reads, 1);
    assert.doesNotMatch(body.querySelector('.eg-pending-uploads').textContent, /late\.mp4/);
    state.plugin.ignoredUploadFiles = async () => { throw Error('scan unavailable'); };
    choose('dropbox'); await delay(10);
    assert.match(body.querySelector('.eg-pending-uploads').textContent, /scan unavailable/);
    state.plugin.ignoredUploadFiles = (_paths, activeSignal) => { signal = activeSignal; return new Promise(resolve => { finish = resolve; }); };
    choose('onedrive');
    await state.view.showPage('同步');
    assert.equal(signal.aborted, true);
    const finishOld = finish;
    state.plugin.ignoredUploadFiles = async () => [{ path: 'fresh.bin', size: 8, mtime: 2 }];
    await state.view.showPage('传输');
    const currentTarget = body.querySelector('[aria-label="上传目标"]');
    currentTarget.value = 'dropbox';
    currentTarget.dispatchEvent(new state.window.Event('change'));
    await delay(10);
    finishOld([{ path: 'stale.bin', size: 8, mtime: 1 }]);
    await delay(10);
    const panel = body.querySelector('.eg-pending-uploads');
    assert.match(panel.textContent, /fresh\.bin/);
    assert.doesNotMatch(panel.textContent, /stale\.bin/);
  } finally { await state.close(); }
});

test('collapsing a selected manual destination cancels its scan and reopening starts a fresh one', async () => {
  const state = await fixture();
  try {
    const scans = [];
    state.plugin.uploadDestination = target => target;
    state.plugin.ignoredUploadFiles = (_paths, signal) => new Promise(resolve => scans.push({ signal, resolve }));
    await state.view.showPage('传输');
    const panel = state.view.contentEl.querySelector('.eg-pending-uploads');
    const target = panel.querySelector('select');
    target.value = 'dropbox';
    target.dispatchEvent(new state.window.Event('change'));
    panel.open = true;
    panel.dispatchEvent(new state.window.Event('toggle'));
    panel.open = false;
    panel.dispatchEvent(new state.window.Event('toggle'));
    assert.equal(scans[0].signal.aborted, true);
    panel.open = true;
    panel.dispatchEvent(new state.window.Event('toggle'));
    assert.equal(scans.length, 2);
    scans[1].resolve([{ path: 'current.bin', size: 2, mtime: 1 }]);
    scans[0].resolve([{ path: 'stale.bin', size: 2, mtime: 1 }]);
    await delay(10);
    assert.match(panel.textContent, /current\.bin/);
    assert.doesNotMatch(panel.textContent, /stale\.bin/);
  } finally { await state.close(); }
});

test('unavailable manual destinations explain the required setting without scanning the vault', async () => {
  const state = await fixture();
  try {
    let reads = 0;
    state.plugin.ignoredUploadFiles = async () => { reads++; return []; };
    state.plugin.uploadDestination = target => target === 'quark' ? 'Quark / notes' : '';
    state.plugin.quarkChunkSettings = () => ({ enabled: false });
    await state.view.showPage('传输');
    const panel = state.view.contentEl.querySelector('.eg-pending-uploads');
    const target = panel.querySelector('select');
    for (const [value, expected] of [['dropbox', /请先在设置中连接此目标/], ['quark', /夸克手动上传需要开启分片/]]) {
      target.value = value;
      target.dispatchEvent(new state.window.Event('change'));
      await delay(5);
      assert.match(panel.textContent, expected);
      assert.equal(reads, 0);
      assert.equal(panel.querySelectorAll('.eg-upload-choices input').length, 0);
    }
  } finally { await state.close(); }
});

test('the transfer page reports local sync phases without opening transfer history', async () => {
  const state = await fixture();
  try {
    const { engine } = state.plugin;
    let reads = 0;
    engine.transfers.list = async () => { reads++; return []; };
    engine.running = true;
    engine.status = '正在检查本地文件';
    await state.view.showPage('传输');
    const pane = state.view.contentEl;
    assert.match(pane.textContent, /正在检查本地文件 · 当前并发 0/);
    engine.status = '正在更新本机笔记';
    await state.view.refreshTransfers();
    assert.match(pane.textContent, /正在更新本机笔记 · 当前并发 0/);
    assert.equal(pane.querySelectorAll('.eg-transfer-item').length, 0);
    assert.equal(reads, 0);
  } finally { await state.close(); }
});

test('an attachment transfer outside synchronization updates the header and transfer phase', async () => {
  const state = await fixture();
  try {
    const { engine } = state.plugin;
    engine.transfers.storage.json = async () => null;
    engine.transfers.storage.atomicJson = async () => {};
    await state.view.showPage('传输');
    const pane = state.view.contentEl;
    const header = pane.querySelector('.eg-header-status');
    const idleHeader = header.textContent;
    let started, finish;
    const active = new Promise(resolve => { started = resolve; });
    const completion = new Promise(resolve => { finish = resolve; });
    const transfer = engine.transfers.run('Test drive', 'attachment.pdf', 5, async () => {
      started();
      await completion;
    }, { manual: true });
    try {
      await Promise.race([active, transfer]);
      await state.view.refreshTransfers();
      assert.equal(header.textContent, '正在传输');
      assert.match(pane.textContent, /正在传输 · 当前并发 0/);
      engine.transfers.pause();
      state.view.updateSyncControls();
      assert.equal(header.textContent, '已暂停');
    } finally {
      engine.transfers.resume();
      finish();
      await transfer;
    }
    await state.view.refreshTransfers();
    assert.equal(header.textContent, idleHeader);
    assert.match(pane.textContent, /空闲 · 当前并发 0/);
  } finally { await state.close(); }
});

test('transfer page shows both directions, real concurrency and pause controls', async () => {
  const state = await fixture({ isMobile: true, isPhone: true });
  try {
    let paused = false;
    state.plugin.engine.transfers = {
      requests: 2, get paused() { return paused; }, pause() { paused = true; }, resume() { paused = false; },
      list: async () => [
        { id: 'up', path: 'video.mp4', connection: '夸克 / Notes', direction: 'upload', channel: 'cloud', status: '上传中', size: 100, completedBytes: 25 },
        { id: 'down', path: 'photo.png', connection: 'GitHub / notes', direction: 'download', channel: 'git', status: '下载中', size: 100, completedBytes: 50 },
        { id: 'unknown', path: 'large.zip', connection: 'GitHub / notes', direction: 'upload', channel: 'git', status: '上传中', size: 140 * 1048576 },
        { id: 'copy', path: 'giant.zip', connection: 'GitHub / notes', direction: 'upload', channel: 'git', status: '上传中', size: 1024 * 1048576,
          phase: '复制并校验', phaseOnly: true, loaded: 512 * 1048576, total: 1024 * 1048576 },
      ],
    };
    await state.view.showPage('传输');
    const body = state.view.contentEl;
    const toolbarActions = body.querySelector('.eg-transfer-actions');
    assert.ok(toolbarActions?.querySelector('[aria-label="暂停传输"]'));
    assert.ok(toolbarActions?.querySelector('[aria-label="刷新"]'));
    assert.match(body.textContent, /当前并发 2/);
    assert.equal(body.querySelectorAll('progress').length, 0);
    assert.ok([...body.querySelectorAll('.eg-transfer-group')].every(group => !group.open));
    assert.equal(body.querySelectorAll('.eg-transfer-item').length, 0);
    for (const group of body.querySelectorAll('[data-eg-group^="transfer/active/"]')) group.open = true;
    await delay(10);
    for (const info of body.querySelectorAll('.eg-transfer-item details')) {
      info.open = true; info.dispatchEvent(new state.window.Event('toggle'));
    }
    assert.match(body.textContent, /本机 → 夸克/); assert.match(body.textContent, /GitHub \/ notes → 本机/);
    assert.match(body.querySelector('.eg-transfer-group[aria-label="网盘"]').textContent, /video\.mp4/);
    assert.match(body.querySelector('.eg-transfer-group[aria-label="Git"]').textContent, /photo\.png/);
    assert.equal(body.querySelector('.eg-transfer-group[aria-label="LFS"]'), null);
    assert.match(body.querySelector('.eg-transfer-group[aria-label="Git"]').textContent, /giant\.zip/);
    assert.equal(body.querySelectorAll('progress').length, 4);
    const unknown = [...body.querySelectorAll('.eg-transfer-item')].find(item => item.textContent.includes('large.zip'));
    assert.match(body.textContent, /25 B \/ 100 B/);
    assert.match(unknown.textContent, /140\.0 MiB · 进度未知/);
    assert.equal(unknown.querySelector('progress').hasAttribute('value'), false);
    const copying = [...body.querySelectorAll('.eg-transfer-item')].find(item => item.textContent.includes('giant.zip'));
    assert.match(copying.textContent, /复制并校验 · 512\.0 MiB \/ 1024\.0 MiB/);
    assert.equal(copying.querySelector('.eg-transfer-status').textContent, '复制并校验');
    assert.ok(copying.querySelector('[aria-label="giant.zip 复制并校验进度"]'));
    body.querySelector('[aria-label="暂停传输"]').click(); await delay(10); assert.equal(paused, true);
    assert.equal(body.querySelector('.eg-header-status').textContent, '暂停中');
    assert.match(body.textContent, /正在暂停，等待当前请求结束 · 当前并发 2/);
    state.plugin.engine.transfers.requests = 0;
    await state.view.refreshTransfers();
    assert.equal(body.querySelector('.eg-header-status').textContent, '已暂停');
    assert.match(body.textContent, /已暂停 · 当前并发 0/);
    assert.ok(body.querySelector('[aria-label="继续传输"]'));
    body.querySelector('[aria-label="继续传输"]').click(); await delay(10); assert.equal(paused, false);
    await state.plugin.openSettings(); state.settingsRoot.querySelector('.eg-language-switch').click(); await delay(40);
    assert.match(body.textContent, /Local → Quark \/ Notes/);
    const englishUnknown = [...body.querySelectorAll('.eg-transfer-item')].find(item => item.textContent.includes('large.zip'));
    assert.match(englishUnknown.textContent, /Progress unavailable/);
    const englishCopy = [...body.querySelectorAll('.eg-transfer-item')].find(item => item.textContent.includes('giant.zip'));
    assert.match(englishCopy.textContent, /Copying and verifying/);
    assert.ok(englishCopy.querySelector('[aria-label="giant.zip: Copying and verifying progress"]'));
  } finally { await state.close(); }
});


test('interval editor retains invalid drafts and migrates old saved bounds', async () => {
  const state = await fixture({}, { settingsVersion: 5, settings: { storageRules: [{ id: 'old', name: '旧规则', pattern: '', minimumMB: 20, maximumMB: 80, channel: 'git', enabled: true }] } });
  try {
    const rule = state.plugin.data.settings.storageRules[0];
    assert.equal(rule.sizeCondition, '[20,80]'); assert.equal('minimumMB' in rule, false);
    await state.plugin.openSettings('文件与附件');
    state.settingsRoot.querySelector('[aria-label="编辑规则"]').click(); await delay(10);
    const modal = state.modals.at(-1); const size = modal.contentEl.querySelector('[aria-label="大小条件"]');
    assert.equal(size.value, '[20,80]'); assert.match(size.placeholder, /\(20,80\)/);
    size.value = '(80,20)'; size.dispatchEvent(new state.window.Event('input'));
    modal.contentEl.querySelector('[aria-label="保存规则"]').click(); await delay(10);
    assert.match(modal.contentEl.textContent, /大小区间为空/);
    assert.equal(size.value, '(80,20)'); assert.equal(rule.sizeCondition, '[20,80]');
    size.value = '[80,)'; size.dispatchEvent(new state.window.Event('input'));
    modal.contentEl.querySelector('[aria-label="保存规则"]').click(); await delay(20);
    state.modals.at(-1).contentEl.querySelector('[aria-label="仓库共享"]').click(); await delay(30);
    assert.equal(state.plugin.data.settings.storageRules[0].sizeCondition, '[80,)');
  } finally { await state.close(); }
});


test('transfer concurrency updates retain the file rows and their focus', async () => {
  const state = await fixture();
  try {
    state.plugin.engine.transfers = { requests: 1, paused: false, list: async () => [{ id: 'one', path: 'note.md', connection: 'cloud', status: '上传中', size: 100, completedBytes: 10 }] };
    await state.view.showPage('传输');
    state.view.contentEl.querySelector('[data-eg-group="transfer/active/cloud"]').open = true;
    await state.view.refreshTransfers();
    const row = state.view.contentEl.querySelector('.eg-transfer-item');
    assert.ok(row);
    state.plugin.engine.transfers.paused = true;
    await state.view.refreshTransfers();
    assert.match(state.view.contentEl.textContent, /正在暂停，等待当前请求结束 · 当前并发 1/);
    state.plugin.engine.transfers.requests = 0;
    await state.view.refreshTransfers();
    assert.equal(state.view.contentEl.querySelector('.eg-transfer-item'), row);
    assert.match(state.view.contentEl.textContent, /已暂停 · 当前并发 0/);
  } finally { await state.close(); }
});

test('pause and resume controls update while transfer history is still loading', async () => {
  const state = await fixture();
  let release;
  const pendingRows = new Promise(resolve => { release = () => resolve([]); });
  try {
    let reads = 0;
    const transfers = state.plugin.engine.transfers;
    transfers.list = () => { reads++; return pendingRows; };
    await state.view.showPage('传输');
    const body = state.view.contentEl;
    body.querySelector('[data-eg-group="transfer/active/cloud"]').open = true;
    void state.view.refreshTransfers();
    assert.equal(reads, 1);
    const pause = body.querySelector('[aria-label="暂停传输"]');
    pause.click();
    await delay(5);
    assert.equal(transfers.paused, true);
    assert.equal(pause.getAttribute('aria-label'), '继续传输');
    assert.equal(pause.disabled, false);
    assert.match(body.querySelector('.eg-transfer-toolbar').textContent, /已暂停/);
    pause.click();
    await delay(5);
    assert.equal(transfers.paused, false);
    assert.equal(pause.getAttribute('aria-label'), '暂停传输');
    assert.equal(reads, 1);
  } finally {
    release();
    await delay(5);
    await state.close();
  }
});

test('transfer progress keeps both file rows and the focused summary mounted', async () => {
  const state = await fixture();
  try {
    const rows = [{ id: 'one', path: 'one.md', connection: 'cloud', status: '上传中', size: 100, completedBytes: 10 },
      { id: 'two', path: 'two.md', connection: 'cloud', status: '上传中', size: 100, completedBytes: 20 }];
    state.plugin.engine.transfers = { requests: 1, paused: false, list: async () => rows };
    await state.view.showPage('传输');
    state.view.contentEl.querySelector('[data-eg-group="transfer/active/cloud"]').open = true;
    await state.view.refreshTransfers();
    const untouched = state.view.contentEl.querySelector('[data-transfer-id="two"]');
    const changed = state.view.contentEl.querySelector('[data-transfer-id="one"]');
    changed.querySelector('details').open = true;
    const summary = changed.querySelector('summary');
    summary.focus();
    assert.ok(state.window.document.activeElement === summary);
    rows[0].completedBytes = 50; await state.view.refreshTransfers();
    assert.equal(state.view.contentEl.querySelector('[data-transfer-id="one"] details').open, true);
    assert.ok(state.window.document.activeElement === summary);
    assert.equal(state.view.contentEl.querySelector('[data-transfer-id="two"]'), untouched);
    assert.ok(state.view.contentEl.querySelector('[data-transfer-id="one"]') === changed);
    assert.equal(state.view.contentEl.querySelector('[data-transfer-id="one"] progress').value, 50);
  } finally { await state.close(); }
});

test('desktop Git phase shows object count while its total is unknown', async () => {
  const state = await fixture();
  try {
    const record = { id: 'git', path: 'Git · main', channel: 'git',
      direction: 'download', connection: 'GitHub / notes', status: '下载中', size: 0, phase: 'Counting objects', loaded: 123 };
    state.plugin.engine.transfers.list = async () => [record];
    await state.view.showPage('传输');
    const root = state.view.contentEl;
    root.querySelector('[data-eg-group="transfer/active/git"]').open = true;
    await state.view.refreshTransfers();
    const detail = root.querySelector('.eg-transfer-item details');
    detail.open = true;
    detail.dispatchEvent(new state.window.Event('toggle'));
    assert.match(root.querySelector('.eg-transfer-item > .eg-transfer-phase').textContent, /统计对象 · 123(?![\d B])/);
    assert.equal(detail.querySelector('progress').hasAttribute('value'), false);
    Object.assign(record, { phase: 'Receiving objects', loaded: 124, total: 200 });
    await state.view.refreshTransfers();
    const updated = root.querySelector('.eg-transfer-item details[open]');
    assert.match(root.querySelector('.eg-transfer-item > .eg-transfer-phase').textContent, /接收对象 · 124\/200/);
    assert.equal(updated.querySelector('progress').max, 200);
    assert.equal(updated.querySelector('progress').value, 124);
    Object.assign(record, { phase: 'Compressing objects', loaded: 5, total: 5 });
    await state.view.refreshTransfers();
    const waiting = root.querySelector('.eg-transfer-item details[open] progress');
    assert.match(root.querySelector('.eg-transfer-item > .eg-transfer-phase').textContent, /压缩对象 · 5\/5 · 等待 Git 完成/);
    assert.equal(waiting.hasAttribute('value'), false, 'completion of one phase is not completion of the pull');
    assert.match(waiting.getAttribute('aria-label'), /等待 Git 完成/);
  } finally { await state.close(); }
});

test('transfer page handles repeated updates without recreating unchanged rows', async () => {
  const state = await fixture();
  try {
    const rows = Array.from({ length: 50 }, (_, i) => ({ id: String(i), path: `file-${i}.md`, connection: 'cloud', status: '上传中', size: 1000, completedBytes: 0 }));
    let reads = 0;
    state.plugin.engine.transfers = { requests: 1, paused: false, list: async () => { reads++; return rows; } };
    await state.view.showPage('传输');
    for (let i = 0; i < 100; i++) await state.view.refreshTransfers();
    assert.equal(reads, 0);
    assert.equal(state.view.contentEl.querySelectorAll('.eg-transfer-item').length, 0);
    const channel = state.view.contentEl.querySelector('[data-eg-group="transfer/active/cloud"]');
    channel.open = true;
    channel.dispatchEvent(new state.window.Event('toggle'));
    await delay(10);
    const unchanged = state.view.contentEl.querySelector('[data-transfer-id="49"]');
    assert.ok(unchanged);
    const start = performance.now();
    for (let i = 1; i <= 100; i++) { rows[0].completedBytes = i; await state.view.refreshTransfers(); }
    assert.equal(state.view.contentEl.querySelector('[data-transfer-id="49"]'), unchanged);
    assert.equal(state.view.contentEl.querySelectorAll('.eg-transfer-item').length, 50);
    console.log(`传输页面模拟：50 条记录、100 次进度更新 ${(performance.now() - start).toFixed(0)} ms`);
  } finally { await state.close(); }
});

test('cloud retry distinguishes identically named folders across accounts', async () => {
  const state = await fixture();
  try {
    const p = state.plugin;
    const connection = 'Dropbox / Notes';
    p.cloud = { connection, libraryIdentity: 'second' };
    p.engine.transfers = { paused: false, requests: 0, list: async () => [
      { id: 'failed', connection, connectionId: 'first', path: 'note.md', channel: 'cloud', status: '失败', size: 1 }
    ] };
    let retries = 0;
    p.synchronize = async () => { retries++; };
    await state.view.showPage('传输');
    const root = state.view.contentEl;
    root.querySelector('[data-eg-group="transfer/finished"]').open = true;
    root.querySelector('[data-eg-group="transfer/finished/cloud"]').open = true;
    await delay(10);
    const retry = root.querySelector('[data-transfer-id="failed"] button');
    retry.click(); await delay(0);
    assert.equal(retries, 0);
    p.cloud.libraryIdentity = 'first';
    retry.click(); await delay(0);
    assert.equal(retries, 1);
  } finally { await state.close(); }
});
test('retrying a finished Git transfer requires the original branch', async () => {
  const state = await fixture();
  try {
    const p = state.plugin;
    Object.assign(p.data.settings, { provider: 'github', repository: 'example/notes', branch: 'main' });
    p.engine.transfers = { paused: false, requests: 0, list: async () => [
      { id: 'old', connection: 'GitHub / example/notes', path: 'Git · archive', channel: 'git', status: '失败', size: 0 }
    ] };
    let retries = 0;
    p.synchronize = async () => { retries++; };
    await state.view.showPage('传输');
    const root = state.view.contentEl;
    root.querySelector('[data-eg-group="transfer/finished"]').open = true;
    root.querySelector('[data-eg-group="transfer/finished/git"]').open = true;
    await delay(10);
    const retry = root.querySelector('[data-transfer-id="old"] button');
    retry.click(); await delay(0);
    assert.equal(retries, 0);
    assert.match(state.notices.at(-1), /分支/);
    p.data.settings.branch = 'archive';
    retry.click(); await delay(0);
    assert.equal(retries, 1);
  } finally { await state.close(); }
});

test('retrying a Git transfer checks the remote branch even when the local branch is unchanged', async () => {
  const state = await fixture();
  try {
    const p = state.plugin;
    Object.assign(p.data.settings, { repositoryMode: 'existing', existingRemote: 'origin', existingRemoteBranch: 'main' });
    Object.defineProperty(p.engine, 'gitTransferConnectionId', { get: () => state.realEngine.gitTransferConnectionId });
    const connectionId = p.engine.gitTransferConnectionId;
    const row = { id: 'old', connection: 'GitHub / example/notes', connectionId, path: 'Git · main', channel: 'git', status: '失败', size: 0 };
    p.engine.transfers = { paused: false, requests: 0, list: async () => [
      row, { ...row, id: 'legacy', connectionId: undefined }
    ] };
    let retries = 0;
    p.synchronize = async () => { retries++; };
    await state.view.showPage('传输');
    const root = state.view.contentEl;
    root.querySelector('[data-eg-group="transfer/finished"]').open = true;
    root.querySelector('[data-eg-group="transfer/finished/git"]').open = true;
    await delay(10);
    const retry = root.querySelector('[data-transfer-id="old"] button');
    p.data.settings.existingRemoteBranch = 'review';
    retry.click(); await delay(0);
    assert.equal(retries, 0);
    p.data.settings.existingRemoteBranch = 'main';
    p.data.settings.existingRemote = 'mirror';
    retry.click(); await delay(0);
    assert.equal(retries, 0);
    p.data.settings.existingRemote = 'origin';
    retry.click(); await delay(0);
    assert.equal(retries, 1);
    root.querySelector('[data-transfer-id="legacy"] button').click(); await delay(0);
    assert.equal(retries, 1);
    assert.match(state.notices.at(-1), /无法确认原远端/);
  } finally { await state.close(); }
});

test('a queued transfer refresh survives a failed list read', async () => {
  const state = await fixture();
  try {
    let rejectRead;
    let reads = 0;
    state.plugin.engine.transfers = { requests: 0, paused: false, list: async () => {
      if (++reads === 1) return new Promise((_resolve, reject) => { rejectRead = reject; });
      return [{ id: 'current', path: 'current.md', channel: 'cloud', connection: 'cloud', status: '上传中', size: 1 }];
    } };
    await state.view.showPage('传输');
    const root = state.view.contentEl;
    root.querySelector('[data-eg-group="transfer/active/cloud"]').open = true;
    await delay(10);
    assert.equal(reads, 1);
    await state.view.refreshTransfers();
    rejectRead(new Error('temporary failure'));
    await delay(10);
    assert.ok(root.querySelector('[data-transfer-id="current"]'));
    assert.doesNotMatch(root.querySelector('.eg-transfer-toolbar').textContent, /temporary failure/);
  } finally { await state.close(); }
});

test('closing a transfer section releases its rows and reopening reads current progress', async () => {
  const state = await fixture();
  try {
    let reads = 0;
    const record = { id: 'one', path: 'note.md', channel: 'cloud', connection: 'cloud', status: '上传中', size: 100, completedBytes: 2 };
    state.plugin.engine.transfers = { requests: 1, paused: false, list: async () => { reads++; return [{ ...record }]; } };
    await state.view.showPage('传输');
    const root = state.view.contentEl;
    const section = root.querySelector('[data-eg-group="transfer/active"]');
    const channel = section.querySelector('[data-eg-group="transfer/active/cloud"]');
    channel.open = true;
    await state.view.refreshTransfers();
    const info = channel.querySelector('.eg-transfer-item details');
    info.open = true;
    section.open = false;
    await delay(10);
    assert.equal(channel.querySelector('.eg-transfer-item'), null);
    const before = reads;
    record.completedBytes = 73;
    await state.view.refreshTransfers();
    assert.equal(reads, before);
    section.open = true;
    await delay(10);
    assert.equal(channel.querySelector('details[open] progress').value, 73);
  } finally { await state.close(); }
});

test('the desktop Git tool selector has an accessible name', async () => {
  const state = await fixture({ isWin: true });
  try {
    let finishAuto;
    state.plugin.gitSyncTool = (mode) => mode === 'auto'
      ? new Promise(resolve => { finishAuto = resolve; })
      : Promise.resolve('system');
    await state.plugin.openSettings('连接与仓库');
    const select = state.settingsRoot.querySelector('select[aria-label="Git 同步工具"]');
    assert.ok(select);
    assert.deepEqual([...select.options].map(option => option.value), ['auto', 'system', 'github', 'builtin']);
    assert.equal(select.value, 'auto');
    assert.match(select.closest('.setting-item').textContent, /拉取和推送/);
    select.value = 'system';
    select.dispatchEvent(new state.window.Event('change'));
    await delay(10);
    finishAuto('github');
    await delay(10);
    const status = select.closest('.setting-item').querySelector('[role="status"]');
    assert.equal(status.textContent, '将使用 · 系统 Git');
    state.plugin.engine.running = true;
    state.plugin.settingsTab.updateStatus();
    assert.equal(select.disabled, true);
    select.value = 'github';
    select.dispatchEvent(new state.window.Event('change'));
    assert.equal(select.value, 'system');
    assert.equal(state.plugin.data.settings.gitBackend, 'system');
    state.plugin.engine.running = false;
    state.plugin.settingsTab.updateStatus();
    assert.equal(select.disabled, false);
  } finally { await state.close(); }
});

test('the transfer toolbar reports unsaved records and refresh retries the save', async () => {
  const state = await fixture();
  try {
    const transfers = { requests: 0, paused: false, historySavePending: true, list: async () => [],
      retryHistorySave: async () => { transfers.historySavePending = false; } };
    state.plugin.engine.transfers = transfers;
    await state.view.showPage('传输');
    const toolbar = state.view.contentEl.querySelector('.eg-transfer-toolbar');
    const status = toolbar.querySelector('[role="status"]');
    assert.match(status.textContent, /有传输记录尚未保存/);
    toolbar.querySelector('[aria-label="刷新"]').click();
    await delay(0);
    assert.doesNotMatch(status.textContent, /有传输记录尚未保存/);
  } finally { await state.close(); }
});

test('active Git object counts are visible with details collapsed', async () => {
  const state = await fixture({ mobile: true });
  try {
    const record = { id: 'git', path: 'Git · main', channel: 'git', connection: 'GitHub / owner/repo',
      direction: 'download', status: '下载中', size: 0, phase: 'Receiving objects', loaded: 14, total: 40 };
    state.plugin.engine.transfers = { requests: 1, paused: false, list: async () => [{ ...record }] };
    await state.view.showPage('传输');
    const group = state.view.contentEl.querySelector('[data-eg-group="transfer/active/git"]');
    assert.equal(group.open, false);
    group.open = true;
    await state.view.refreshTransfers();
    let row = group.querySelector('[data-transfer-id="git"]');
    assert.equal(row.querySelector('details').open, false);
    assert.match(row.textContent, /接收对象 · 14\/40/);
    record.loaded = 31;
    await state.view.refreshTransfers();
    await delay(10);
    row = group.querySelector('[data-transfer-id="git"]');
    assert.match(row.textContent, /接收对象 · 31\/40/);
    assert.equal(row.querySelector('.eg-transfer-detail-content'), null);
  } finally { await state.close(); }
});

test('a completed transfer moves from active to finished without duplicating its row', async () => {
  const state = await fixture();
  try {
    const record = { id: 'one', path: 'notes/note.md', channel: 'cloud', connection: 'cloud', status: '上传中', size: 100, completedBytes: 2 };
    state.plugin.engine.transfers = { requests: 1, paused: false, list: async () => [{ ...record }] };
    await state.view.showPage('传输');
    const root = state.view.contentEl;
    const active = root.querySelector('[data-eg-group="transfer/active/cloud"]');
    const finished = root.querySelector('[data-eg-group="transfer/finished/cloud"]');
    active.open = true;
    finished.open = true;
    await state.view.refreshTransfers();
    const details = active.querySelector('.eg-transfer-item details');
    details.open = true;
    record.status = '完成';
    record.completedBytes = 100;
    state.plugin.engine.transfers.requests = 0;
    await state.view.refreshTransfers();
    await delay(20);
    assert.equal(root.querySelectorAll('[data-transfer-id="one"]').length, 1);
    assert.equal(active.querySelector('.eg-transfer-empty').hidden, false);
    assert.equal(finished.querySelector('.eg-transfer-empty').hidden, true);
    assert.ok(finished.querySelector('.eg-transfer-item details[open]'));
    assert.equal(finished.querySelector('progress'), null);
  } finally { await state.close(); }
});

test('history metadata lists files without hydrating their contents until selected', async () => {
  const state = await fixture();
  try {
    const entry = { oid: 'version', commit: { message: 'metadata', author: { name: 'A', timestamp: 1 }, parent: ['parent'] } };
    state.setHistory([entry]); let reads = 0;
    state.plugin.engine.changedFileEntries = async () => [{ path: 'note.md', kind: '修改', previousOid: 'old', currentOid: 'new' }];
    const comparison = state.plugin.engine.comparison;
    state.plugin.engine.comparison = async (...args) => { reads++; return comparison(...args); };
    await state.view.showPage('历史与恢复');
    state.view.contentEl.querySelector('.eg-history-entry').click(); await delay(20);
    assert.equal(reads, 0);
    state.view.contentEl.querySelector('[aria-label="查看本次修改"]').click(); await delay(20);
    assert.equal(reads, 1);
  } finally { await state.close(); }
});

test('history detail and comparison-start navigation reuse the visible page until a fresh visit', async () => {
  const state = await fixture();
  try {
    let reads = 0;
    state.plugin.engine.historyPage = async () => ({ entries: [{ oid: 'one', commit: {
      message: 'Version ' + ++reads, author: { name: 'A', timestamp: 1 }, parent: [],
    } }], hasMore: false });
    state.plugin.engine.changedFileEntries = async () => [];
    await state.view.showPage('历史与恢复');
    const body = state.view.contentEl;
    const click = async selector => { body.querySelector(selector).click(); await delay(10); };
    await click('.eg-history-entry');
    await click('[aria-label="返回历史列表"]');
    await click('[aria-label="设为比较起点"]');
    await click('[aria-label="清除比较起点"]');
    assert.equal(reads, 1);
    await state.view.showPage('传输');
    await state.view.showPage('历史与恢复');
    assert.equal(reads, 2);
    assert.match(body.querySelector('.eg-history-message').textContent, /Version 2/);
  } finally { await state.close(); }
});

test('leaving history during a read preserves the navigation and current transfer page', async () => {
  const state = await fixture();
  try {
    const root = state.view.contentEl;
    const controls = [...root.querySelectorAll('.eg-main-tabs button')];
    let finish;
    const started = new Promise(resolve => {
      state.plugin.engine.historyPage = () => new Promise(done => { finish = done; resolve(); });
    });
    const history = state.view.showPage('历史与恢复');
    await started;
    await state.view.showPage('传输');
    const transfers = root.querySelector('.eg-body');
    finish({ entries: [{ oid: 'old', commit: { message: 'late revision', author: { name: 'T', timestamp: 1 }, parent: [] } }], hasMore: false });
    await history;
    assert.equal(state.view.tab, '传输');
    assert.equal(root.querySelector('.eg-body'), transfers);
    assert.equal(root.querySelector('.eg-history-entry'), null);
    const current = [...root.querySelectorAll('.eg-main-tabs button')];
    assert.equal(current.length, controls.length);
    assert.ok(current.every((button, index) => button === controls[index]));
  } finally { await state.close(); }
});

test('loading more history appends the next snapshot page without requesting the first page again', async () => {
  const state = await fixture();
  const entry = (index, timestamp = index * 2) => ({ oid: String(index), commit: { message: 'Revision ' + index, author: { name: index <= 20 ? 'B' : 'A', timestamp }, parent: [] } });
  try {
    let firstReads = 0, nextReads = 0;
    state.plugin.engine.historyPage = async () => {
      firstReads++;
      return { entries: Array.from({ length: 20 }, (_, i) => entry(40 - i)), hasMore: true,
        nextPage: async count => {
          nextReads++; assert.equal(count, 20);
          return { entries: [entry(20, 61)], hasMore: false };
        } };
    };
    await state.view.showPage('历史与恢复');
    const firstRow = state.view.contentEl.querySelector('.eg-history-entry');
    const author = state.view.contentEl.querySelector('[aria-label="按作者筛选"]');
    const query = state.view.contentEl.querySelector('.eg-history-search');
    query.value = 'revision'; query.dispatchEvent(new state.window.Event('input'));
    state.view.contentEl.querySelector('[aria-label="继续加载 20 个版本"]').click();
    firstRow.focus();
    await delay(20);
    assert.equal(firstReads, 1);
    assert.equal(nextReads, 1);
    assert.equal(state.view.contentEl.querySelectorAll('.eg-history-entry').length, 21);
    assert.deepEqual([...state.view.contentEl.querySelectorAll('.eg-history-message')].slice(9, 12).map(row => row.textContent),
      ['Revision 31', 'Revision 20', 'Revision 30']);
    assert.equal(state.view.contentEl.querySelector('.eg-history-entry'), firstRow);
    assert.equal(state.window.document.activeElement, firstRow);
    assert.deepEqual([...author.options].map(option => option.value), ['', 'A', 'B']);
    author.value = 'B'; author.dispatchEvent(new state.window.Event('change'));
    assert.equal(state.view.contentEl.querySelectorAll('.eg-history-entry').length, 1);
    assert.match(state.view.contentEl.querySelector('.eg-history-entry').textContent, /Revision 20/);
    author.value = ''; author.dispatchEvent(new state.window.Event('change'));
    query.value = ''; query.dispatchEvent(new state.window.Event('input'));
    assert.equal(state.view.contentEl.querySelectorAll('.eg-history-entry').length, 21);
    assert.equal(state.view.contentEl.querySelector('[aria-label="继续加载 20 个版本"]'), null);
  } finally { await state.close(); }
});

test('history read errors can be retried in place without running sync', async () => {
  const state = await fixture();
  try {
    let reads = 0;
    state.plugin.engine.historyPage = async () => {
      if (++reads === 1) throw new Error('读取历史失败');
      return { entries: [], hasMore: false };
    };
    await state.view.showPage('历史与恢复');
    const root = state.view.contentEl;
    assert.match(root.querySelector('[role="alert"]').textContent, /读取历史失败/);
    root.querySelector('[aria-label="重试"]').click(); await delay(20);
    assert.equal(reads, 2);
    assert.equal(root.querySelector('[role="alert"]'), null);
    assert.match(root.textContent, /暂无版本记录/);
  } finally { await state.close(); }
});

test('leaving history suppresses a late continuation error on the transfer page', async () => {
  const state = await fixture();
  try {
    let fail, signal;
    state.plugin.engine.historyPage = async () => ({
      entries: [{ oid: 'a', commit: { message: 'first', author: { name: 'A', timestamp: 1 }, parent: [] } }],
      hasMore: true, nextPage: (_count, activeSignal) => new Promise((_, reject) => { fail = reject; signal = activeSignal; }),
    });
    await state.view.showPage('历史与恢复');
    state.view.contentEl.querySelector('[aria-label="继续加载 20 个版本"]').click();
    await state.view.showPage('传输');
    assert.equal(signal.aborted, true);
    fail(new Error('late history continuation')); await delay(0);
    assert.equal(state.view.tab, '传输');
    assert.ok(!state.notices.some(text => text.includes('late history continuation')));
    assert.doesNotMatch(state.view.contentEl.textContent, /late history continuation/);
  } finally { await state.close(); }
});

test('retrying a history continuation preserves the first page', async () => {
  const state = await fixture();
  try {
    let starts = 0, attempts = 0;
    const entry = n => ({ oid: String(n), commit: { message: String(n), author: { name: 'A', timestamp: n }, parent: [] } });
    state.plugin.engine.historyPage = async () => {
      starts++;
      return { entries: [entry(2)], hasMore: true, nextPage: async () => {
        if (++attempts === 1) throw new Error('temporary read error');
        return { entries: [entry(1)], hasMore: false };
      } };
    };
    await state.view.showPage('历史与恢复');
    const root = state.view.contentEl;
    const first = root.querySelector('.eg-history-entry');
    root.querySelector('[aria-label="继续加载 20 个版本"]').click(); await delay(20);
    const retry = root.querySelector('[aria-label="重试"]');
    retry.getClientRects = () => [retry.getBoundingClientRect()];
    root.scrollTop = 100;
    root.dispatchEvent(new state.window.Event('scroll')); await delay(120);
    assert.equal(attempts, 1);
    retry.click(); await delay(20);
    assert.equal(starts, 1);
    assert.equal(attempts, 2);
    assert.equal(root.querySelector('.eg-history-entry'), first);
    assert.equal(root.querySelectorAll('.eg-history-entry').length, 2);
  } finally { await state.close(); }
});

test('the history load button stays focusable while requesting the next page', async () => {
  const state = await fixture();
  const entry = (oid) => ({ oid, commit: { message: oid, author: { name: 'A', timestamp: 1 }, parent: [] } });
  try {
    let complete;
    const nextPage = () => new Promise(resolve => { complete = resolve; });
    state.plugin.engine.historyPage = async () => ({ entries: [entry('first')], hasMore: true, nextPage });
    await state.view.showPage('历史与恢复');
    const more = state.view.contentEl.querySelector('[aria-label="继续加载 20 个版本"]');
    more.focus(); more.click();
    assert.equal(more.disabled, false);
    assert.equal(more.getAttribute('aria-disabled'), 'true');
    complete({ entries: [entry('more')], hasMore: true, nextPage });
    await delay(20);
    assert.equal(more.hasAttribute('aria-disabled'), false);
    assert.equal(state.window.document.activeElement, more);
  } finally { await state.close(); }
});

test('keyboard loading the last history page moves focus to its first new commit', async () => {
  const state = await fixture();
  const entry = timestamp => ({ oid: String(timestamp), commit: { message: 'rev ' + timestamp, author: { name: 'A', timestamp }, parent: [] } });
  try {
    state.plugin.engine.historyPage = async () => ({ entries: [entry(3)], hasMore: true,
      nextPage: async () => ({ entries: [entry(1), entry(2)], hasMore: false }) });
    await state.view.showPage('历史与恢复');
    const more = state.view.contentEl.querySelector('[aria-label="继续加载 20 个版本"]');
    more.focus(); more.click(); await delay(20);
    assert.equal(state.window.document.activeElement, state.view.contentEl.querySelectorAll('.eg-history-entry')[1]);
  } finally { await state.close(); }
});

test('history shows commits before reading filter paths and empty transfer channels stay visible and collapsed', async () => {
  const state = await fixture();
  try {
    state.setHistory([{ oid: 'a', commit: { message: 'first', author: { name: 'A', timestamp: 1 }, parent: [] } }]);
    let reads = 0;
    state.plugin.engine.historyFilePaths = async () => { reads++; return ['a.md']; };
    await state.view.showPage('历史与恢复');
    const root = state.view.contentEl;
    assert.ok(root.querySelector('.eg-history-entry'));
    assert.equal(reads, 0);
    root.querySelector('[data-eg-group="history/filters"]').open = true;
    await delay(20);
    assert.equal(reads, 1);
    await state.view.showPage('传输');
    for (const bucket of ['active', 'finished']) {
      const group = root.querySelector('[data-eg-group="transfer/' + bucket + '"]');
      assert.ok(group.open);
      for (const name of ['git', 'lfs', 'cloud']) {
        const channel = group.querySelector('[data-eg-group="transfer/' + bucket + '/' + name + '"]');
        assert.equal(channel.open, false);
        assert.equal(channel.querySelector('.eg-transfer-empty').hidden, false);
      }
    }
  } finally { await state.close(); }
});

test('leaving history cancels its initial commit page and ignores the cancellation', async () => {
  const state = await fixture();
  let signal, finish;
  try {
    state.plugin.engine.historyPage = (_path, _limit, _changed, cancellation) => {
      signal = cancellation;
      return new Promise((resolve, reject) => {
        finish = () => resolve({ entries: [], hasMore: false });
        cancellation?.addEventListener('abort', () => reject(cancellation.reason), { once: true });
      });
    };
    const firstPage = state.view.showPage('历史与恢复');
    for (let i = 0; i < 20 && !finish; i++) await delay(5);
    assert.ok(signal && !signal.aborted);
    await state.view.showPage('传输');
    assert.equal(signal.aborted, true);
    await firstPage;
    assert.equal(state.view.contentEl.querySelector('[role="alert"]'), null);
  } finally { finish?.(); await state.close(); }
});

test('leaving history cancels the outstanding current and deleted file scans', async () => {
  const state = await fixture();
  try {
    state.setHistory([{ oid: 'v', commit: { message: 'revision', author: { name: 'A', timestamp: 1 }, parent: [] } }]);
    const signals = [];
    state.plugin.engine.historyFilePaths = async (_limit, deleted, cancellation) => {
      signals.push(cancellation);
      return new Promise((_, reject) => cancellation.addEventListener('abort', () => reject(cancellation.reason), { once: true }));
    };
    await state.view.showPage('历史与恢复');
    state.view.contentEl.querySelector('[data-eg-group="history/filters"]').open = true;
    await delay(20);
    state.view.contentEl.querySelector('[aria-label="加载已删除文件"]').click();
    assert.equal(signals.length, 2);
    assert.ok(signals.every(signal => !signal.aborted));
    await state.view.showPage('传输');
    assert.ok(signals.every(signal => signal.aborted));
  } finally { await state.close(); }
});

test('deleted history paths load only when requested', async () => {
  const state = await fixture();
  try {
    const entry = { oid: 'v', commit: { message: 'delete', author: { name: 'A', timestamp: 1 }, parent: [] } };
    state.setHistory([entry]); let calls = 0;
    state.plugin.engine.historyFilePaths = async (_limit, includeDeleted) => {
      if (!includeDeleted) return [];
      calls++; return Array.from({length: 245}, (_, i) => 'deleted-' + i + '.md').concat('deleted-0.md');
    };
    await state.view.showPage('历史与恢复');
    assert.equal(calls, 0);
    const root = state.view.contentEl;
    const button = [...root.querySelectorAll('button')].find(item => item.textContent === '加载已删除文件');
    const original = root.querySelector('select option[value=""]');
    button.click();
    for (let wait = 0; wait < 100 && !root.querySelector('option[value="deleted-99.md"]'); wait++) await delay(5);
    assert.equal(calls, 1);
    assert.ok(original.isConnected);
    assert.equal(root.querySelectorAll('option[value^="deleted-"]').length, 245);
    assert.equal(button.disabled, true);
    button.click(); await delay(0);
    assert.equal(calls, 1);
  } finally { await state.close(); }
});


test('unloading while notes are being saved interrupts the log and skips subsequent Git work', async () => {
  const state = await fixture();
  try {
    const records = [];
    let gitWork = 0, release;
    const entered = new Promise(resolve => {
      state.plugin.saveOpenNotes = () => new Promise(done => { release = done; resolve(); });
    });
    state.plugin.records.save = async record => { records.push({ ...record }); };
    state.plugin.engine.refreshRoutingIgnores = async () => { gitWork++; };
    state.plugin.engine.sync = async () => { gitWork++; };
    const running = state.plugin.synchronize(true);
    await entered; state.plugin.onunload(); release(); await running;
    assert.equal(records.at(-1).result, 'interrupted');
    assert.equal(gitWork, 0);
  } finally { await state.close(); }
});

test('an unloaded plugin cannot overwrite configuration after a late sync completion', async () => {
  const state = await fixture();
  try {
    let release; let writes = 0; const records = [];
    state.plugin.engine.sync = async () => new Promise(resolve => { release = resolve; });
    state.plugin.records.save = async record => { records.push({ ...record }); };
    state.plugin.saveData = async () => { writes++; };
    const running = state.plugin.synchronize(false); await delay(10);
    assert.ok(release); state.plugin.onunload(); release(); await running;
    assert.equal(writes, 0); assert.equal(records.at(-1).result, 'interrupted');
  } finally { await state.close(); }
});


test('switching cloud discards the pending Quark login and a late authorization page', async () => {
  const state = await fixture();
  try {
    state.plugin.data.quark.login = { url: 'https://pan.quark.cn/auth', pageCode: 'old', clientDeviceId: 'd', deviceId: 'd' };
    let release;
    state.plugin.quark.beginLogin = () => new Promise(resolve => { release = resolve; });
    await state.plugin.openSettings('网盘连接');
    state.settingsRoot.querySelector('[aria-label="连接夸克"]').click(); await delay(0);
    const select = state.settingsRoot.querySelector('[aria-label="网盘平台"]');
    select.value = 'onedrive'; select.dispatchEvent(new state.window.Event('change')); await delay(20);
    release({ url: 'https://pan.quark.cn/auth', pageCode: 'late', clientDeviceId: 'd', deviceId: 'd' }); await delay(20);
    assert.equal(state.plugin.data.cloudProvider, 'onedrive');
    assert.equal(state.plugin.data.quark.login, undefined);
    assert.equal(state.plugin.quarkAuth, null);
  } finally { await state.close(); }
});

test('status refresh cannot reenable a pending connection action', async () => {
  const state = await fixture();
  try {
    await state.plugin.openSettings('网盘连接'); let release; let calls = 0;
    state.plugin.quark.beginLogin = async () => { calls++; return new Promise(resolve => { release = resolve; }); };
    const button = state.settingsRoot.querySelector('[aria-label="连接夸克"]');
    button.click(); await delay(0); assert.equal(button.disabled, true);
    state.settingsTab.updateStatus(); assert.equal(button.disabled, true);
    button.click(); assert.equal(calls, 1);
    release({ url: 'https://pan.quark.cn/auth', pageCode: 'p', clientDeviceId: 'd', deviceId: 'd' }); await delay(20);
  } finally { await state.close(); }
});


test('cloud conflict preview and save run inside the shared operation lock', async () => {
  const state = await fixture();
  try {
    let resolved = false; let previews = 0;
    const conflict = { path: 'note.md', local: 'local', remote: 'remote', reason: 'overlap' };
    state.plugin.cloud = {
      conflicts: async () => resolved ? [] : [conflict],
      versions: async () => { previews++; assert.equal(state.plugin.engine.running, true); return { conflict, local: new TextEncoder().encode('local'), remote: new TextEncoder().encode('remote') }; },
      resolve: async (_path, choice) => { assert.equal(state.plugin.engine.running, true); assert.equal(choice, 'local'); resolved = true; },
    };
    await state.view.showPage('需要处理');
    state.view.contentEl.querySelector('[aria-label="note.md 本机"]').click();
    state.view.contentEl.querySelector('[aria-label="保存处理结果"]').click(); await delay(30);
    assert.equal(resolved, true); assert.equal(previews, 1); assert.equal(state.plugin.engine.running, false);
  } finally { await state.close(); }
});

test('an unloaded cloud precheck does not start a Git check or persist a retry marker', async () => {
  const state = await fixture();
  try {
    let gitChecks = 0, writes = 0, release;
    const entered = new Promise(resolve => {
      state.plugin.cloud = { needsSync: () => new Promise(done => { release = done; resolve(); }) };
    });
    state.plugin.engine.needsSync = async () => { gitChecks++; return false; };
    state.plugin.saveData = async () => { writes++; };
    await state.view.showPage('传输');
    const checking = state.plugin.synchronize(false);
    await entered;
    assert.match(state.view.contentEl.querySelector('.eg-transfer-toolbar [role="status"]').textContent, /正在检查网盘更新/);
    state.plugin.onunload(); release(false); await checking;
    assert.equal(gitChecks, 0);
    assert.equal(writes, 0);
    assert.equal(state.plugin.data.settings.retryPending, false);
  } finally { await state.close(); }
});

test('automatic sync skips clean checks without writing logs and waits for the next interval', async () => {
  const state = await fixture();
  try {
    let checks = 0; let logs = 0; let syncs = 0;
    state.plugin.data.settings.autoSync = true;
    state.secrets.set(state.plugin.data.tokenSecret, 'test');
    state.plugin.data.settings.lastSuccess = 0;
    state.plugin.engine.needsSync = async () => { checks++; return false; };
    state.plugin.engine.sync = async () => { syncs++; };
    state.plugin.records.save = async () => { logs++; };
    await state.plugin.tick(); await state.plugin.tick();
    assert.equal(checks, 1); assert.equal(syncs, 0); assert.equal(logs, 0);
    assert.equal(state.plugin.data.settings.lastSuccess, 0);
  } finally { await state.close(); }
});

test('sync failures show a short status and retain the file detail in the log', async () => {
  const state = await fixture();
  try {
    const detail = '“very long document.docx”需要网盘连接；当前尚未接通独立网盘，请先调整规则';
    const records = [];
    state.plugin.records.save = async record => { records.push({ ...record }); };
    state.plugin.engine.sync = async () => { throw Object.assign(new Error(detail), { vaultPath: 'doc/example.docx' }); };
    await state.plugin.synchronize(true);
    assert.equal(state.plugin.engine.status, '同步失败，请查看日志');
    assert.equal(records.at(-1).trigger, 'manual');
    assert.equal(records.at(-1).operation, '同步 Git');
    assert.equal(records.at(-1).path, 'doc/example.docx');
    assert.ok(records.at(-1).message.includes(detail));
    assert.ok(!state.view.contentEl.querySelector('.eg-status').textContent.includes('very long document'));
    state.plugin.engine.needsSync = async () => { throw new Error(detail); };
    await state.plugin.synchronize(false);
    assert.equal(records.at(-1).result, 'failure');
    assert.ok(records.at(-1).message.includes(detail));
  } finally { await state.close(); }
});

test('an automatic precheck failure persists its retry marker for the next launch', async () => {
  const state = await fixture();
  try {
    let persisted = false;
    state.plugin.engine.needsSync = async () => { throw new Error('offline'); };
    state.plugin.persist = async () => { persisted = state.plugin.data.settings.retryPending; };
    await state.plugin.synchronize(false);
    assert.equal(state.plugin.data.settings.retryPending, true);
    assert.equal(persisted, true);
  } finally { await state.close(); }
});

test('automatic precheck reports when the retry marker cannot be saved', async () => {
  const state = await fixture();
  try {
    state.plugin.engine.needsSync = async () => { throw new Error('offline'); };
    state.plugin.persist = async () => { throw new Error('disk full'); };
    await state.plugin.synchronize(false);
    assert.equal(state.plugin.data.settings.retryPending, true);
    assert.ok(state.notices.some(notice => /重试状态保存失败/.test(notice)));
  } finally { await state.close(); }
});

test('overlapping settings saves cannot overwrite a newer value with an older one', async () => {
  const state = await fixture();
  try {
    let release; let started; let saved;
    const entered = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    let writes = 0;
    state.plugin.saveData = async data => {
      const snapshot = JSON.parse(JSON.stringify(data));
      if (++writes === 1) { started(); await gate; }
      saved = snapshot;
    };
    state.plugin.data.settings.intervalMinutes = 10;
    const first = state.plugin.persist(); await entered;
    state.plugin.data.settings.intervalMinutes = 20;
    const second = state.plugin.persist(); await delay(10); release();
    await Promise.all([first, second]);
    assert.equal(saved.settings.intervalMinutes, 20);
  } finally { await state.close(); }
});

test('a failed settings write does not prevent a later retry', async () => {
  const state = await fixture();
  try {
    let writes = 0;
    state.plugin.saveData = async () => { if (++writes === 1) throw new Error('disk full'); };
    await assert.rejects(state.plugin.persist(), /disk full/);
    await state.plugin.persist();
    assert.equal(writes, 2);
  } finally { await state.close(); }
});

test('idle automatic timer avoids reading the journal and respects disabling during a read', async () => {
  const state = await fixture();
  try {
    let reads = 0; let release; let started;
    state.secrets.set(state.plugin.data.tokenSecret, 'test');
    state.plugin.engine.transaction = async () => { reads++; return null; };
    state.plugin.data.settings.autoSync = false;
    await state.plugin.tick();
    state.plugin.data.settings.autoSync = true;
    state.plugin.data.settings.lastSuccess = Date.now();
    await state.plugin.tick();
    assert.equal(reads, 0);
    state.plugin.data.settings.lastSuccess = 0;
    const entered = new Promise(resolve => { started = resolve; });
    state.plugin.engine.transaction = async () => { reads++; started(); return new Promise(resolve => { release = resolve; }); };
    let syncs = 0; state.plugin.synchronize = async () => { syncs++; };
    const pending = state.plugin.tick(); await entered;
    state.plugin.data.settings.autoSync = false; release(null); await pending;
    assert.equal(reads, 1); assert.equal(syncs, 0);
  } finally { await state.close(); }
});

test('overlapping automatic timer and visibility checks share one journal read', async () => {
  const state = await fixture();
  try {
    const { plugin } = state;
    state.secrets.set(plugin.data.tokenSecret, 'test');
    Object.assign(plugin.data.settings, { autoSync: true, lastSuccess: 0 });
    const reads = [];
    let checks = 0;
    plugin.engine.transaction = () => new Promise(resolve => reads.push(resolve));
    plugin.synchronize = async () => { checks++; };
    const first = plugin.tick(), second = plugin.tick();
    reads[0](null);
    await first;
    reads[1]?.(null);
    await second;
    assert.equal(reads.length, 1);
    assert.equal(checks, 1);
  } finally { await state.close(); }
});

test('automatic sync rechecks the interval and connection after a journal read', async () => {
  const state = await fixture();
  try {
    const { plugin } = state;
    const settings = plugin.data.settings;
    const repository = settings.repository;
    let release, checks = 0;
    state.secrets.set(plugin.data.tokenSecret, 'test');
    plugin.engine.transaction = () => new Promise(resolve => { release = resolve; });
    plugin.synchronize = async () => { checks++; };
    for (const change of [() => { settings.lastSuccess = Date.now(); }, () => { settings.repository = ''; }]) {
      Object.assign(settings, { autoSync: true, lastSuccess: 0, repository });
      const pending = plugin.tick();
      change();
      release(null);
      await pending;
      assert.equal(checks, 0);
    }
    settings.repository = repository;
    plugin.engine.transaction = async () => null;
    await plugin.tick();
    assert.equal(checks, 1);
  } finally { await state.close(); }
});

test('desktop parent handoff checks ignored and excluded paths before advancing its base', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ens-handoff-base-')));
  const vault = path.join(root, 'vault');
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  const commit = title => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', title);
  let state;
  try {
    git('init', '-q', '-b', 'main');
    git('config', 'core.autocrlf', 'false');
    git('remote', 'add', 'origin', 'https://github.com/example/notes.git');
    fs.mkdirSync(vault);
    fs.writeFileSync(path.join(vault, 'start.md'), 'initial');
    git('add', 'vault/start.md');
    commit('initial');
    const head = git('rev-parse', 'HEAD');
    const addIncoming = (branch, file) => {
      git('switch', '-qc', branch);
      fs.writeFileSync(path.join(vault, file), 'incoming');
      git('add', '-f', '--', 'vault/' + file);
      commit(branch);
      const base = git('rev-parse', 'HEAD');
      git('switch', '-q', 'main');
      return base;
    };
    const ignored = addIncoming('ignored', 'local.md');
    const excluded = addIncoming('excluded', 'not-for-git.pdf');
    const allowed = addIncoming('allowed', 'new.md');
    fs.appendFileSync(path.join(root, '.git', 'info', 'exclude'), '\n/vault/local.md\n');
    fs.writeFileSync(path.join(vault, 'local.md'), 'only copy');
    state = await fixture({}, { settings: { repository: 'example/notes', provider: 'github', branch: 'main', gitBackend: 'system',
      parentBinding: { root, prefix: 'vault', remote: 'origin', remoteBranch: 'main' }, autoSync: false, syncOnOpen: false,
      storageRules: [{ enabled: true, id: 'notes', name: 'Notes', pattern: '**/*.md', channel: 'git' }] } },
    { vaultRoot: vault, execFile });
    state.plugin.engine = state.realEngine;
    const advance = base => state.realEngine.parentAdvanceHandoffBase(head, base);
    await assert.rejects(advance(ignored));
    assert.equal(git('rev-parse', 'HEAD'), head);
    assert.equal(fs.readFileSync(path.join(vault, 'local.md'), 'utf8'), 'only copy');
    await assert.rejects(advance(excluded), /当前规则排除/);
    assert.equal(git('rev-parse', 'HEAD'), head);
    assert.equal(fs.existsSync(path.join(vault, 'not-for-git.pdf')), false);
    await advance(allowed);
    assert.equal(git('rev-parse', 'HEAD'), allowed);
    assert.equal(fs.readFileSync(path.join(vault, 'new.md'), 'utf8'), 'incoming');
  } finally {
    if (state) await state.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('desktop parent precheck waits before starting a Git remote query', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ens-parent-pause-'));
  const root = fs.realpathSync(temp);
  const vault = path.join(root, 'vault'), remote = path.join(root, 'remote.git');
  const url = 'https://github.com/example/notes.git';
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  let state;
  try {
    git('init', '-q', '-b', 'main');
    git('config', 'core.autocrlf', 'false');
    fs.mkdirSync(vault);
    fs.writeFileSync(path.join(vault, 'note.md'), 'sample\n');
    git('add', 'vault/note.md');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
    git('clone', '-q', '--bare', '.', remote);
    git('remote', 'add', 'origin', url);
    let launched = 0, checked, started;
    const inflight = [];
    const localCheck = new Promise(resolve => { checked = resolve; });
    const remoteStarted = new Promise(resolve => { started = resolve; });
    state = await fixture({}, { settings: { repository: 'example/notes', provider: 'github', branch: 'main', gitBackend: 'system',
      parentBinding: { root, prefix: 'vault', remote: 'origin', remoteBranch: 'main' }, autoSync: false, syncOnOpen: false } },
    { vaultRoot: vault, execFile: (file, args, options, callback) => {
      if (args.includes('status')) {
        const complete = callback;
        callback = (...result) => { state.realEngine.transfers.pause(); checked(); complete(...result); };
      }
      if (args.includes('ls-remote')) {
        inflight.push(state.realEngine.transfers.requests);
        launched++; started();
        args = args.map(value => value === url ? pathToFileURL(remote).href : value);
      }
      return execFile(file, args, options, callback);
    } });
    const result = state.realEngine.parentNeedsSync();
    await localCheck;
    await Promise.race([remoteStarted, delay(120)]);
    const pausedLaunches = launched;
    state.realEngine.transfers.resume();
    assert.equal((await result).changed, false);
    assert.equal(pausedLaunches, 0);
    assert.equal(launched, 1);
    assert.deepEqual(inflight, [1]);

    const secondCheck = new Promise(resolve => { checked = resolve; });
    let queued;
    const secondQueued = new Promise(resolve => { queued = resolve; });
    const transfers = state.realEngine.transfers;
    const network = transfers.network.bind(transfers);
    transfers.network = operation => { queued(); return network(operation); };
    const obsolete = state.realEngine.parentNeedsSync();
    await Promise.all([secondCheck, secondQueued]);
    git('remote', 'set-url', 'origin', 'https://github.com/example/replacement.git');
    state.realEngine.transfers.resume();
    await assert.rejects(obsolete, /重新接入/);
    assert.equal(launched, 1);
  } finally {
    if (state) await state.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('manual sync bypasses clean checks and automatic sync resumes unfinished work', async () => {
  const state = await fixture();
  try {
    let checks = 0; let syncs = 0;
    state.plugin.engine.needsSync = async () => { checks++; return false; };
    state.plugin.engine.sync = async () => { syncs++; };
    state.plugin.engine.status = '同步完成';
    await state.plugin.synchronize(true);
    assert.equal(checks, 0); assert.equal(syncs, 1);
    state.plugin.data.settings.retryPending = true;
    await state.plugin.synchronize(false);
    assert.equal(checks, 0); assert.equal(syncs, 2);
  } finally { await state.close(); }
});

test('manual sync requested during an automatic clean check still executes with its description', async () => {
  const state = await fixture();
  try {
    let release; let entered;
    const started = new Promise(resolve => { entered = resolve; });
    state.plugin.engine.needsSync = async () => { entered(); return new Promise(resolve => { release = resolve; }); };
    const descriptions = [];
    state.plugin.engine.sync = async description => { descriptions.push(description); };
    const automatic = state.plugin.synchronize(false); await started;
    const manual = state.plugin.synchronize(true, 'my changes');
    release(false); await Promise.all([automatic, manual]);
    assert.deepEqual(descriptions, ['my changes']);
  } finally { await state.close(); }
});

test('oversize plugin settings are rejected before reading the selected file', async () => {
  const state = await fixture();
  try {
    await state.plugin.openSettings('配置备份');
    const picker = state.settingsRoot.querySelector('input[accept=".json,application/json"]');
    let reads = 0;
    Object.defineProperty(picker, 'files', { value: [{ size: 1048577, text: async () => { reads++; return '{}'; } }] });
    state.plugin.currentSync = Promise.resolve();
    picker.dispatchEvent(new state.window.Event('change'));
    assert.ok(state.notices.some(text => text.includes('请先完成当前同步')));
    assert.equal(reads, 0);
    state.plugin.currentSync = undefined;
    picker.dispatchEvent(new state.window.Event('change'));
    await delay(5);
    assert.ok(state.notices.some(text => text.includes('1 MiB')));
    assert.equal(reads, 0);
  } finally { await state.close(); }
});

test('configuration transfer actions stay disabled until the selected target is authorized', async () => {
  const state = await fixture();
  try {
    await state.plugin.openSettings('配置备份');
    const target = state.settingsRoot.querySelector('[aria-label="配置备份位置"]');
    assert.equal(target.querySelector('option[value="quark"]').textContent, '夸克网盘');
    const exportButton = state.settingsRoot.querySelector('[aria-label="导出配置"]');
    const importButton = state.settingsRoot.querySelector('[aria-label="导入配置"]');
    const importOwn = state.settingsRoot.querySelector('[aria-label="导入本插件配置"]');
    assert.deepEqual([...state.settingsRoot.querySelectorAll('.eg-config-settings h3')].map(el => el.textContent), ['EasyNotesSync', 'Obsidian 与其他插件']);
    assert.equal(target.closest('[data-eg-settings-section]').tagName, 'SECTION');
    assert.notEqual(state.settingsRoot.querySelector('[aria-label="导出 JSON"]').closest('.setting-item'), importOwn.closest('.setting-item'));
    assert.equal(exportButton.nextElementSibling, importButton);
    const connect = target.parentElement.querySelector('button');
    assert.equal(connect.hidden, true);
    const jsonPicker = state.settingsRoot.querySelector('input[accept=".json,application/json"]');
    let opened = 0; jsonPicker.click = () => { opened++; };
    importOwn.click(); await delay(0);
    assert.equal(opened, 1);
    let packageReads = 0;
    state.plugin.currentSync = Promise.resolve();
    await assert.rejects(state.plugin.configBackupDialog('restore', 'local', {
      size: 1, arrayBuffer: async () => { packageReads++; return new ArrayBuffer(1); }
    }), /请等待当前任务结束/);
    assert.equal(packageReads, 0);
    state.plugin.currentSync = undefined;
    assert.equal(exportButton.disabled, false);
    for (const value of ['onedrive', 'dropbox', 'quark', 'git']) {
      target.value = value; target.dispatchEvent(new state.window.Event('change'));
      state.settingsTab.updateStatus();
      assert.equal(exportButton.disabled, true);
      assert.equal(importButton.disabled, true);
      assert.equal(importOwn.disabled, false);
      assert.equal(connect.hidden, false);
      assert.equal(connect.getAttribute('aria-label'), value === 'git' ? 'Git 连接' : '网盘连接');
    }
    state.secrets.set(state.plugin.data.tokenSecret, 'test-github-token');
    target.dispatchEvent(new state.window.Event('change'));
    assert.equal(exportButton.disabled, false);
    assert.equal(connect.hidden, true);
    target.value = 'dropbox';
    target.dispatchEvent(new state.window.Event('change'));
    connect.click();
    await delay(20);
    assert.ok(state.settingsRoot.querySelector('[data-eg-cloud-provider]'));
  } finally { await state.close(); }
});

test('closing the export picker skips nested folders after the current directory read', async () => {
  const state = await fixture();
  try {
    let finish;
    const folders = [];
    state.plugin.engine.storage.files = Storage.prototype.files;
    const started = new Promise(resolve => {
      state.plugin.engine.storage.adapter.list = path => {
        folders.push(path);
        resolve();
        return new Promise(done => { finish = done; });
      };
    });
    const dialog = state.plugin.configBackupDialog('upload', 'local');
    await started;
    state.modals.at(-1).close();
    finish({ files: [], folders: ['.obsidian/themes'] });
    await dialog;
    assert.deepEqual(folders, ['.obsidian']);
  } finally { await state.close(); }
});

test('closing the restore picker while listing versions suppresses a late read error', async () => {
  const state = await fixture();
  try {
    let fail;
    const started = new Promise(resolve => {
      state.plugin.cloud = { configBackup: () => ({ list: () => new Promise((_, reject) => { fail = reject; resolve(); }) }) };
    });
    const opening = state.plugin.configBackupDialog('restore');
    await started;
    const modal = state.modals.at(-1);
    assert.match(modal.contentEl.textContent, /正在读取/);
    modal.close();
    fail(new Error('late backup error'));
    await opening;
    assert.ok(!state.notices.some(value => value.includes('late backup error')));
  } finally { await state.close(); }
});

test('the Git config restore picker opens before download and closing cancels the pending read', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.repository = 'example/notes';
    let fail, checkpoint;
    state.plugin.github.configPackage = (_repo, _bytes, check) => new Promise((_, reject) => {
      fail = reject; checkpoint = check;
    });
    const opening = state.plugin.configBackupDialog('restore', 'git');
    await delay(0);
    const modal = state.modals.at(-1);
    if (!modal) {
      fail(Error('late Git backup error'));
      await opening.catch(() => {});
      assert.fail('Git restore should show a loading dialog before download');
    }
    assert.match(modal.contentEl.textContent, /正在读取/);
    modal.close();
    assert.throws(checkpoint, { name: 'AbortError' });
    fail(Error('late Git backup error'));
    await opening;
    assert.ok(!state.notices.some(value => value.includes('late Git backup error')));
  } finally { await state.close(); }
});

test('the Git restore picker discards the package if the repository changes during download', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.repository = 'example/notes';
    let release;
    state.plugin.github.configPackage = () => new Promise(resolve => { release = resolve; });
    const opening = state.plugin.configBackupDialog('restore', 'git');
    state.plugin.data.settings.repository = 'example/replacement';
    release(new TextEncoder().encode('{"version":1,"objects":[]}'));
    await assert.rejects(opening, /请连接私有 GitHub 仓库/);
    assert.equal(state.modals.at(-1).modalEl.isConnected, false);
  } finally { await state.close(); }
});

test('the Git export picker rejects credentials changed after it was opened', async () => {
  const state = await fixture();
  try {
    const { plugin, secrets } = state;
    plugin.data.settings.repository = 'example/notes';
    secrets.set(plugin.data.tokenSecret, 'first-account');
    const storage = state.realEngine.storage;
    memoryAdapter(storage.adapter);
    plugin.engine.storage = storage;
    plugin.engine.transfers = state.realEngine.transfers;
    await storage.write('.obsidian/app.json', '{}');
    let networkCalls = 0;
    plugin.github.configPackage = async () => { networkCalls++; };
    await plugin.configBackupDialog('upload', 'git');
    const panel = state.modals.at(-1).contentEl;
    secrets.set(plugin.data.tokenSecret, 'second-account');
    panel.querySelector('[aria-label="导出所选"]').click();
    await delay(20);
    assert.equal(networkCalls, 0);
    assert.ok(state.notices.some(value => value.includes('GitHub 连接已变化')));
  } finally { await state.close(); }
});

test('restore can switch backup versions without listing the drive again', async () => {
  const state = await fixture();
  try {
    let listings = 0;
    state.plugin.cloud = { configBackup: () => ({ list: async () => {
      listings++;
      return ['a','b'].map((id, index) => ({ id, createdAt: index + 1, files: [{ path: id + '.json' }] }));
    } }) };
    await state.plugin.configBackupDialog('restore');
    const panel = state.modals.at(-1).contentEl;
    panel.querySelector('button').click(); await delay(0);
    assert.ok(panel.querySelector('[aria-label="a.json"]'));
    const choice = panel.querySelector('[aria-label="a.json"]');
    choice.click();
    state.plugin.currentSync = Promise.resolve();
    panel.querySelector('[aria-label="恢复所选"]').click(); await delay(0);
    assert.ok(state.notices.some(text => text.includes('请等待当前任务结束')));
    assert.ok(choice.checked && choice.isConnected);
    state.plugin.currentSync = undefined;
    panel.querySelector('[aria-label="返回备份列表"]').click(); await delay(0);
    panel.querySelectorAll('button')[1].click(); await delay(0);
    assert.ok(panel.querySelector('[aria-label="b.json"]'));
    assert.equal(listings, 1);
    state.modals.at(-1).close();
    assert.equal(panel.childElementCount, 0);
  } finally { await state.close(); }
});

test('restore appends twenty backup versions at a time and retains the count when returning', async () => {
  const state = await fixture();
  try {
    state.plugin.cloud = { configBackup: () => ({ list: async () => Array.from({length: 42}, (_, i) =>
      ({id: String(i), createdAt: i, files: Array.from({length: 23}, (_, j) => ({path: `${i}-${j}.json`}))})) }) };
    await state.plugin.configBackupDialog('restore');
    const panel = state.modals.at(-1).contentEl;
    const buttons = () => [...panel.querySelectorAll('button')];
    const active = () => panel.ownerDocument.activeElement;
    const click = element => { element.focus(); element.click(); };
    assert.equal(buttons().length, 21);
    const first = buttons()[0];
    click(buttons().at(-1)); await delay(0);
    assert.equal(buttons().length, 41); assert.equal(buttons()[0], first);
    assert.ok(active() === buttons()[20], 'focuses the first newly shown backup');
    click(buttons()[39]); await delay(0);
    const files = () => [...panel.querySelectorAll('.eg-config-files input')];
    assert.ok(active() === files()[0], 'focuses the first file when entering a backup');
    assert.equal(files().length, 20);
    click(panel.querySelector('[aria-label="显示更多文件"]')); await delay(0);
    assert.equal(files().length, 23);
    assert.ok(active() === files()[20], 'focuses the first newly shown file');
    assert.equal(panel.querySelectorAll('input:checked').length, 0);
    click(panel.querySelector('[aria-label="返回备份列表"]')); await delay(0);
    assert.equal(buttons().length, 41);
    assert.ok(active() === buttons()[39], 'restores focus to the backup that was opened');
    click(buttons().at(-1)); await delay(0);
    assert.equal(buttons().length, 42);
    assert.equal(panel.querySelector('[aria-label="显示更多版本"]'), null);
    assert.ok(active() === buttons()[40], 'keeps focus in the list on its final page');
  } finally { await state.close(); }
});

test('configuration restore explains when all versions contain only the plugin itself', async () => {
  const state = await fixture();
  try {
    state.plugin.cloud = { configBackup: () => ({ list: async () => [
      { id: 'self', createdAt: 1, files: [{ path: 'plugins/EasyNotesSync/data.json' }] }
    ] }) };
    await state.plugin.configBackupDialog('restore');
    const content = state.modals.at(-1).contentEl;
    assert.match(content.textContent, /没有可选文件/);
    assert.equal(content.querySelector('button'), null);
  } finally { await state.close(); }
});

test('configuration backup dialog uploads only checked files and restores the selected version', async () => {
  const state = await fixture();
  try {
    const uploaded = []; const restored = [];
    const backup = {
      publish: async (directory, paths) => { uploaded.push([directory, [...paths]]); },
      list: async () => [{ id: 'version-one', createdAt: 1, files: [{ path: 'app.json' }, { path: 'plugins/a/data.json' }, { path: 'plugins/easy-github/data.json' }] }],
      restore: async (id, paths) => { restored.push([id, [...paths]]); },
    };
    state.plugin.cloud = { configBackup: () => backup };
    state.plugin.engine.storage.files = async (root, skip) => {
      assert.equal(skip(root + '/plugins/EasyNotesSync'), true);
      assert.equal(skip(root + '/plugins'), true);
      return ['.obsidian/app.json', '.obsidian/plugins/a/data.json', '.obsidian/plugins/easy-github/main.js', '.obsidian/plugins/easy-github/data.json', '.obsidian/plugins/EasyNotesSync/data.json'].filter(path => !skip(path));
    };
    await state.plugin.configBackupDialog('upload');
    let modal = state.modals.at(-1);
    assert.equal(modal.contentEl.querySelector('[aria-label="plugins/easy-github/main.js"]'), null);
    assert.equal(modal.contentEl.querySelector('[aria-label="plugins/EasyNotesSync/data.json"]'), null);
    assert.equal(modal.contentEl.querySelector('[aria-label="plugins/easy-github/data.json"]'), null);
    assert.equal(modal.contentEl.querySelector('[aria-label="备份插件"]').checked, false);
    assert.equal(modal.contentEl.querySelector('[aria-label="plugins/a/data.json"]'), null);
    assert.equal(modal.contentEl.querySelector('[aria-label="app.json"]').checked, true);
    const exclusive = state.plugin.engine.exclusive.bind(state.plugin.engine);
    state.plugin.engine.exclusive = async (action, options) => { await delay(5); return exclusive(action, options); };
    const exportSelected = modal.contentEl.querySelector('[aria-label="导出所选"]');
    exportSelected.click();
    modal.contentEl.querySelector('[aria-label="app.json"]').click();
    assert.equal(exportSelected.disabled, true);
    await delay(20); assert.deepEqual(uploaded, [['.obsidian', ['app.json']]]);
    await state.plugin.configBackupDialog('restore');
    modal = state.modals.at(-1);
    modal.contentEl.querySelector('button').click(); await delay(0);
    assert.equal(modal.contentEl.querySelector('[aria-label="plugins/easy-github/data.json"]'), null);
    const choice = modal.contentEl.querySelector('[aria-label="plugins/a/data.json"]');
    const restore = modal.contentEl.querySelector('[aria-label="恢复所选"]');
    assert.equal(restore.disabled, true);
    choice.click(); assert.equal(restore.disabled, false);
    choice.click(); assert.equal(restore.disabled, true);
    choice.click(); restore.click();
    await delay(20); assert.deepEqual(restored, [['version-one', ['plugins/a/data.json']]]);
  } finally { await state.close(); }
});

test('retrying local export keeps only the files selected for the successful attempt', async () => {
  const state = await fixture();
  try {
    const storage = state.realEngine.storage, files = memoryAdapter(storage.adapter);
    state.plugin.engine.storage = storage;
    state.plugin.engine.transfers = state.realEngine.transfers;
    await storage.write('.obsidian/app.json', 'keep');
    await storage.write('.obsidian/appearance.json', 'omit on retry');
    const write = storage.write.bind(storage);
    let attempts = 0;
    storage.write = async (path, data) => {
      if (path.endsWith('.ens-config') && ++attempts === 1) throw Error('test write failure');
      await write(path, data);
    };
    await state.plugin.configBackupDialog('upload', 'local');
    const panel = state.modals.at(-1).contentEl;
    const submit = panel.querySelector('[aria-label="导出所选"]');
    submit.click(); await delay(30);
    assert.match(state.notices.at(-1), /test write failure/);
    panel.querySelector('[aria-label="appearance.json"]').click();
    submit.click(); await delay(30);
    const exported = [...files].find(([path]) => path.endsWith('.ens-config'));
    const objects = JSON.parse(new TextDecoder().decode(exported[1])).objects;
    assert.equal(objects.filter(([key]) => key.startsWith('config-backups/')).length, 1);
    assert.deepEqual(objects.filter(([key]) => key.startsWith('objects/')).map(([, value]) => Buffer.from(value, 'base64').toString()), ['keep']);
  } finally { await state.close(); }
});

test('plugin backup walks only eligible folders and reuses the list on reopening the checkbox', async () => {
  const state = await fixture();
  try {
    const visited = [];
    const storage = state.plugin.engine.storage;
    storage.files = Storage.prototype.files;
    const root = state.app.vault.configDir = 'custom';
    const directory = {
      custom: { files: ['custom/app.json'], folders: ['custom/plugins', 'custom/themes'] },
      'custom/themes': { files: [], folders: [] },
      'custom/plugins': { files: [], folders: ['custom/plugins/EasyNotesSync', 'custom/plugins/easy-github', 'custom/plugins/example'] },
      'custom/plugins/example': { files: ['custom/plugins/example/data.json'], folders: [] },
    };
    storage.adapter.list = async path => { visited.push(path); assert.ok(directory[path]); return directory[path]; };
    await state.plugin.configBackupDialog('upload', 'local');
    assert.deepEqual(visited, [root, 'custom/themes']);
    const panel = state.modals.at(-1).contentEl;
    const toggle = panel.querySelector('[aria-label="备份插件"]');
    toggle.click(); await delay(0);
    assert.ok(panel.querySelector('[aria-label="plugins/example/data.json"]'));
    assert.deepEqual(visited.slice(2), [root, 'custom/plugins', 'custom/plugins/example']);
    toggle.click(); toggle.click(); await delay(0);
    assert.equal(visited.length, 5);
  } finally { await state.close(); }
});

test('backup file selection spans unloaded pages and excludes plugins when switched off', async () => {
  const state = await fixture();
  try {
    const configs = Array.from({ length: 45 }, (_, i) => `config-${i}.json`);
    const files = [...configs, 'plugins/example/data.json'];
    let uploaded;
    const scans = [];
    state.plugin.engine.storage.files = async (root, skip) => {
      scans.push(!skip(root + '/plugins'));
      return files.map(path => root + '/' + path).filter(path => !skip(path));
    };
    state.plugin.cloud = { configBackup: () => ({ publish: async (_directory, paths) => { uploaded = paths; } }) };
    await state.plugin.configBackupDialog('upload');
    const panel = state.modals.at(-1).contentEl;
    const rows = () => panel.querySelectorAll('.eg-config-files input');
    const find = label => panel.querySelector(`[aria-label="${label}"]`);
    assert.equal(rows().length, 20);
    assert.deepEqual(scans, [false]);
    find('备份插件').click(); await delay(0);
    assert.deepEqual(scans, [false, true]);
    const firstRow = rows()[0];
    assert.equal(find('全选配置文件').indeterminate, true);
    find('全选配置文件').click();
    assert.equal(find('全选配置文件').indeterminate, false);
    find('显示更多文件').click(); await delay(0);
    assert.equal(rows().length, 40);
    assert.equal(rows()[0], firstRow);
    assert.equal(find('config-39.json').checked, true);
    find('config-39.json').click();
    assert.equal(find('全选配置文件').indeterminate, true);
    assert.deepEqual(scans, [false, true]);
    find('备份插件').click();
    assert.equal(rows().length, 20);
    find('导出所选').click(); await delay(20);
    assert.deepEqual([...uploaded], configs.filter(path => path !== 'config-39.json'));
  } finally { await state.close(); }
});

test('first cloud binding opens available configuration backups after releasing the sync lock', async () => {
  const state = await fixture();
  try {
    let opened = 0;
    state.plugin.cloudIdentity = 'test';
    state.plugin.cloud = { readSetup: async () => null, configBackup: () => ({ hasBackupEntries: async () => true }) };
    state.plugin.engine.storage.adapter.exists = async () => false;
    state.plugin.engine.storage.atomicJson = async () => {};
    state.plugin.configBackupDialog = async mode => { assert.equal(mode, 'restore'); assert.equal(state.plugin.engine.running, false); opened++; };
    await state.plugin.importCloudSetup(true);
    assert.equal(opened, 1);
  } finally { await state.close(); }
});

test('file edits coalesce into a Git ignore update without rescanning on every event', async () => {
  const state = await fixture();
  const originalSet = state.window.setTimeout.bind(state.window);
  const originalClear = state.window.clearTimeout.bind(state.window);
  try {
    const callbacks = new Map(); let next = 100000;
    state.window.setTimeout = (callback, milliseconds, ...args) => {
      if (milliseconds !== 2000) return originalSet(callback, milliseconds, ...args);
      const id = ++next; callbacks.set(id, callback); return id;
    };
    state.window.clearTimeout = id => { if (!callbacks.delete(id)) originalClear(id); };
    state.plugin.data.settings.storageRules = [{ id: 'cloud', name: '视频', pattern: '**/*.mp4', channel: 'cloud', enabled: true }];
    const calls = [];
    state.plugin.engine.refreshRoutingPaths = async paths => { calls.push([...paths]); };
    state.modify(); state.modify();
    assert.equal(callbacks.size, 1);
    const [id, callback] = [...callbacks.entries()][0]; callbacks.delete(id); callback();
    await delay(10); assert.deepEqual(calls, [['note.md']]);
  } finally {
    state.window.setTimeout = originalSet; state.window.clearTimeout = originalClear;
    await state.close();
  }
});

test('failed incremental Git ignore writes retry once and keep both rename paths', async () => {
  const state = await fixture();
  const originalSet = state.window.setTimeout.bind(state.window);
  const originalClear = state.window.clearTimeout.bind(state.window);
  try {
    const callbacks = new Map(), calls = [], reports = [];
    let next = 100000, fail = true;
    state.window.setTimeout = (callback, milliseconds, ...args) => {
      if (milliseconds !== 2000 && milliseconds !== 5000) return originalSet(callback, milliseconds, ...args);
      const id = ++next;
      callbacks.set(id, { callback, milliseconds });
      return id;
    };
    state.window.clearTimeout = id => { if (!callbacks.delete(id)) originalClear(id); };
    const run = async milliseconds => {
      assert.equal(callbacks.size, 1);
      const [id, pending] = [...callbacks.entries()][0];
      assert.equal(pending.milliseconds, milliseconds);
      callbacks.delete(id);
      pending.callback();
      await delay(5);
    };
    const p = state.plugin;
    p.data.settings.storageRules = [{ id: 'cloud', name: '视频', pattern: '**/*.mp4', channel: 'cloud', enabled: true }];
    p.engine.refreshRoutingPaths = async paths => {
      calls.push([...paths]);
      if (fail) throw Error('busy');
    };
    p.engine.report = value => reports.push(value);
    state.events.get('rename')({ path: 'new.mp4' }, 'old.mp4');
    await run(2000);
    await run(5000);
    assert.equal(callbacks.size, 0);
    assert.deepEqual(calls, [['old.mp4', 'new.mp4'], ['old.mp4', 'new.mp4']]);
    assert.equal(reports.length, 1);
    fail = false;
    state.events.get('modify')({ path: 'edited.md' });
    await run(2000);
    assert.deepEqual(calls.at(-1), ['old.mp4', 'new.mp4', 'edited.md']);
  } finally {
    state.window.setTimeout = originalSet;
    state.window.clearTimeout = originalClear;
    await state.close();
  }
});

test('startup file enumeration skips routing work and live file creation invalidates caches', async () => {
  const state = await fixture();
  try {
    const invalidated = [];
    state.plugin.engine.invalidateFile = path => invalidated.push(path);
    for (let i = 0; i < 1000; i++) state.events.get('create')?.({ path: `existing-${i}.md` });
    assert.deepEqual(invalidated, []);
    state.events.get('modify')({ path: 'changed-during-load.md' });
    state.events.get('layout-ready')();
    state.events.get('create')({ path: 'new.md' });
    assert.deepEqual(invalidated, ['changed-during-load.md', 'new.md']);
  } finally { await state.close(); }
});

test('internal synchronization files do not invalidate the cloud note cache', async () => {
  const state = await fixture();
  try {
    const invalidated = [];
    state.plugin.cloud = { invalidate: path => invalidated.push(path) };
    state.events.get('modify')({ path: '.easy-github/cloud-downloads/item/0' });
    state.events.get('modify')({ path: '.obsidian/plugins/easy-github/data.json' });
    state.events.get('modify')({ path: 'note.md' });
    assert.deepEqual(invalidated, ['note.md']);
  } finally { await state.close(); }
});

test('a parent repository can sync other files while a tracked file awaits migration', async () => {
  const state = await fixture();
  try {
    const { plugin } = state;
    const calls = [], records = [];
    plugin.saveRecord = async record => { records.push({ ...record }); };
    plugin.data.settings.parentBinding = { root: 'parent', prefix: 'notes', remote: 'origin', remoteBranch: 'main' };
    plugin.engine.routedTracked = async () => [{ path: 'video.mp4', channel: 'cloud' }];
    plugin.engine.migrateTracked = async () => assert.fail('Parent file should stay tracked');
    plugin.engine.sync = async () => { calls.push('git'); };
    plugin.engine.storage.atomicJson = async () => {};
    plugin.engine.cloudOwned = new Set();
    const handoff = { path: 'incoming.md', oid: 'a'.repeat(64), commit: 'b'.repeat(40) };
    plugin.engine.adoptPreparedParentHandoff = async candidate => { assert.deepEqual(candidate, handoff); calls.push('adopt'); };
    plugin.cloud = { needsSync: async () => true, sync: async () => { calls.push('cloud'); }, ownedPaths: async () => [],
      pendingGitHandoffs: async () => [handoff] };
    await plugin.synchronize(false);
    await plugin.synchronize(true);
    assert.deepEqual(calls, ['cloud', 'adopt', 'git', 'cloud', 'adopt', 'git']);
    assert.match(plugin.engine.status, /待迁移文件已跳过/);
    assert.equal(records.at(-1).result, 'success');
    assert.equal(records.at(-1).operation, '已暂缓迁移 1 个文件');
    assert.equal(records.at(-1).path, 'video.mp4');
    plugin.engine.adoptPreparedParentHandoff = async () => { throw new Error('本机文件已变化'); };
    await plugin.synchronize(true);
    assert.equal(records.at(-1).result, 'failure');
    assert.equal(records.at(-1).operation, '接收网盘迁回 Git 的文件');
    assert.equal(records.at(-1).path, 'incoming.md');
  } finally { await state.close(); }
});

for (const scenario of ['normal', 'stale', 'cloud changes']) test(`manual parent Git-to-cloud migration verifies the upload before removing Git ownership, ${scenario}`, async () => {
  const state = await fixture();
  try {
    const { plugin } = state, { engine } = plugin;
    const calls = [], stored = new Map();
    const stale = scenario === 'stale';
    let unseenCloudChanges = scenario === 'cloud changes';
    const path = 'video.mp4', head = 'a'.repeat(40), commit = 'b'.repeat(40), gitBlob = 'c'.repeat(40), oid = 'd'.repeat(64);
    const announcement = { path, head, commit, gitBlob, oid, size: 100 };
    let localHead = head;
    plugin.data.settings.parentBinding = { root: 'parent', prefix: 'notes', remote: 'origin', remoteBranch: 'main' };
    plugin.confirmTrackedMigration = async () => { calls.push('confirm'); return true; };
    engine.parentAdoptHandoff = async () => {};
    engine.parentPushHandoff = async () => {};
    engine.routedTracked = async () => [{ path, channel: 'cloud' }];
    engine.cloudOwned = new Set();
    engine.head = async () => localHead;
    engine.prepareParentCloudRemoval = async () => ({ head, commit, gitBlob });
    engine.storage.atomicJson = async (key, value) => { stored.set(key, value); };
    engine.storage.json = async key => stored.get(key) ?? null;
    engine.storage.remove = async key => { stored.delete(key); };
    engine.pushPreparedCloudGitCommit = async (removal, verify) => {
      assert.equal(removal.direction, 'remove');
      await verify(); calls.push('push');
      if (stale) throw Object.assign(new Error('remote advanced'), { code: 'CLOUD_GIT_BASE_CHANGED' });
    };
    engine.adoptPreparedParentRemoval = async (_removal, verify) => {
      if (stale) throw Object.assign(new Error('removal not pushed'), { code: 'CLOUD_GIT_HANDOFF_NOT_PUSHED' });
      await verify(); calls.push('adopt'); localHead = commit;
    };
    engine.verifyPushedParentCloudRemoval = async () => localHead === commit;
    engine.invalidateFile = () => {};
    engine.sync = async () => { calls.push('git'); };
    plugin.cloud = {
      gitRemovalsForCommits: async () => [],
      announceGitRemoval: async () => { calls.push('announce'); return announcement; },
      stageVerifiedFile: async (_path, expected) => { assert.equal(expected, oid); calls.push('verify source'); },
      verifyGitRemovalObject: async () => { calls.push('verify cloud'); },
      publishGitRemoval: async (_commit, verify) => {
        assert.ok(await verify(announcement)); calls.push('publish');
        if (unseenCloudChanges) throw Object.assign(new Error('cloud changed'), { code: 'CLOUD_HANDOFF_SYNC_REQUIRED' });
      },
      sync: async options => {
        if (unseenCloudChanges) assert.ok(options.skipLocal.has(path));
        unseenCloudChanges = false;
        calls.push('cloud');
      },
      pendingGitHandoffs: async () => [], ownedPaths: async () => stale ? [] : [path],
    };
    await plugin.synchronize(true);
    assert.deepEqual(calls, ['confirm', 'announce', 'verify source', 'push',
      ...(stale ? [] : ['verify cloud', 'adopt', 'publish']), 'cloud', ...(scenario === 'cloud changes' ? ['publish'] : []), 'git']);
    assert.equal(engine.cloudOwned.has(path), !stale);
    assert.ok(![...stored.keys()].some(key => key.includes('git-cloud-handoff-')));
  } finally { await state.close(); }
});

test('a tracked cloud file is uploaded before Git untracking and synchronization', async () => {
  const state = await fixture();
  try {
    const calls = [];
    state.plugin.confirmTrackedMigration = async () => true;
    state.plugin.engine.routedTracked = async () => [{ path: 'video.mp4', channel: 'cloud' }];
    state.plugin.engine.migrateTracked = async paths => { calls.push(`migrate:${paths.join(',')}`); };
    state.plugin.engine.sync = async () => { calls.push('git'); };
    state.plugin.engine.storage.atomicJson = async () => {};
    state.plugin.engine.cloudOwned = new Set();
    state.plugin.cloud = { blockedPaths: new Set(), stageFile: async path => { calls.push(`stage:${path}`); },
      sync: async () => { calls.push('cloud'); }, ownedPaths: async () => [] };
    await state.plugin.synchronize(true);
    assert.deepEqual(calls, ['stage:video.mp4', 'migrate:video.mp4', 'cloud', 'git']);
  } finally { await state.close(); }
});

test('sync recovery distinguishes remote branches on the same local branch', async () => {
  const state = await fixture();
  try {
    const { plugin } = state;
    const settings = plugin.data.settings;
    Object.assign(settings, { repositoryMode: 'existing', branch: 'main', existingRemote: 'origin', existingRemoteBranch: 'main' });
    const initial = plugin.syncDestinationId();
    settings.existingRemoteBranch = 'review';
    assert.notEqual(plugin.syncDestinationId(), initial);
    settings.existingRemoteBranch = 'main';
    assert.equal(plugin.syncDestinationId(), initial);
    settings.existingRemote = 'mirror';
    assert.notEqual(plugin.syncDestinationId(), initial);
  } finally { await state.close(); }
});

for (const advanced of [false, true]) test(`manual parent migration adopts the pushed commit before publishing the cloud handoff, remote advanced=${advanced}`, async () => {
  const state = await fixture();
  try {
    const { plugin } = state, { engine } = plugin;
    const calls = [], files = new Map();
    const head = 'a'.repeat(40), commit = 'b'.repeat(40), oid = 'c'.repeat(64), path = 'note.md';
    const prepared = { head, commit, oid, path };
    let currentHead = head;
    plugin.data.settings.parentBinding = { root: 'parent', prefix: 'notes', remote: 'origin', remoteBranch: 'main' };
    engine.parentAdoptHandoff = async () => {};
    engine.parentPushHandoff = async () => {};
    engine.head = async () => currentHead;
    engine.cloudOwned = new Set([path]);
    engine.cloudToGitCandidates = async () => [path];
    engine.prepareCloudGitCommit = async () => ({ head, commit });
    engine.pushPreparedCloudGitCommit = async (_prepared, check) => {
      await check(); calls.push('push');
      if (advanced) throw Object.assign(new Error('remote advanced after push'), { code: 'CLOUD_GIT_BASE_CHANGED' });
    };
    engine.adoptPreparedParentHandoff = async candidate => { assert.deepEqual({ ...candidate }, prepared); currentHead = commit; calls.push('adopt'); };
    engine.verifyCloudGitHandoff = async () => currentHead === commit;
    engine.verifyPushedCloudGitHandoff = async () => currentHead === commit;
    engine.containsCloudGitCommit = async () => currentHead === commit;
    engine.storage.atomicJson = async (key, value) => { files.set(key, value); };
    engine.storage.json = async key => files.get(key) ?? null;
    engine.storage.remove = async key => { files.delete(key); };
    engine.sync = async () => { calls.push('git'); };
    plugin.confirmCloudGitMigration = async () => { calls.push('confirm'); return true; };
    plugin.cloud = {
      ownedPaths: async () => [path], prepareGitHandoff: async () => [{ oid }],
      publishGitHandoff: async (_paths, chosen, verify) => { assert.equal(await verify(path, oid, chosen), true); calls.push('publish'); },
      pendingGitHandoffs: async () => [{ path, oid, commit }],
      sync: async () => { calls.push('cloud'); },
    };
    await plugin.synchronize(true);
    assert.deepEqual(calls, ['confirm', 'push', 'adopt', 'publish', 'cloud', 'git']);
  } finally { await state.close(); }
});

test('a confirmed cloud-to-Git migration resumes after a plugin restart', async () => {
  const first = await fixture(), reopened = await fixture();
  try {
    const calls = [];
    const head = 'a'.repeat(40), commit = 'b'.repeat(40), oid = 'c'.repeat(64);
    const files = new Map();
    let currentHead = head;
    let readyChecks = 0;
    let published = false;
    for (const { plugin } of [first, reopened]) {
      const { engine } = plugin;
      engine.head = async () => currentHead;
      engine.cloudOwned = new Set(['dirty.md', 'note.md']);
      engine.invalidateFile = path => assert.equal(path, 'note.md');
      engine.cloudToGitCandidates = async () => ['dirty.md', 'note.md'];
      engine.prepareCloudGitCommit = async () => ({ head, commit });
      engine.pushPreparedCloudGitCommit = async () => { calls.push('push'); };
      engine.verifyCloudGitHandoff = async () => currentHead === commit;
      engine.verifyPushedCloudGitHandoff = async () => currentHead === commit;
      engine.containsCloudGitCommit = async () => currentHead === commit;
      engine.sync = async () => { calls.push('git'); currentHead = commit; };
      engine.storage.atomicJson = async (path, value) => files.set(path, structuredClone(value));
      engine.storage.json = async path => files.get(`${path}.tmp`) ?? files.get(path) ?? null;
      engine.storage.remove = async path => files.delete(path);
      plugin.confirmCloudGitMigration = async path => { assert.equal(path, 'note.md'); calls.push('confirm'); return true; };
      plugin.cloud = {
        ownedPaths: async () => published ? ['dirty.md'] : ['dirty.md', 'note.md'],
        releaseVerifiedGitHandoffs: async verify => published && await verify('note.md', oid, commit) ? ['note.md'] : [],
        prepareGitHandoff: async ([path]) => {
          if (path === 'dirty.md') throw Object.assign(new Error('unsynced'), { code: 'CLOUD_HANDOFF_FILE_NOT_READY' });
          readyChecks++;
          return [{ oid }];
        },
        needsSync: async () => false,
        sync: async () => {
          assert.equal(engine.cloudOwned.has('note.md'), false);
          calls.push('cloud');
        },
        publishGitHandoff: async (_paths, id, verify) => {
          assert.equal(id, commit);
          assert.equal(await verify('note.md', oid, commit), true);
          calls.push('publish');
          if (plugin === first.plugin) throw new Error('upload interrupted');
          published = true;
        },
      };
    }
    await first.plugin.synchronize(true);
    assert.deepEqual(calls, ['confirm', 'push', 'git', 'publish']);
    const journal = [...files.keys()].find(path => path.includes('cloud-git-handoff-'));
    assert.ok(journal);
    files.set(`${journal}.tmp`, files.get(journal));
    files.delete(journal);
    await reopened.plugin.synchronize(false);
    assert.deepEqual(calls, ['confirm', 'push', 'git', 'publish', 'publish', 'cloud']);
    assert.equal(readyChecks, 1);
    assert.ok(![...files.keys()].some(path => path.includes('cloud-git-handoff-')));
  } finally { await first.close(); await reopened.close(); }
});

for (const reason of ['CLOUD_GIT_BASE_CHANGED', 'CLOUD_HANDOFF_FILE_NOT_READY']) test(`a deferred cloud-to-Git migration does not block regular synchronization, reason=${reason}`, async () => {
  const state = await fixture();
  try {
    const { plugin } = state, calls = [], records = [];
    plugin.saveRecord = async record => { records.push({ ...record }); };
    const { engine } = plugin;
    const handoff = { path: 'note.md', oid: 'a'.repeat(64), head: 'head', commit: 'b'.repeat(40) };
    engine.storage.json = async path => path.includes('cloud-git-handoff-') ? handoff : null;
    engine.storage.atomicJson = async () => {};
    engine.storage.remove = async path => { if (!path.endsWith('.tmp')) calls.push('clear migration'); };
    engine.pushPreparedCloudGitCommit = async () => {
      calls.push('push migration');
      throw Object.assign(new Error('migration preflight stopped'), { code: reason });
    };
    engine.verifyCloudGitHandoff = async () => false;
    engine.containsCloudGitCommit = async () => false;
    engine.cloudOwned = new Set(['note.md']);
    engine.sync = async () => { calls.push('git'); };
    plugin.cloud = { sync: async () => { calls.push('cloud'); }, ownedPaths: async () => ['note.md'],
      publishGitHandoff: async () => { calls.push('publish'); } };
    await plugin.synchronize(true);
    assert.deepEqual(calls, ['push migration', 'git', 'clear migration', 'cloud']);
    assert.ok(engine.cloudOwned.has('note.md'));
    assert.equal(records.at(-1).path, 'note.md');
    assert.equal(records.at(-1).result, 'success');
  } finally { await state.close(); }
});

test('cloud synchronization keeps its original connection for recovery after a switch', async () => {
  const state = await fixture();
  try {
    let enter, release;
    const started = new Promise(resolve => { enter = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    state.plugin.engine.routedTracked = async () => [];
    state.plugin.engine.storage.atomicJson = async () => {};
    state.plugin.engine.cloudOwned = new Set();
    state.plugin.cloud = { blockedPaths: new Set(), sync: async () => {
      enter(); await gate; throw new Error('原网盘连接已变化');
    }, ownedPaths: async () => ['old-attachment.bin'] };
    const pending = state.plugin.synchronize(true); await started;
    state.plugin.cloud = undefined; release(); await pending;
    assert.equal(state.plugin.engine.cloudOwned.has('old-attachment.bin'), true);
    assert.ok(state.notices.some(text => text.includes('原网盘连接已变化')));
  } finally { await state.close(); }
});

test('selecting a GitHub repository stops if its authorization changes during local checks', async () => {
  const state = await fixture();
  try {
    state.plugin.data.settings.repository = '';
    state.secrets.set(state.plugin.data.tokenSecret, 'old');
    let entered, release;
    const started = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    state.plugin.engine.hasHistory = async () => { entered(); await gate; return false; };
    const previous = state.plugin.data.settings.repository;
    const pending = state.settingsTab.select({ full_name: 'owner/new-repo', default_branch: 'main' });
    await started; state.secrets.set(state.plugin.data.tokenSecret, 'new'); release();
    await assert.rejects(pending, /连接已变化/);
    assert.equal(state.plugin.data.settings.repository, previous);
  } finally { await state.close(); }
});

test('switching clouds before a completed cloud task prevents Git synchronization', async () => {
  const state = await fixture();
  try {
    let enter, release; let gitCalls = 0;
    const started = new Promise(resolve => { enter = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    state.plugin.engine.routedTracked = async () => [];
    state.plugin.engine.storage.atomicJson = async () => {};
    state.plugin.engine.sync = async () => { gitCalls++; };
    state.plugin.engine.cloudOwned = new Set();
    state.plugin.cloud = { blockedPaths: new Set(), sync: async () => { enter(); await gate; }, ownedPaths: async () => [] };
    const pending = state.plugin.synchronize(true); await started;
    state.plugin.cloud = undefined; release(); await pending;
    assert.equal(gitCalls, 0);
    assert.ok(state.notices.some(text => text.includes('网盘连接已变化')), JSON.stringify(state.notices));
  } finally { await state.close(); }
});

test('remote cloud migration fetches Git first when the old Git version blocks the cloud path', async () => {
  const state = await fixture();
  try {
    const calls = []; let attempt = 0;
    state.plugin.engine.sync = async () => { calls.push('git'); };
    state.plugin.engine.storage.atomicJson = async () => {};
    state.plugin.engine.cloudOwned = new Set();
    state.plugin.cloud = { blockedPaths: new Set(), sync: async () => {
      calls.push('cloud'); if (!attempt++) throw Object.assign(new Error('tracked'), { code: 'GIT_CLOUD_OWNERSHIP' });
    }, ownedPaths: async () => [] };
    await state.plugin.synchronize(true);
    assert.deepEqual(calls, ['cloud', 'git', 'cloud']);
  } finally { await state.close(); }
});

test('a failed cloud upload leaves tracked Git files unmigrated', async () => {
  const state = await fixture();
  try {
    let migrated = false;
    state.plugin.confirmTrackedMigration = async () => true;
    state.plugin.engine.routedTracked = async () => [{ path: 'video.mp4', channel: 'cloud' }];
    state.plugin.engine.migrateTracked = async () => { migrated = true; };
    state.plugin.cloud = { stageFile: async () => { throw new Error('offline'); } };
    await state.plugin.synchronize(true);
    assert.equal(migrated, false); assert.ok(state.notices.some(text => text.includes('offline')));
  } finally { await state.close(); }
});

test('tracked file migration waits for confirmation that other devices were updated', async () => {
  const state = await fixture();
  try {
    let migrated = false; let uploaded = false;
    state.plugin.engine.routedTracked = async () => [{ path: 'video.mp4', channel: 'cloud' }];
    state.plugin.engine.migrateTracked = async () => { migrated = true; };
    state.plugin.cloud = { stageFile: async () => { uploaded = true; } };
    const pending = state.plugin.synchronize(true);
    await delay(20);
    const dialog = state.modals.at(-1);
    assert.match(dialog.contentEl.textContent, /旧版可能将此变更识别为删除/);
    assert.match(dialog.contentEl.textContent, /video\.mp4/);
    [...dialog.contentEl.querySelectorAll('button')].find(item => item.textContent === '暂不迁移').click();
    await pending;
    assert.equal(migrated, false); assert.equal(uploaded, false);
    assert.ok(state.notices.some(text => text.includes('手动同步确认')));
  } finally { await state.close(); }
});

test('automatic sync does not migrate tracked files without confirmation', async () => {
  const state = await fixture();
  try {
    let migrated = false; let records = 0;
    state.plugin.records.save = async () => { records++; };
    state.plugin.data.settings.retryPending = true;
    state.plugin.engine.routedTracked = async () => [{ path: 'video.mp4', channel: 'cloud' }];
    state.plugin.engine.migrateTracked = async () => { migrated = true; };
    await state.plugin.synchronize(false);
    await state.plugin.synchronize(false);
    assert.equal(migrated, false); assert.equal(state.modals.length, 0);
    assert.equal(records, 0);
    assert.match(state.plugin.engine.status, /手动同步确认/);
  } finally { await state.close(); }
});

test('confirmed migration stages cloud content before removing it from Git', async () => {
  const state = await fixture();
  try {
    const calls = [];
    state.plugin.engine.routedTracked = async () => [{ path: 'video.mp4', channel: 'cloud' }];
    state.plugin.engine.migrateTracked = async () => { calls.push('migrate'); };
    state.plugin.engine.sync = async () => { calls.push('git'); };
    state.plugin.engine.storage.atomicJson = async () => {};
    state.plugin.engine.cloudOwned = new Set();
    state.plugin.cloud = { blockedPaths: new Set(), stageFile: async () => { calls.push('stage'); },
      sync: async () => { calls.push('cloud'); }, ownedPaths: async () => [] };
    const pending = state.plugin.synchronize(true);
    await delay(20);
    const dialog = state.modals.at(-1);
    [...dialog.contentEl.querySelectorAll('button')].find(item => item.textContent === '其他设备已更新，继续').click();
    await pending;
    assert.deepEqual(calls, ['stage', 'migrate', 'cloud', 'git']);
  } finally { await state.close(); }
});

test('an interrupted Git transaction continues before starting another file migration', async () => {
  const state = await fixture();
  try {
    const calls = []; let attempt = 0;
    state.setTransaction({ phase: 'merge', conflicts: [] });
    state.plugin.engine.routedTracked = async () => { calls.push('scan'); return [{ path: 'video.mp4', channel: 'cloud' }]; };
    state.plugin.engine.migrateTracked = async () => { calls.push('migrate'); };
    state.plugin.engine.sync = async () => { calls.push('git'); state.setTransaction(null); };
    state.plugin.engine.storage.atomicJson = async () => {};
    state.plugin.engine.cloudOwned = new Set();
    state.plugin.cloud = { blockedPaths: new Set(), sync: async () => {
      calls.push('cloud'); if (!attempt++) throw Object.assign(new Error('tracked'), { code: 'GIT_CLOUD_OWNERSHIP' });
    }, ownedPaths: async () => [] };
    await state.plugin.synchronize(true);
    assert.deepEqual(calls, ['cloud', 'git', 'cloud']);
  } finally { await state.close(); }
});
test('a quiet automatic check updates only the visible remote check time', async () => {
  const state = await fixture();
  try {
    const { plugin, view } = state;
    plugin.engine.needsSync = async () => false;
    let snapshotReads = 0;
    plugin.engine.state = async () => { snapshotReads++; throw new Error('Unexpected overview reload'); };
    plugin.engine.remoteCheckTime = async () => Date.UTC(2024, 0, 15, 12);
    plugin.engine.sync = async () => assert.fail('An unchanged branch should not sync');
    const summary = view.contentEl.querySelector('.eg-summary');
    await plugin.synchronize(false);
    await delay(20);
    assert.match(view.contentEl.textContent, /远程检查时间/);
    assert.equal(view.contentEl.querySelector('.eg-summary'), summary);
    assert.equal(snapshotReads, 0);
  } finally { await state.close(); }
});

test('opening and refreshing the sync overview leaves local changes unscanned until requested', async () => {
  const state = await fixture();
  try {
    assert.equal(state.view.contentEl.querySelector('.eg-workspace'), null);
    let scans = 0;
    state.plugin.engine.changes = async () => { scans++; return []; };
    state.view.refreshFiles(); await delay(20);
    assert.equal(scans, 0);
    [...state.view.contentEl.querySelectorAll('button')].find(button => button.textContent === '查看本地改动').click();
    await delay(20);
    assert.equal(scans, 1);
    assert.match(state.view.contentEl.textContent, /本地修改已保存/);
  } finally { await state.close(); }
});
