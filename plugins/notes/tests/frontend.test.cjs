'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { reported } = require('./reporter.cjs');
const { fixture, createDocument, flush, click } = require('./ui-fixture.cjs');

const loadActivate = () => import('../src/main.js').then(module => module.activate);

function sessionView(overrides = {}) {
  return {
    sessionId: 'sess-1',
    kind: 'teaching',
    title: 'Fractions lesson',
    transcript: [
      { id: 'm-1', role: 'user', parts: [{ type: 'text', text: 'Explain fractions.' }] },
      { id: 'm-2', role: 'assistant', parts: [{ type: 'text', text: 'A half plus a half is one.' }] },
    ],
    ...overrides,
  };
}

const dialogOf = document => document.querySelector('[role="dialog"]');
const titlesOf = f => [...f.app.querySelectorAll('.nt-item-title')].map(node => node.textContent);

function openNoteMenu(f, document, title) {
  const item = [...f.app.querySelectorAll('.nt-item')].find(node => node.querySelector('.nt-item-title')?.textContent === title);
  assert.ok(item, `Missing note item: ${title}`);
  // 行菜单触发按钮是图标按钮：语义化 label 取代旧的「⋯」文本。
  const trigger = item.querySelector(`button[aria-label="Note actions for ${title}"]`);
  assert.ok(trigger, `Missing the note menu trigger: ${title}`);
  assert.ok(trigger.querySelector('svg'), 'The note menu trigger must carry an inline SVG icon.');
  trigger.click();
  const menu = document.querySelector('[role="menu"]');
  assert.ok(menu, `The note menu did not open: ${title}`);
  return menu;
}

function openFolderMenu(f, document, name) {
  const row = [...f.app.querySelectorAll('[data-fixture-row]')].find(node => node.querySelector(`button[aria-label="Folder actions for ${name}"]`));
  assert.ok(row, `Missing folder row: ${name}`);
  row.querySelector(`button[aria-label="Folder actions for ${name}"]`).click();
  const menu = document.querySelector('[role="menu"]');
  assert.ok(menu, `The folder menu did not open: ${name}`);
  return menu;
}

async function createNote(f, document, title, body) {
  click(f.app, 'New note');
  await flush();
  const dialog = dialogOf(document);
  assert.ok(dialog, 'The new-note dialog is missing.');
  dialog.querySelector('input').value = title;
  dialog.querySelector('textarea').value = body;
  click(dialog, 'Save note');
  await flush();
  await flush();
}

reported(test, 'ST-S01-01', '会话顶栏捕获到笔记列表', async () => {
  const document = createDocument();
  const f = fixture(document);
  const activate = await loadActivate();
  activate(f.ctx);
  f.mount();
  await flush();

  const action = [...f.actions].find(entry => entry.id === 'capture-note');
  assert.ok(action, 'The capture action is not registered.');
  action.run({ surface: 'session', placement: 'top-bar', view: sessionView() });
  await flush();

  const dialog = dialogOf(document);
  assert.ok(dialog, 'The capture dialog is missing.');
  assert.equal(dialog.getAttribute('aria-label'), 'Save note from session');
  assert.equal(dialog.querySelector('textarea').value, 'A half plus a half is one.');
  dialog.querySelector('input').value = 'Fractions';
  click(dialog, 'Save note');
  await flush();
  await flush();

  const note = f.store.state.notes[0];
  assert.equal(note.title, 'Fractions');
  assert.equal(note.body, 'A half plus a half is one.');
  assert.equal(note.source.kind, 'session');
  assert.equal(note.source.session_id, 'sess-1');
  assert.equal(note.source.message_id, 'm-2');
  assert.equal(note.source.session_title, 'Fractions lesson');

  assert.deepEqual(titlesOf(f), ['Fractions']);
  const badges = [...f.app.querySelectorAll('.nt-badge')].map(node => node.textContent.trim());
  assert.ok(badges.includes('Session'), `Missing the session badge: ${JSON.stringify(badges)}`);
  f.dispose();
});

reported(test, 'ST-S01-03', '停用后无残留入口且数据保留', async () => {
  const document = createDocument();
  const f = fixture(document);
  const activate = await loadActivate();
  activate(f.ctx);
  f.mount();
  await flush();
  await createNote(f, document, 'Kept', 'kept body');

  // 三个动作：打开笔记库、会话捕获、笔记库内新建；两个显式放置。
  assert.equal(f.actions.size, 3);
  assert.equal(f.placements.size, 2);
  assert.equal(f.views.size, 1);
  // 快捷键按作用域拆分：侧栏入口不绑定快捷键，捕获与新建各自带默认键。
  const shortcutOf = id => [...f.actions].find(entry => entry.id === id)?.shortcut;
  assert.equal(shortcutOf('open-notes'), undefined);
  assert.deepEqual(shortcutOf('capture-note'), { scope: { sessions: ['teaching', 'practice'] }, defaultBinding: 'mod+shift+s' });
  assert.deepEqual(shortcutOf('new-note'), { scope: { views: ['library'] }, defaultBinding: 'mod+shift+n' });
  assert.ok(f.app.querySelector('.nt-library'));

  f.unmount();
  f.dispose();
  await flush();

  // Every registration is withdrawn, so the host resolves no action, no
  // placement and no view id for this plugin any more.
  assert.equal(f.actions.size, 0);
  assert.equal(f.placements.size, 0);
  assert.equal(f.views.size, 0);
  assert.equal(f.app.querySelector('.nt-library'), null);
  assert.equal(document.querySelector('[role="dialog"]'), null);
  // The ledger is the source of truth: deactivating the plugin keeps the notes.
  assert.equal(f.store.state.notes.length, 1);
  assert.equal(f.store.state.notes[0].title, 'Kept');
});

reported(test, 'ST-S01-05', '文件夹归类与筛选', async () => {
  const document = createDocument();
  const f = fixture(document);
  const activate = await loadActivate();
  activate(f.ctx);
  f.mount();
  await flush();

  click(f.app, 'New folder');
  await flush();
  const folderDialog = dialogOf(document);
  assert.ok(folderDialog, 'The new-folder dialog is missing.');
  folderDialog.querySelector('input').value = 'Algebra';
  click(folderDialog, 'Create');
  await flush();
  await flush();
  const folder = f.store.state.folders[0];
  assert.equal(folder.name, 'Algebra');

  await createNote(f, document, 'Rule', 'rule body');
  await createNote(f, document, 'Proof', 'proof body');
  await createNote(f, document, 'Loose', 'loose body');
  assert.equal(f.store.state.notes.length, 3);

  for (const title of ['Rule', 'Proof']) {
    const menu = openNoteMenu(f, document, title);
    click(menu, 'Move to folder');
    await flush();
    const moveDialog = dialogOf(document);
    assert.ok(moveDialog, 'The move dialog is missing.');
    const select = moveDialog.querySelector('select');
    assert.ok(select, 'The folder select is missing.');
    select.value = folder.id;
    click(moveDialog, 'Move note');
    await flush();
    await flush();
  }
  assert.equal(f.store.state.notes.filter(note => note.folder_id === folder.id).length, 2);
  assert.equal(f.store.state.notes.filter(note => note.folder_id === null).length, 1);

  const row = f.app.querySelector(`[data-fixture-row="folder:${folder.id}"]`);
  assert.ok(row, 'The folder row is missing from the tree.');
  assert.ok(row.textContent.includes('Algebra'));
  const allRow = f.app.querySelector('[data-fixture-row="folder:all"]');
  assert.equal(allRow.querySelector('[data-fixture-cell="count"]').textContent, '3');

  // The folder row menu renames the folder in place.
  click(openFolderMenu(f, document, 'Algebra'), 'Rename folder');
  await flush();
  let dialog = dialogOf(document);
  assert.ok(dialog, 'The rename dialog is missing.');
  dialog.querySelector('input').value = 'Geometry';
  click(dialog, 'Save');
  await flush();
  await flush();
  assert.equal(f.store.state.folders[0].name, 'Geometry');
  const renamed = f.app.querySelector(`[data-fixture-row="folder:${folder.id}"]`);
  assert.ok(renamed.textContent.includes('Geometry'));

  // Selecting the folder filters the list down to the notes it holds.
  const folderButton = [...renamed.querySelectorAll('button')].find(node => node.textContent === 'Geometry');
  assert.ok(folderButton, 'The folder button is missing.');
  folderButton.click();
  await flush();
  assert.deepEqual(titlesOf(f).sort(), ['Proof', 'Rule']);

  // Remounting the view keeps the folders and the notes.
  f.unmount();
  f.mount();
  await flush();
  await flush();
  const rows = [...f.app.querySelectorAll('[data-fixture-row]')].map(node => node.getAttribute('data-fixture-row'));
  assert.ok(rows.includes(`folder:${folder.id}`));
  assert.equal(f.store.state.notes.length, 3);
  assert.equal(f.store.state.folders.length, 1);
  assert.deepEqual(titlesOf(f).sort(), ['Proof', 'Rule']);
  f.dispose();
});
