// Notes 插件前端：笔记库视图（文件夹树、笔记列表、编辑/预览区）与多入口捕获。
// 数据全部由插件自有；宿主控件（mountTree/mountButton/mountBadge/mountMarkdown/openDialog/openMenu）受控使用。
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const message = error => error instanceof Error ? error.message : String(error);
const SOURCE_LABEL = { manual: 'Manual', session: 'Session', agent: 'Agent' };
const SOURCE_COLOR = { manual: '#64748b', session: '#2563eb', agent: '#7c3aed' };
const sourceLabel = kind => SOURCE_LABEL[kind] ?? 'Manual';
// 行菜单触发按钮的内联 SVG 图标。
// 宿主 validateButton 规定：iconOnly 按钮必须同时提供非空图标与非空 label，否则挂载即抛错。
const ICON_MORE = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16" fill="currentColor" focusable="false"><circle cx="3.5" cy="8" r="1.3" /><circle cx="8" cy="8" r="1.3" /><circle cx="12.5" cy="8" r="1.3" /></svg>';
// 编辑区正文与标题输入框的无障碍名称。
const EDITOR_LABEL = 'Note body';
const TITLE_LABEL = 'Note title';
// 默认占位标题：标题仍是占位且用户没主动改写时，保存用正文首个非空行自动补全。
const UNTITLED = 'Untitled';
const TITLE_LIMIT = 200;
// 来源筛选器的可选值（All 表示不按来源过滤）。
const SOURCE_FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'session', label: 'Session' },
  { value: 'agent', label: 'Agent' },
  { value: 'manual', label: 'Manual' },
];
// 保存状态标签的取值：idle 表示当前没有待保存的改动。
const SAVE_LABEL = { idle: '', unsaved: 'Unsaved', saving: 'Saving…', saved: 'Saved' };

function lifetime(...parents) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  for (const parent of parents) { if (parent.aborted) abort(); else parent.addEventListener('abort', abort, { once: true }); }
  controller.signal.addEventListener('abort', () => { for (const parent of parents) parent.removeEventListener('abort', abort); }, { once: true });
  return controller;
}

// 最近一条助手可见文本与其消息 id 组成捕获摘录。
function excerptOf(view) {
  const transcript = Array.isArray(view?.transcript) ? view.transcript : [];
  for (let index = transcript.length - 1; index >= 0; index--) {
    const message = transcript[index];
    if (!message || message.role !== 'assistant') continue;
    const text = (Array.isArray(message.parts) ? message.parts : [])
      .filter(part => part && part.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('\n')
      .trim();
    if (text) return { text, messageId: String(message.id ?? '') };
  }
  return { text: '', messageId: '' };
}

// 页面当前选中的文本：非空时优先作为捕获摘录与默认标题来源。
function selectionText() {
  try {
    const selected = globalThis.window?.getSelection?.()?.toString?.();
    return typeof selected === 'string' ? selected.trim() : '';
  } catch {
    return '';
  }
}

// 正文首个非空行：去掉前导 # 与空白后作为标题候选，长度不超过标题上限。
function firstLineTitle(body) {
  const line = String(body ?? '').split('\n').map(item => item.trim()).find(item => item.length) ?? '';
  return line.replace(/^#+\s*/, '').trim().slice(0, TITLE_LIMIT);
}

// 浏览器下载：优先 Blob + <a download>；环境不支持 createObjectURL 时安全降级。
function downloadFile(exported) {
  const url = globalThis.URL;
  if (typeof url?.createObjectURL !== 'function' || typeof globalThis.Blob !== 'function') return false;
  const blob = new globalThis.Blob([String(exported?.markdown ?? '')], { type: 'text/markdown;charset=utf-8' });
  const href = url.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = String(exported?.fileName ?? 'note.md');
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  url.revokeObjectURL?.(href);
  return true;
}

export function activate(ctx, options = {}) {
  // 能力探测：宿主缺少任一必需控件时立即失败，避免运行期渲染崩溃。
  // 编辑区是插件自有 textarea，不依赖宿主的聊天输入框。
  for (const capability of ['mountBadge', 'mountButton', 'mountMarkdown', 'mountTree', 'openDialog', 'openMenu']) {
    if (typeof ctx.ui?.[capability] !== 'function') throw new Error(`Notes requires a newer LearnHarness host with ctx.ui.${capability}. Please update LearnHarness.`);
  }
  // 自动保存间隔：测试可注入更短的时长，默认 2 秒。
  const autosaveDelayMs = Number.isFinite(Number(options.autosaveDelayMs)) && Number(options.autosaveDelayMs) >= 0
    ? Number(options.autosaveDelayMs)
    : 2000;
  const registrations = [], observers = new Set();
  let snapshot = { notes: [], folders: [] };
  let selectedFolderId = null, selectedNoteId = null;
  // 搜索关键词与来源筛选属于插件级状态：视图重挂载后仍然保留。
  let searchText = '', sourceFilter = 'all';
  // 当前笔记库视图的挂载作用域信号：视图未挂载时退回激活级信号。
  let viewScopeSignal = null;
  const expanded = new Set();
  // 编辑态：正文草稿、标题草稿与保存状态都是「当前选中笔记」的属性，跨视图重挂载保留。
  let editing = false;
  let draft = '', draftFor = null;
  let titleValue = '', titleFor = null, titleTouched = false;
  let saveState = 'idle';
  let autosaveTimer = null;
  // 需要聚焦编辑区的笔记 id：跨入口的「立即新建」用它把焦点交给编辑区。
  let focusTarget = null;
  // 当前编辑区的标题输入框：自动补全落库后要把它同步成补全结果。
  let editorTitleInput = null;
  // 视图级渲染入口：mountLibrary 挂载时接管，未挂载时为空实现。
  let render = () => {};
  let renderSaveState = () => {};
  let showEditorError = () => {};
  // 视图级草稿同步：AI 整理落库后把新正文写回编辑区输入框。
  let syncEditorDraft = () => {};
  const publish = value => { snapshot = value; for (const observer of observers) observer(value); };
  const refresh = async () => {
    if (ctx.signal.aborted) return;
    try { const value = await ctx.call('notes.list', {}); if (!ctx.signal.aborted) publish(value); }
    catch (error) { if (!ctx.signal.aborted) for (const observer of observers) observer(null, message(error)); }
  };
  const observe = (fn, signal) => {
    observers.add(fn); signal.addEventListener('abort', () => observers.delete(fn), { once: true });
    if (snapshot) fn(snapshot);
    void refresh();
  };

  function widget(handle, signal) {
    if (signal.aborted) handle.dispose(); else signal.addEventListener('abort', () => handle.dispose(), { once: true });
    return handle;
  }
  function button(parent, label, action, signal, options = {}) {
    const slot = el('span', 'nt-button'); parent.append(slot);
    let pending = false, disabled = !!options.disabled;
    const handle = widget(ctx.ui.mountButton(slot, { label, size: 'sm', variant: 'outline', ...options, onClick: async () => {
      if (pending || signal.aborted || disabled) return;
      pending = true; handle.update({ disabled: true });
      try { await action(); } finally { pending = false; if (!signal.aborted) handle.update({ disabled }); }
    } }, { signal }), signal);
    return { update(props) { if (Object.hasOwn(props, 'disabled')) disabled = props.disabled; handle.update({ ...props, disabled: pending || disabled }); }, dispose: () => handle.dispose() };
  }
  function field(parent, label, value, type = 'text') {
    const wrapper = el('label', 'nt-field'), input = el(type === 'textarea' ? 'textarea' : 'input', 'nt-input');
    if (type !== 'textarea') input.type = type;
    input.value = String(value ?? ''); wrapper.append(el('span', 'nt-label', label), input); parent.append(wrapper);
    return input;
  }
  function dialog(title, parentSignal, build, closeLabel = 'Cancel') {
    let handle;
    handle = ctx.ui.openDialog({ title, content: (container, hostSignal) => {
      const scope = lifetime(parentSignal, hostSignal, ctx.signal), root = el('div', 'nt-root nt-dialog');
      const error = el('p', 'nt-error'); error.setAttribute('role', 'alert');
      root.append(el('h2', 'nt-dialog-heading', title)); container.append(root);
      const actions = el('div', 'nt-actions');
      const run = action => async () => { try { await action(); } catch (cause) { if (!scope.signal.aborted) error.textContent = message(cause); } };
      build({ root, actions, signal: scope.signal, run, close: () => handle?.dispose() });
      root.append(error, actions); button(actions, closeLabel, () => handle?.dispose(), scope.signal, { variant: 'ghost' });
      return () => { scope.abort(); root.remove(); };
    } }, { signal: parentSignal });
    return widget(handle, parentSignal);
  }

  // 设置下拉框的默认值：切换 option 的 selected 属性。
  // 直接给 select 赋值在部分环境（linkedom 等）不会改变选中项，属性判定更可靠。
  function selectDefault(select, value) {
    const wanted = String(value ?? '');
    for (const option of select.querySelectorAll('option')) {
      if (String(option.value ?? '') === wanted) option.setAttribute('selected', '');
      else option.removeAttribute('selected');
    }
    return select;
  }
  // 文件夹下拉：空串表示未归类；选项顺序与账本一致。
  // className 让调用方补上自己的语义类（详情区归属栏用 nt-folder-select）。
  function folderSelect(state, current, label, className) {
    const wrapper = el('label', 'nt-field');
    wrapper.append(el('span', 'nt-label', label));
    const select = el('select', className ? `nt-input ${className}` : 'nt-input');
    const none = el('option', null, 'No folder'); none.value = ''; select.append(none);
    for (const folder of state.folders) { const option = el('option', null, folder.name); option.value = folder.id; select.append(option); }
    selectDefault(select, current ?? '');
    wrapper.append(select);
    return { wrapper, select };
  }

  // 某文件夹及其全部子孙文件夹的 id 集合。
  function descendantIds(folderId, folders) {
    const ids = new Set([folderId]);
    const queue = [folderId];
    while (queue.length) {
      const current = queue.shift();
      for (const folder of folders) {
        if ((folder.parent_id ?? null) === current && !ids.has(folder.id)) { ids.add(folder.id); queue.push(folder.id); }
      }
    }
    return ids;
  }
  // 文件夹计数：本文件夹 + 全部子孙文件夹里的真实笔记总数。
  function noteCount(folderId, state) {
    const ids = descendantIds(folderId, state.folders);
    return state.notes.filter(note => note.folder_id && ids.has(note.folder_id)).length;
  }
  // 列表可见集合：当前文件夹（含全部子孙）∩ 搜索关键词 ∩ 来源筛选。
  function visibleNotes(state) {
    const query = searchText.trim().toLowerCase();
    let notes = state.notes.filter(note => {
      if (sourceFilter !== 'all' && (note.source?.kind ?? 'manual') !== sourceFilter) return false;
      if (!query) return true;
      const haystack = [note.title, note.body, note.source?.session_title].map(value => String(value ?? '')).join('\n').toLowerCase();
      return haystack.includes(query);
    });
    if (selectedFolderId !== null) {
      const ids = descendantIds(selectedFolderId, state.folders);
      notes = notes.filter(note => note.folder_id && ids.has(note.folder_id));
    }
    return notes;
  }
  const selectedNote = state => state.notes.find(note => note.id === selectedNoteId) ?? null;
  // 当前笔记的可见正文：有草稿时用草稿，否则用账本正文。
  const bodyOf = note => draftFor === note.id ? draft : String(note.body ?? '');

  // 标题补全：落库标题仍是默认占位且用户没主动改写标题框时，取正文首个非空行。
  function resolveTitle(note) {
    if (titleTouched) return titleValue;
    if (String(note.title ?? '') !== UNTITLED) return titleValue;
    const derived = firstLineTitle(bodyOf(note));
    return derived || titleValue;
  }
  // 当前选中笔记是否存在未落库的改动。
  function dirtyState() {
    const note = selectedNote(snapshot);
    if (!note) return false;
    return bodyOf(note) !== String(note.body ?? '') || titleValue !== String(note.title ?? '');
  }
  // 落库当前草稿：失败时保留草稿与未保存状态，并把原因交给内联错误提示。
  async function persistDraft(noteId, persistOptions = {}) {
    const note = snapshot.notes.find(item => item.id === noteId);
    if (!note) return false;
    const body = bodyOf(note);
    const title = resolveTitle(note);
    const unchanged = body === String(note.body ?? '') && title === String(note.title ?? '');
    if (!persistOptions.force && unchanged) return true;
    if (!persistOptions.silent) { saveState = 'saving'; renderSaveState(); }
    try {
      const updated = await ctx.call('notes.update', { id: noteId, title, body });
      publish({ notes: updated.notes, folders: updated.folders });
      // 自动补全出的标题回写到标题框与草稿状态：
      // 否则下一次保存会把标题退回占位，笔记标题在列表里来回跳变。
      if (!titleTouched && titleFor === noteId && titleValue !== title) {
        titleValue = title;
        if (editorTitleInput) editorTitleInput.value = title;
      }
      if (!persistOptions.silent) { saveState = 'saved'; renderSaveState(); }
      return true;
    } catch (cause) {
      if (!persistOptions.silent) { saveState = 'unsaved'; renderSaveState(); showEditorError(message(cause)); }
      return false;
    }
  }
  // flush：切换笔记、切换模式、触发整理或导出、卸载视图前把未保存改动写回账本。
  async function flushDraft(flushOptions = {}) {
    if (autosaveTimer) { clearTimeout(autosaveTimer); autosaveTimer = null; }
    if (!selectedNoteId) return true;
    if (!flushOptions.force && !dirtyState()) return true;
    return persistDraft(selectedNoteId, flushOptions);
  }
  // 自动保存：输入停顿到间隔后落库；切换笔记后旧定时器不再生效。
  function scheduleAutosave() {
    if (autosaveTimer) clearTimeout(autosaveTimer);
    const target = selectedNoteId;
    autosaveTimer = setTimeout(() => {
      autosaveTimer = null;
      if (target !== selectedNoteId) return;
      void persistDraft(target, {});
    }, autosaveDelayMs);
  }
  // 标记为未保存并安排自动保存。
  function markUnsaved() {
    saveState = 'unsaved';
    renderSaveState();
    scheduleAutosave();
  }

  // 文件夹树行。行菜单触发的按钮是图标按钮，必须带内联 SVG 与语义化 label；
  // 菜单与随后的对话框绑定视图级 signal，行重绘不会把它们提前销毁。
  function folderRows(state, parentId, viewSignal) {
    return state.folders.filter(folder => (folder.parent_id ?? null) === parentId).map(folder => {
      const children = folderRows(state, folder.id, viewSignal);
      return {
        key: `folder:${folder.id}`,
        content: (container, signal) => {
          const handle = ctx.ui.mountButton(container, {
            label: folder.name,
            size: 'sm',
            variant: selectedFolderId === folder.id ? 'default' : 'ghost',
            onClick: () => { selectedFolderId = folder.id; selectedNoteId = null; render(); },
          }, { signal });
          const menuButton = ctx.ui.mountButton(container, {
            label: `Folder actions for ${folder.name}`,
            icon: ICON_MORE,
            iconOnly: true,
            title: `Folder actions for ${folder.name}`,
            size: 'sm', variant: 'ghost',
            onClick: () => ctx.ui.openMenu(container, {
              label: `Folder actions for ${folder.name}`,
              items: [
                { key: 'subfolder', label: 'New subfolder', onSelect: () => createFolder(viewSignal, folder.id) },
                { key: 'rename', label: 'Rename folder', onSelect: () => renameFolder(folder, viewSignal) },
                { key: 'delete', label: 'Delete folder', onSelect: () => deleteFolder(folder, viewSignal) },
              ],
            }, { signal: viewSignal }),
          }, { signal });
          return () => { handle.dispose(); menuButton.dispose(); };
        },
        // 计数列：本文件夹及其全部子孙文件夹里的真实笔记总数。
        cells: { count: String(noteCount(folder.id, state)) },
        // 展开箭头只在真正拥有子文件夹时出现。
        disclosure: children.length ? {
          label: '▸',
          expanded: expanded.has(folder.id),
          onChange: value => { if (value) expanded.add(folder.id); else expanded.delete(folder.id); render(); },
        } : undefined,
        children,
      };
    });
  }

  async function createFolder(signal, parentId = null) {
    dialog('New folder', signal, ({ root, actions, signal: ds, run, close }) => {
      const name = field(root, 'Folder name', '');
      // 父文件夹下拉：默认当前选中文件夹，未选中时落在根级。
      const { wrapper, select } = folderSelect(snapshot, parentId ?? selectedFolderId, 'Parent folder');
      root.append(wrapper);
      button(actions, 'Create', run(async () => {
        const created = await ctx.call('notes.folder.create', { name: name.value, parentId: select.value || null });
        if (ds.aborted) return;
        publish({ notes: created.notes, folders: created.folders });
        close();
      }), ds, { variant: 'default' });
    });
  }
  async function renameFolder(folder, signal) {
    dialog('Rename folder', signal, ({ root, actions, signal: ds, run, close }) => {
      const name = field(root, 'Folder name', folder.name);
      button(actions, 'Save', run(async () => {
        const updated = await ctx.call('notes.folder.rename', { id: folder.id, name: name.value });
        if (ds.aborted) return;
        publish({ notes: updated.notes, folders: updated.folders });
        close();
      }), ds, { variant: 'default' });
    });
  }
  async function deleteFolder(folder, signal) {
    dialog('Delete folder?', signal, ({ root, actions, signal: ds, run, close }) => {
      root.append(el('p', 'nt-muted', 'The folder is removed. Its notes stay in the library without a folder.'));
      button(actions, 'Delete folder', run(async () => {
        const updated = await ctx.call('notes.folder.delete', { id: folder.id });
        if (ds.aborted) return;
        if (selectedFolderId === folder.id) selectedFolderId = null;
        publish({ notes: updated.notes, folders: updated.folders });
        close();
      }), ds, { variant: 'destructive' });
    });
  }
  // 立即新建：直接落一条空正文笔记并进入编辑态，不再弹新建表单对话框。
  async function createNoteImmediately() {
    try {
      const created = await ctx.call('notes.create', { title: UNTITLED, body: '', source: { kind: 'manual' }, folderId: selectedFolderId });
      if (ctx.signal.aborted) return;
      selectedNoteId = created.note.id;
      editing = true;
      draft = ''; draftFor = created.note.id;
      titleValue = UNTITLED; titleFor = created.note.id; titleTouched = false;
      saveState = 'idle';
      focusTarget = created.note.id;
      publish({ notes: created.notes, folders: created.folders });
    } catch (cause) {
      showEditorError(message(cause));
    }
  }
  async function captureNote(view, signal) {
    const excerpt = excerptOf(view);
    // 页面选中文本优先；没有选中文本时回退最近一条助手消息。
    const selection = selectionText();
    const captured = selection || excerpt.text;
    const sessionTitle = String(view?.title ?? '').trim() || 'Untitled session';
    // 默认标题：选中文本的首行；没有选中文本时用会话标题。
    const defaultTitle = (selection ? firstLineTitle(selection) : '') || sessionTitle.slice(0, TITLE_LIMIT);
    dialog('Save note from session', signal, ({ root, actions, signal: ds, run, close }) => {
      const title = field(root, 'Title', defaultTitle);
      const body = field(root, 'Excerpt', captured, 'textarea');
      // 目标文件夹下拉：默认当前选中文件夹，未选中时落在未归类。
      const { wrapper, select } = folderSelect(snapshot, selectedFolderId, 'Target folder');
      root.append(wrapper);
      const source = el('dl', 'nt-source');
      const rows = [['Session', sessionTitle], ['Message', excerpt.messageId], ['Captured', new Date().toISOString()]];
      for (const [label, value] of rows) { source.append(el('dt', 'nt-source-label', label), el('dd', 'nt-source-value', value)); }
      root.append(el('p', 'nt-muted', 'The note keeps this session reference so you can find it again.'), source);
      button(actions, 'Save note', run(async () => {
        const created = await ctx.call('notes.create', {
          title: title.value,
          body: body.value,
          folderId: select.value || null,
          source: { kind: 'session', session_id: String(view?.sessionId ?? ''), message_id: excerpt.messageId, session_title: sessionTitle, captured_text: body.value },
        });
        if (ds.aborted) return;
        // 先切换选中笔记再广播：详情区（溯源栏、编辑区）必须渲染刚捕获的这条笔记。
        selectedNoteId = created.note.id;
        publish({ notes: created.notes, folders: created.folders });
        close();
      }), ds, { variant: 'default' });
    });
  }
  async function deleteNote(note, signal) {
    dialog('Delete note?', signal, ({ root, actions, signal: ds, run, close }) => {
      root.append(el('p', 'nt-muted', `“${note.title}” is removed from the library. The action cannot be undone.`));
      button(actions, 'Delete note', run(async () => {
        const updated = await ctx.call('notes.delete', { id: note.id });
        if (ds.aborted) return;
        if (selectedNoteId === note.id) selectedNoteId = null;
        publish({ notes: updated.notes, folders: updated.folders });
        close();
      }), ds, { variant: 'destructive' });
    });
  }
  async function renameNote(note, signal) {
    dialog('Rename note', signal, ({ root, actions, signal: ds, run, close }) => {
      const title = field(root, 'Title', note.title);
      button(actions, 'Save', run(async () => {
        const updated = await ctx.call('notes.update', { id: note.id, title: title.value });
        if (ds.aborted) return;
        publish({ notes: updated.notes, folders: updated.folders });
        close();
      }), ds, { variant: 'default' });
    });
  }
  async function moveNote(note, signal) {
    dialog('Move to folder', signal, ({ root, actions, signal: ds, run, close }) => {
      const { wrapper, select } = folderSelect(snapshot, note.folder_id ?? '', 'Folder');
      root.append(wrapper);
      button(actions, 'Move note', run(async () => {
        const updated = await ctx.call('notes.update', { id: note.id, folderId: select.value || null });
        if (ds.aborted) return;
        publish({ notes: updated.notes, folders: updated.folders });
        close();
      }), ds, { variant: 'default' });
    });
  }
  // AI 整理：先 flush 未保存改动，请求期间按钮进入加载态，
  // 结果在对话框里用宿主 mountMarkdown 做原文与整理稿的对照，确认后才落库。
  async function refineNote(note, signal, refineButton) {
    refineButton?.update({ label: 'Refining…', disabled: true });
    let preview;
    try { preview = await ctx.call('notes.refine', { id: note.id }); }
    catch (cause) { showEditorError(message(cause)); refineButton?.update({ label: 'Refine with AI', disabled: false }); return; }
    refineButton?.update({ label: 'Refine with AI', disabled: false });
    if (signal.aborted) return;
    dialog('Refine note', signal, ({ root, actions, signal: ds, run, close }) => {
      const grid = el('div', 'nt-compare-grid');
      const original = el('div', 'nt-compare nt-original'), refined = el('div', 'nt-compare nt-refined');
      original.append(el('h3', 'nt-compare-title', 'Original'));
      refined.append(el('h3', 'nt-compare-title', 'Refined'));
      const originalPane = el('div', 'nt-pane'), refinedPane = el('div', 'nt-pane');
      original.append(originalPane); refined.append(refinedPane);
      grid.append(original, refined); root.append(grid);
      // 对照区走宿主 mountMarkdown：对话框关闭即随对话框作用域释放。
      ctx.ui.mountMarkdown(originalPane, { text: String(preview.original ?? '') }, { signal: ds });
      ctx.ui.mountMarkdown(refinedPane, { text: String(preview.refined ?? '') }, { signal: ds });
      button(actions, 'Apply', run(async () => {
        const updated = await ctx.call('notes.update', { id: note.id, body: String(preview.refined ?? '') });
        if (ds.aborted) return;
        applyRefinedBody(note.id, String(preview.refined ?? ''));
        publish({ notes: updated.notes, folders: updated.folders });
        close();
      }), ds, { variant: 'default' });
    });
  }
  // 整理结果落库后同步编辑区草稿与保存状态，避免编辑区仍显示旧正文。
  function applyRefinedBody(noteId, body) {
    draft = String(body ?? '');
    draftFor = noteId;
    saveState = 'saved';
    renderSaveState();
    // 编辑区不会被重建，输入框的值必须由视图层显式同步。
    syncEditorDraft();
  }
  // 导出：落盘路径、浏览器下载与宿主图谱引导都在同一个对话框里给出来。
  async function exportNote(note, signal) {
    let exported;
    try { exported = await ctx.call('notes.export', { id: note.id }); }
    catch (cause) { showEditorError(message(cause)); return; }
    if (signal.aborted) return;
    dialog('Exported note', signal, ({ root, actions, signal: ds }) => {
      root.append(el('p', 'nt-muted', `Saved as ${exported.fileName}.`));
      // 完整落盘路径：宿主环境里可直接定位导出的文件。
      root.append(el('p', 'nt-path', String(exported.path ?? '')));
      const canDownload = typeof globalThis.URL?.createObjectURL === 'function' && typeof globalThis.Blob === 'function';
      if (!canDownload) root.append(el('p', 'nt-muted', 'This environment cannot download files directly. Use the path above.'));
      button(actions, 'Download .md', () => { downloadFile(exported); }, ds, { disabled: !canDownload });
      // 宿主图谱引导：导出文件经既有提取链路进入知识图谱。
      root.append(el('p', 'nt-muted', 'Graph → Extract files… to bring the exported note into the knowledge graph.'));
    }, 'Close');
  }

  function mountLibrary(container, hostSignal) {
    const scope = lifetime(hostSignal, ctx.signal), signal = scope.signal;
    viewScopeSignal = signal;
    const root = el('div', 'nt-root nt-library');
    const toolbar = el('div', 'nt-toolbar'), error = el('p', 'nt-error');
    error.setAttribute('role', 'alert');
    const showError = text => { if (!signal.aborted) error.textContent = text; };
    // 笔记行菜单及其触发的对话框一律绑定视图级 signal，行重绘不会提前销毁它们。
    const openNoteMenu = (note, anchor) => ctx.ui.openMenu(anchor, {
      label: `Note actions for ${note.title}`,
      items: [
        { key: 'move', label: 'Move to folder', onSelect: () => moveNote(note, signal) },
        { key: 'rename', label: 'Rename', onSelect: () => renameNote(note, signal) },
        { key: 'export', label: 'Export md', onSelect: () => exportNote(note, signal) },
        { key: 'delete', label: 'Delete', onSelect: () => deleteNote(note, signal) },
      ],
    }, { signal });
    const treeSlot = el('div', 'nt-tree'), listSlot = el('section', 'nt-list'), editorSlot = el('section', 'nt-editor');
    const body = el('div', 'nt-body');
    treeSlot.setAttribute('aria-label', 'Folders'); listSlot.setAttribute('aria-label', 'Notes');
    // 列表栏：新建按钮、搜索框与来源筛选器常驻，不随列表重绘被销毁。
    const listBar = el('div', 'nt-list-bar');
    const listRoot = el('div', 'nt-list-root');
    listSlot.append(listBar, listRoot);
    body.append(treeSlot, listSlot, editorSlot);
    root.append(toolbar, error, body); container.append(root);

    let tree;
    // 列表子作用域与本轮挂载的控件句柄：重绘前必须显式释放。
    let listScope = null, listWidgets = [];
    // 编辑区隔离状态：key 不变说明还是同一篇笔记的同一种模式，后台刷新不得重建它。
    let editorKey = null, editorNoteId = null, editorScope = null, editorWidgets = [], markdownHandle = null;
    let editorArea = null, saveStateLabel = null, editorErrorText = '', refineButton = null;
    const editorRoot = editorSlot;

    // 搜索框：按标题、正文与来源会话标题不区分大小写匹配。
    const searchInput = el('input', 'nt-search');
    searchInput.type = 'search';
    searchInput.placeholder = 'Search notes';
    searchInput.setAttribute('aria-label', 'Search notes');
    searchInput.value = searchText;
    searchInput.addEventListener('input', () => { searchText = searchInput.value; renderList(snapshot); }, { signal });
    // 来源筛选器：All / Session / Agent / Manual。
    const sourceSelect = el('select', 'nt-input nt-source-filter');
    sourceSelect.setAttribute('aria-label', 'Filter by source');
    for (const item of SOURCE_FILTERS) { const option = el('option', null, item.label); option.value = item.value; sourceSelect.append(option); }
    selectDefault(sourceSelect, sourceFilter);
    sourceSelect.addEventListener('change', () => { sourceFilter = sourceSelect.value; renderList(snapshot); }, { signal });
    listBar.append(searchInput, sourceSelect);
    // 一键清空筛选：搜索关键词与来源筛选同时复位。
    function clearFilters() {
      searchText = ''; sourceFilter = 'all';
      searchInput.value = ''; selectDefault(sourceSelect, 'all');
      renderList(snapshot);
    }

    function renderTree(state) {
      const rows = [{
        key: 'folder:all',
        content: (node, treeSignal) => {
          const handle = ctx.ui.mountButton(node, {
            label: 'All notes', size: 'sm', variant: selectedFolderId === null ? 'default' : 'ghost',
            onClick: () => { selectedFolderId = null; selectedNoteId = null; render(); },
          }, { signal: treeSignal });
          return () => handle.dispose();
        },
        cells: { count: String(state.notes.length) },
      }, ...folderRows(state, null, signal)];
      const props = { label: 'Folders', rows, columns: [{ key: 'count', header: 'Notes', width: 60, align: 'right' }] };
      if (tree) tree.update(props); else tree = widget(ctx.ui.mountTree(treeSlot, props, { signal }), signal);
    }
    function renderList(state) {
      // 重绘前释放上一轮挂载的全部控件，并中止列表子 AbortController，避免宿主 portal 泄漏。
      for (const handle of listWidgets.splice(0)) handle.dispose();
      if (listScope) listScope.abort();
      listScope = lifetime(signal);
      const listSignal = listScope.signal;
      listRoot.replaceChildren();
      const visible = visibleNotes(state);
      if (!visible.length) {
        // 两种空态：笔记库为空给新建引导，筛选无匹配给清空入口。
        if (state.notes.length) {
          listRoot.append(el('p', 'nt-empty', 'No notes match the current search and source filter.'));
          const clear = el('button', 'nt-link', 'Clear filters');
          clear.addEventListener('click', () => { clearFilters(); }, { signal: listSignal });
          listRoot.append(clear);
        } else {
          listRoot.append(el('p', 'nt-empty', 'No notes here yet. Use New note to write one, or capture one from a session.'));
        }
      }
      const list = el('ul', 'nt-notes');
      for (const note of visible) {
        const item = el('li', 'nt-item');
        if (note.id === selectedNoteId) item.classList.add('nt-item-selected');
        const head = el('button', 'nt-item-title', note.title);
        // 切换笔记前先 flush 未保存改动，避免草稿丢失。
        head.addEventListener('click', async () => {
          await flushDraft();
          selectedNoteId = note.id;
          render();
        }, { signal: listSignal });
        const summary = el('p', 'nt-item-summary', String(note.body ?? '').split('\n')[0] ?? '');
        const meta = el('div', 'nt-item-meta');
        meta.append(el('span', 'nt-item-time', new Date(note.updated_at).toLocaleString()));
        const badge = el('span', 'nt-badge');
        meta.append(badge);
        listWidgets.push(widget(ctx.ui.mountBadge(badge, { text: sourceLabel(note.source?.kind), color: SOURCE_COLOR[note.source?.kind] ?? SOURCE_COLOR.manual }, { signal: listSignal }), listSignal));
        // 来源徽标与行菜单按钮的句柄都登记到本轮列表控件表，重绘时统一释放。
        listWidgets.push(widget(ctx.ui.mountButton(meta, {
          label: `Note actions for ${note.title}`,
          icon: ICON_MORE,
          iconOnly: true,
          title: `Note actions for ${note.title}`,
          size: 'sm', variant: 'ghost',
          onClick: () => openNoteMenu(note, item),
        }, { signal: listSignal }), listSignal));
        item.append(head, summary, meta); list.append(item);
        item.addEventListener('contextmenu', event => {
          event.preventDefault?.();
          openNoteMenu(note, item);
        }, { signal: listSignal });
      }
      listRoot.append(list);
    }
    // 溯源与归属栏：来源徽标、来源会话标题、所属文件夹、更新时间与捕获引文摘录。
    function renderMeta(state, note, editorSignal) {
      const meta = el('div', 'nt-meta');
      const badgeSlot = el('span', 'nt-badge');
      meta.append(badgeSlot);
      editorWidgets.push(widget(ctx.ui.mountBadge(badgeSlot, { text: sourceLabel(note.source?.kind), color: SOURCE_COLOR[note.source?.kind] ?? SOURCE_COLOR.manual }, { signal: editorSignal }), editorSignal));
      const kind = note.source?.kind;
      if (kind === 'session' || kind === 'agent') {
        const sessionTitle = String(note.source?.session_title ?? '') || String(note.source?.session_id ?? '') || 'Untitled session';
        meta.append(el('span', 'nt-source-title', sessionTitle));
      }
      // 所属文件夹下拉：切换即落库并刷新树与列表。
      const { wrapper, select } = folderSelect(state, note.folder_id ?? '', 'Folder', 'nt-folder-select');
      select.setAttribute('aria-label', 'Folder');
      select.addEventListener('change', async () => {
        try {
          const updated = await ctx.call('notes.update', { id: note.id, folderId: select.value || null });
          if (editorSignal.aborted) return;
          publish({ notes: updated.notes, folders: updated.folders });
        } catch (cause) { showEditorError(message(cause)); }
      }, { signal: editorSignal });
      meta.append(wrapper);
      meta.append(el('span', 'nt-updated', `Updated ${new Date(note.updated_at).toLocaleString()}`));
      const captured = String(note.source?.captured_text ?? '');
      if (captured) meta.append(el('blockquote', 'nt-captured', captured));
      return meta;
    }
    function renderEditor(state) {
      const note = selectedNote(state);
      const key = note ? `${note.id}:${editing ? 'edit' : 'read'}` : 'empty';
      if (key === editorKey) {
        // 后台刷新（如 notes-changed）不重建编辑区：编辑态保持同一个 textarea，
        // 焦点、选区与未保存草稿都不丢；预览态只更新文本，不重建节点。
        if (!editing && note && markdownHandle) markdownHandle.update({ text: bodyOf(note) });
        renderSaveState();
        return;
      }
      // 重建前释放上一轮编辑区挂载的全部控件，并中止编辑区子 AbortController，
      // 杜绝切换笔记或切换编辑/预览时残留宿主 portal 控件。
      for (const handle of editorWidgets.splice(0)) handle.dispose();
      if (editorScope) editorScope.abort();
      editorScope = lifetime(signal);
      const editorSignal = editorScope.signal;
      editorKey = key;
      markdownHandle = null;
      editorArea = null; saveStateLabel = null; refineButton = null; editorTitleInput = null;
      // 换笔记时重置保存状态与内联错误：上一条笔记的状态不串台。
      if (editorNoteId !== (note?.id ?? null)) { editorNoteId = note?.id ?? null; saveState = 'idle'; editorErrorText = ''; }
      editorRoot.replaceChildren();
      // 编辑区顶部的内联错误提示（保存失败、模型不可用等）。
      const editorError = el('p', 'nt-editor-error');
      editorError.setAttribute('role', 'alert');
      editorError.textContent = editorErrorText;
      editorRoot.append(editorError);
      if (!note) {
        editorRoot.append(el('p', 'nt-empty', 'Select a note to read or edit it.'));
        return;
      }
      if (editing && draftFor !== note.id) { draft = String(note.body ?? ''); draftFor = note.id; }
      if (titleFor !== note.id) { titleValue = String(note.title ?? ''); titleFor = note.id; titleTouched = false; }
      const bar = el('div', 'nt-editor-bar');
      const title = el('input', 'nt-title');
      title.value = titleValue;
      title.setAttribute('aria-label', TITLE_LABEL);
      title.addEventListener('input', () => { titleValue = title.value; titleTouched = true; markUnsaved(); }, { signal: editorSignal });
      editorTitleInput = title;
      bar.append(title);
      // 保存状态标签：Unsaved / Saving… / Saved。
      const stateLabel = el('span', 'nt-save-state');
      stateLabel.setAttribute('aria-live', 'polite');
      stateLabel.textContent = SAVE_LABEL[saveState] ?? '';
      saveStateLabel = stateLabel;
      bar.append(stateLabel);
      const actions = el('div', 'nt-actions');
      bar.append(actions);
      editorRoot.append(bar, renderMeta(state, note, editorSignal));
      const pane = el('div', 'nt-pane');
      editorRoot.append(pane);
      // 操作按钮全部登记到本轮编辑区控件表：重建时统一释放。
      editorWidgets.push(button(actions, editing ? 'Preview' : 'Edit', async () => {
        await flushDraft();
        editing = !editing;
        render();
      }, editorSignal));
      editorWidgets.push(button(actions, 'Save', () => flushDraft({ force: true }), editorSignal, { variant: 'default' }));
      refineButton = button(actions, 'Refine with AI', async () => {
        await flushDraft();
        await refineNote(note, editorSignal, refineButton);
      }, editorSignal);
      editorWidgets.push(refineButton);
      editorWidgets.push(button(actions, 'Move to folder', () => moveNote(note, editorSignal), editorSignal));
      editorWidgets.push(button(actions, 'Export md', async () => {
        await flushDraft();
        await exportNote(note, editorSignal);
      }, editorSignal));
      editorWidgets.push(button(actions, 'Delete', () => deleteNote(note, editorSignal), editorSignal, { variant: 'destructive' }));
      if (editing) {
        // 编辑区是插件自有的多行 textarea：Enter 正常换行，不被任何提交逻辑拦截；
        // Ctrl/Cmd+S 触发一次即时保存。宿主聊天输入框的「Enter 即发送」约定不适用长文笔记。
        const area = el('textarea', 'nt-editor-textarea');
        area.setAttribute('aria-label', EDITOR_LABEL);
        area.value = bodyOf(note);
        area.addEventListener('input', () => { draft = area.value; markUnsaved(); }, { signal: editorSignal });
        area.addEventListener('keydown', event => {
          if (!(event.ctrlKey || event.metaKey) || (event.key !== 's' && event.key !== 'S')) return;
          event.preventDefault();
          void flushDraft({ force: true });
        }, { signal: editorSignal });
        editorArea = area;
        pane.append(area);
        // 立即新建后把焦点交给编辑区。
        if (focusTarget === note.id) { focusTarget = null; area.focus?.(); }
      } else {
        markdownHandle = widget(ctx.ui.mountMarkdown(pane, { text: bodyOf(note) }, { signal: editorSignal }), editorSignal);
        editorWidgets.push(markdownHandle);
      }
    }
    // 视图级回调：保存状态标签与内联错误由当前视图提供，未挂载时为空实现。
    renderSaveState = () => { if (saveStateLabel) saveStateLabel.textContent = SAVE_LABEL[saveState] ?? ''; };
    // 草稿同步：把当前草稿写回编辑区输入框（AI 整理落库后用）。
    syncEditorDraft = () => { if (editorArea) editorArea.value = draft; };
    showEditorError = text => {
      editorErrorText = String(text ?? '');
      const node = editorRoot.querySelector('.nt-editor-error');
      if (node && !signal.aborted) node.textContent = editorErrorText;
    };
    render = () => {
      if (signal.aborted) return;
      const state = snapshot;
      renderTree(state); renderList(state); renderEditor(state);
    };
    // 列表栏的「New note」：立即创建一条归入当前选中文件夹的笔记并聚焦编辑区。
    button(listBar, 'New note', () => createNoteImmediately(), signal, { variant: 'default' });
    button(toolbar, 'New folder', () => createFolder(signal), signal);
    observe((state, loadError) => {
      if (signal.aborted) return;
      if (loadError) { showError(loadError); return; }
      showError(''); render();
    }, signal);
    return () => {
      scope.abort();
      // 卸载前清理自动保存定时器，并把未保存改动写回账本。
      if (autosaveTimer) { clearTimeout(autosaveTimer); autosaveTimer = null; }
      void persistDraft(selectedNoteId, { silent: true });
      render = () => {}; renderSaveState = () => {}; showEditorError = () => {}; syncEditorDraft = () => {};
      viewScopeSignal = null;
      root.remove();
    };
  }

  registrations.push(ctx.registerView({ id: 'library', name: 'Notes', mount: mountLibrary }));
  // 侧栏入口只负责打开笔记库视图，不再占用笔记库内部的新建快捷键。
  registrations.push(ctx.registerAction({
    id: 'open-notes', name: 'Notes',
    run: () => ctx.app.openView('library'),
  }));
  registrations.push(ctx.placeAction({ id: 'open-notes-sidebar', actionId: 'open-notes', location: 'sidebar' }));
  // 会话内捕获：默认 mod+shift+s，只在教学与练习会话里生效。
  registrations.push(ctx.registerAction({
    id: 'capture-note', name: 'Save note',
    shortcut: { scope: { sessions: ['teaching', 'practice'] }, defaultBinding: 'mod+shift+s' },
    run(context) {
      if (context.surface !== 'session') { void ctx.app.openView('library'); return; }
      void captureNote(context.view, ctx.signal);
    },
  }));
  registrations.push(ctx.placeAction({ id: 'capture-note-top-bar', actionId: 'capture-note', location: 'top-bar', sessions: ['teaching', 'practice'] }));
  // 笔记库内新建：默认 mod+shift+n，只在笔记库视图里生效。
  registrations.push(ctx.registerAction({
    id: 'new-note', name: 'New note',
    shortcut: { scope: { views: ['library'] }, defaultBinding: 'mod+shift+n' },
    run() {
      ctx.app.openView('library');
      void createNoteImmediately();
    },
  }));
  registrations.push(ctx.onNotification(() => { void refresh(); }));
  registrations.push(ctx.onResync(() => { void refresh(); }));
  const dispose = () => { for (const unregister of registrations.splice(0).reverse()) unregister(); observers.clear(); };
  ctx.cleanup(dispose);
  return dispose;
}
