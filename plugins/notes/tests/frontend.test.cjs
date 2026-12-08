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
// 在夹具 DOM 上触发事件：linkedom 的事件类来自它自己的 window。
const fire = (document, target, type) => target.dispatchEvent(new document.defaultView.Event(type, { bubbles: true }));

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

// 立即新建：点击「New note」直接落一条笔记并进入编辑态，不再弹新建表单对话框。
// 不传 title 时保留占位标题，保存时按正文首个非空行自动补全。
async function createNote(f, document, title, body) {
  click(f.app, 'New note');
  await flush();
  await flush();
  assert.equal(dialogOf(document), null, 'The New note button must not open a dialog any more.');
  const area = f.app.querySelector('.nt-editor-textarea');
  assert.ok(area, 'The immediate new note must open the editor.');
  area.value = body;
  fire(document, area, 'input');
  await flush();
  if (title !== undefined) {
    const titleInput = f.app.querySelector('.nt-title');
    assert.ok(titleInput, 'The editor title input is missing.');
    titleInput.value = title;
    fire(document, titleInput, 'input');
    await flush();
  }
  click(f.app, 'Save');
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

  // 先建一个文件夹，供捕获对话框选择归属。
  click(f.app, 'New folder');
  await flush();
  const folderDialog = dialogOf(document);
  assert.ok(folderDialog, 'The new-folder dialog is missing.');
  folderDialog.querySelector('input').value = 'Algebra';
  click(folderDialog, 'Create');
  await flush();
  await flush();
  const folder = f.store.state.folders[0];

  const action = [...f.actions].find(entry => entry.id === 'capture-note');
  assert.ok(action, 'The capture action is not registered.');
  action.run({ surface: 'session', placement: 'top-bar', view: sessionView() });
  await flush();

  const dialog = dialogOf(document);
  assert.ok(dialog, 'The capture dialog is missing.');
  assert.equal(dialog.getAttribute('aria-label'), 'Save note from session');
  assert.equal(dialog.querySelector('textarea').value, 'A half plus a half is one.');
  // 没有页面选中文本时，默认标题取会话标题。
  assert.equal(dialog.querySelector('input').value, 'Fractions lesson');
  // 捕获对话框带目标文件夹下拉。
  const target = dialog.querySelector('select');
  assert.ok(target, 'The capture dialog is missing the target folder select.');
  target.value = folder.id;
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
  assert.equal(note.folder_id, folder.id, 'The captured note must land in the chosen folder.');

  assert.deepEqual(titlesOf(f), ['Fractions']);
  const badges = [...f.app.querySelectorAll('.nt-badge')].map(node => node.textContent.trim());
  assert.ok(badges.includes('Session'), `Missing the session badge: ${JSON.stringify(badges)}`);

  // 页面选中文本优先于助手消息正文，默认标题取选中文本首行。
  const previousWindow = globalThis.window;
  globalThis.window = { getSelection: () => ({ toString: () => '# Selected heading\nSelected body line.' }) };
  try {
    action.run({ surface: 'session', placement: 'top-bar', view: sessionView() });
    await flush();
    const selectionDialog = dialogOf(document);
    assert.ok(selectionDialog, 'The capture dialog did not open for the selection.');
    assert.equal(selectionDialog.querySelector('textarea').value, '# Selected heading\nSelected body line.');
    assert.equal(selectionDialog.querySelector('input').value, 'Selected heading');
    click(selectionDialog, 'Save note');
    await flush();
    await flush();
  } finally {
    if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow;
  }
  const selected = f.store.state.notes[1];
  assert.equal(selected.source.captured_text, '# Selected heading\nSelected body line.');
  assert.equal(selected.title, 'Selected heading');

  // 没有助手消息时不报错：摘录为空、消息 id 为空串、会话标题回退。
  action.run({ surface: 'session', placement: 'top-bar', view: { sessionId: 'sess-2', kind: 'teaching', transcript: [{ id: 'm-9', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }] } });
  await flush();
  const emptyDialog = dialogOf(document);
  assert.ok(emptyDialog, 'The capture dialog did not open for the empty session.');
  assert.equal(emptyDialog.querySelector('textarea').value, '');
  assert.equal(emptyDialog.querySelector('input').value, 'Untitled session');
  click(emptyDialog, 'Save note');
  await flush();
  await flush();
  const empty = f.store.state.notes[2];
  assert.equal(empty.body, '');
  assert.equal(empty.source.message_id, '');
  assert.equal(empty.source.session_title, 'Untitled session');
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

  // 所有注册都被注销：宿主再也解析不出这个插件的动作、放置位与视图 id。
  assert.equal(f.actions.size, 0);
  assert.equal(f.placements.size, 0);
  assert.equal(f.views.size, 0);
  assert.equal(f.app.querySelector('.nt-library'), null);
  assert.equal(document.querySelector('[role="dialog"]'), null);
  // 账本是唯一事实来源：停用插件后笔记数据仍然保留。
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
  // 没有子文件夹时不渲染展开箭头。
  assert.equal(row.querySelector('button[aria-expanded]'), null, 'A leaf folder must not render a disclosure toggle.');

  // 文件夹行菜单可以就地重命名文件夹。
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

  // 选中文件夹后，列表只剩该文件夹里的笔记。
  const folderButton = [...renamed.querySelectorAll('button')].find(node => node.textContent === 'Geometry');
  assert.ok(folderButton, 'The folder button is missing.');
  folderButton.click();
  await flush();
  assert.deepEqual(titlesOf(f).sort(), ['Proof', 'Rule']);

  // 行菜单可以建子文件夹：父级预填为当前文件夹。
  click(openFolderMenu(f, document, 'Geometry'), 'New subfolder');
  await flush();
  dialog = dialogOf(document);
  assert.ok(dialog, 'The new-subfolder dialog is missing.');
  const parentSelect = dialog.querySelector('select');
  assert.ok(parentSelect, 'The new-subfolder dialog is missing the parent folder select.');
  assert.equal(parentSelect.value, folder.id, 'The parent folder must default to the current folder.');
  dialog.querySelector('input').value = 'Circles';
  click(dialog, 'Create');
  await flush();
  await flush();
  const subfolder = f.store.state.folders.find(entry => entry.name === 'Circles');
  assert.ok(subfolder, 'The subfolder was not created.');
  assert.equal(subfolder.parent_id, folder.id);

  // 把一条笔记移进子文件夹：父文件夹的计数必须含子孙文件夹的笔记。
  const menu = openNoteMenu(f, document, 'Proof');
  click(menu, 'Move to folder');
  await flush();
  const moveDialog = dialogOf(document);
  moveDialog.querySelector('select').value = subfolder.id;
  click(moveDialog, 'Move note');
  await flush();
  await flush();

  // 父文件夹行现在有子文件夹：展开箭头出现，计数含子孙；新建子文件夹后父级已自动展开。
  const parentRow = f.app.querySelector(`[data-fixture-row="folder:${folder.id}"]`);
  const toggle = parentRow.querySelector('button[aria-expanded]');
  assert.ok(toggle, 'A parent folder must render a disclosure toggle.');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true', 'Creating a subfolder must auto-expand its parent folder.');
  assert.ok(f.app.querySelector(`[data-fixture-row="folder:${subfolder.id}"]`), 'The subfolder row is missing from the tree.');
  // 折叠后再展开：子文件夹行随展开状态出现与消失。
  toggle.click();
  await flush();
  assert.equal(f.app.querySelector(`[data-fixture-row="folder:${subfolder.id}"]`), null, 'Collapsing the parent folder must hide the subfolder row.');
  f.app.querySelector(`[data-fixture-row="folder:${folder.id}"]`).querySelector('button[aria-expanded]').click();
  await flush();
  assert.ok(f.app.querySelector(`[data-fixture-row="folder:${subfolder.id}"]`), 'The subfolder row is missing from the tree.');
  assert.equal(f.app.querySelector(`[data-fixture-row="folder:${folder.id}"]`).querySelector('[data-fixture-cell="count"]').textContent, '2', 'The parent count must include the notes of its descendants.');
  assert.equal(f.app.querySelector(`[data-fixture-row="folder:${subfolder.id}"]`).querySelector('[data-fixture-cell="count"]').textContent, '1');

  // 选中父文件夹时，列表含子文件夹里的笔记。
  const parentButton = [...parentRow.querySelectorAll('button')].find(node => node.textContent === 'Geometry');
  parentButton.click();
  await flush();
  assert.deepEqual(titlesOf(f).sort(), ['Proof', 'Rule']);

  // 本地搜索：按标题与正文不区分大小写匹配。
  const search = f.app.querySelector('.nt-search');
  assert.ok(search, 'The search box is missing.');
  search.value = 'proof';
  fire(document, search, 'input');
  await flush();
  assert.deepEqual(titlesOf(f), ['Proof']);
  search.value = 'no such note';
  fire(document, search, 'input');
  await flush();
  assert.deepEqual(titlesOf(f), [], 'The search must filter the list.');
  // 搜索无匹配时给出清空入口。
  const clear = [...f.app.querySelectorAll('button')].find(node => node.textContent === 'Clear filters');
  assert.ok(clear, 'The clear-filters button is missing.');
  clear.click();
  await flush();
  assert.deepEqual(titlesOf(f).sort(), ['Proof', 'Rule']);

  // 来源筛选：这里三条笔记都是手工笔记，选 Session 时没有匹配项。
  const filter = f.app.querySelector('.nt-source-filter');
  assert.ok(filter, 'The source filter is missing.');
  filter.value = 'session';
  fire(document, filter, 'change');
  await flush();
  assert.deepEqual(titlesOf(f), [], 'The source filter must filter the list.');
  const clearAgain = [...f.app.querySelectorAll('button')].find(node => node.textContent === 'Clear filters');
  assert.ok(clearAgain, 'The clear-filters button is missing after the source filter.');
  clearAgain.click();
  await flush();
  assert.deepEqual(titlesOf(f).sort(), ['Proof', 'Rule']);

  // 先选中子文件夹，再级联删除父文件夹：选中的文件夹随之消失，视图必须回落 All notes。
  const subfolderRow = f.app.querySelector(`[data-fixture-row="folder:${subfolder.id}"]`);
  const subfolderButton = [...subfolderRow.querySelectorAll('button')].find(node => node.textContent === 'Circles');
  assert.ok(subfolderButton, 'The subfolder button is missing.');
  subfolderButton.click();
  await flush();
  assert.deepEqual(titlesOf(f), ['Proof'], 'Only the notes of the selected subfolder are listed.');

  // 删除文件夹：笔记完整保留并归入未归类。
  click(openFolderMenu(f, document, 'Geometry'), 'Delete folder');
  await flush();
  dialog = dialogOf(document);
  assert.ok(dialog, 'The delete-folder dialog is missing.');
  click(dialog, 'Delete folder');
  await flush();
  await flush();
  assert.equal(f.store.state.folders.length, 0);
  assert.equal(f.store.state.notes.length, 3);
  assert.equal(f.store.state.notes.filter(note => note.folder_id === null).length, 3);
  // 选中的子文件夹随父级一起被删除：列表回落 All notes 并正常展示全部笔记。
  assert.ok(f.app.querySelector('[data-fixture-row="folder:all"]'), 'The All notes row is missing.');
  assert.deepEqual(titlesOf(f).sort(), ['Loose', 'Proof', 'Rule'], 'The list must fall back to All notes after the selected folder is deleted.');

  // 重新挂载视图后，文件夹与笔记都还在。
  f.unmount();
  f.mount();
  await flush();
  await flush();
  const rows = [...f.app.querySelectorAll('[data-fixture-row]')].map(node => node.getAttribute('data-fixture-row'));
  assert.ok(rows.includes('folder:all'));
  assert.equal(f.store.state.notes.length, 3);
  assert.deepEqual(titlesOf(f).sort(), ['Loose', 'Proof', 'Rule']);

  // 默认标题补全：标题仍是占位时用正文首个非空行（去掉前导 # 与空白）。
  await createNote(f, document, undefined, '# Auto title\nrest of the body');
  const auto = f.store.state.notes.at(-1);
  assert.equal(auto.title, 'Auto title');
  assert.equal(auto.body, '# Auto title\nrest of the body');

  // 列表摘要：正文首个非空行与标题相同时改取下一个非空行，摘要不与标题重复。
  await createNote(f, document, 'Same title', 'Same title\n\nsecond line body');
  const sameItem = [...f.app.querySelectorAll('.nt-item')].find(node => node.querySelector('.nt-item-title')?.textContent === 'Same title');
  assert.ok(sameItem, 'The note item is missing.');
  assert.equal(sameItem.querySelector('.nt-item-summary')?.textContent, 'second line body', 'The list summary must not repeat the title.');

  // 空文件夹：显示「文件夹为空」空态，且不提供「清空筛选」按钮。
  click(f.app, 'New folder');
  await flush();
  const emptyDialog = dialogOf(document);
  assert.ok(emptyDialog, 'The new-folder dialog is missing.');
  emptyDialog.querySelector('input').value = 'Empty Box';
  click(emptyDialog, 'Create');
  await flush();
  await flush();
  const emptyFolder = f.store.state.folders.find(entry => entry.name === 'Empty Box');
  assert.ok(emptyFolder, 'The empty folder was not created.');
  const emptyRow = f.app.querySelector(`[data-fixture-row="folder:${emptyFolder.id}"]`);
  assert.ok(emptyRow, 'The empty folder row is missing from the tree.');
  const emptyButton = [...emptyRow.querySelectorAll('button')].find(node => node.textContent === 'Empty Box');
  assert.ok(emptyButton, 'The empty folder button is missing.');
  emptyButton.click();
  await flush();
  const emptyText = f.app.querySelector('.nt-empty')?.textContent ?? '';
  assert.ok(emptyText, 'The empty-folder empty state is missing.');
  assert.match(emptyText, /folder is empty/i, `The empty-folder state must say the folder is empty: ${emptyText}`);
  assert.equal([...f.app.querySelectorAll('button')].filter(node => node.textContent === 'Clear filters').length, 0,
    'The empty-folder state must not offer a clear-filters button.');
  f.dispose();
});
