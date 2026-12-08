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
// flush 补存轮数上限：写入期间的新输入必须补存，但轮数封顶以杜绝死循环。
const FLUSH_ROUNDS = 4;
// 溯源栏里捕获引文的展示上限：超出部分截断，全文放在 title 属性里。
const CAPTURED_PREVIEW = 160;
// 更新时间展示口径：短格式本地化、不带秒（当年省略年份，跨年带年份），
// 完整时间放在 title 属性里。列表行与归属栏共用同一套格式。
const TIME_WITH_YEAR = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const TIME_NO_YEAR = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
function shortTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const formatter = date.getFullYear() === new Date().getFullYear() ? TIME_NO_YEAR : TIME_WITH_YEAR;
  return formatter.format(date);
}
function fullTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
}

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

// 去除行首的 Markdown 标题标记（#~###### 且其后是空白或行尾）并去首尾空白。
// '# Title' → 'Title'，'#123' 保持原样；标题解析与摘要去重共用同一口径。
function stripHeadingMarker(line) {
  return String(line ?? '').replace(/^#{1,6}(?=\s|$)/, '').trim();
}

// 正文首个非空行：只去除行首的 Markdown 标题标记（#~###### 且其后是空白或行尾），
// '# Title' → 'Title'，'#123' 保持原样；长度不超过标题上限。
function firstLineTitle(body) {
  const line = String(body ?? '').split('\n').map(item => item.trim()).find(item => item.length) ?? '';
  return stripHeadingMarker(line).slice(0, TITLE_LIMIT);
}

// 列表摘要：正文首个非空行；该行去除行首 Markdown 标题标记并去首尾空白后与标题相同时，
// 取下一个非空行，避免重复（默认标题由 '# 标题' 自动补全而来时摘要不得再重复该行）。
// 摘要显示的仍是该行原文（不剥标记、不截断）；
// 正文所有非空行去标记后都与标题相同时摘要为空串（宁可空着也不重复标题）。
function summaryOf(note) {
  const lines = String(note.body ?? '').split('\n').map(line => line.trim()).filter(Boolean);
  const title = String(note.title ?? '').trim();
  const index = lines.findIndex(line => stripHeadingMarker(line) !== title);
  return index === -1 ? '' : lines[index];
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
  const expanded = new Set();
  // 编辑态：正文草稿、标题草稿与保存状态都是「当前选中笔记」的属性，跨视图重挂载保留。
  let editing = false;
  let draft = '', draftFor = null;
  let titleValue = '', titleFor = null, titleTouched = false;
  let saveState = 'idle';
  let autosaveTimer = null;
  // 需要聚焦编辑区的笔记 id：跨入口的「立即新建」用它把焦点交给编辑区。
  let focusTarget = null;
  // 弹窗关闭后仍要把焦点交回编辑区的笔记 id：
  // 宿主的 HostDialog 在弹窗卸载时会排入 setTimeout(restoreFocus) 把焦点抢回打开者，
  // 插件必须记下这条笔记，等宿主把焦点抢走之后再把焦点交回编辑区。
  let focusAfterDialog = null;
  // 当前编辑区的标题输入框：自动补全落库后要把它同步成补全结果。
  let editorTitleInput = null;
  // 离开/切换流程进行中：进行中的重复触发一律忽略。
  let switching = false;
  // 同一笔记的落库串行化：进行中的 promise 会被下一次写入等待，杜绝并发乱序覆盖。
  let writeInFlight = null;
  // 视图级渲染入口：mountLibrary 挂载时接管，未挂载时为空实现。
  let render = () => {};
  let renderSaveState = () => {};
  let showEditorError = () => {};
  // 视图级草稿同步：AI 整理落库后把新正文写回编辑区输入框。
  let syncEditorDraft = () => {};
  // 视图级错误清理：保存成功后收起编辑区顶部的内联错误提示。
  let clearEditorError = () => {};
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
    // 排序在前端统一执行：最近更新的永远在前，不依赖最近一次后端调用的返回顺序。
    // 时间相同保持原有相对顺序（排序稳定），不会让同刻笔记互相跳动。
    return [...notes].sort((left, right) => {
      const a = String(left?.updated_at ?? ''), b = String(right?.updated_at ?? '');
      if (a === b) return 0;
      return a < b ? 1 : -1;
    });
  }
  const selectedNote = state => state.notes.find(note => note.id === selectedNoteId) ?? null;
  // 当前笔记的可见正文：有草稿时用草稿，否则用账本正文。
  const bodyOf = note => draftFor === note.id ? draft : String(note.body ?? '');

  // 标题解析（唯一入口）：标题框去首尾空白后非空则用它；
  // 为空（用户清空或未改写）时，账本标题非占位就保留账本标题，
  // 否则取正文首个非空行补全；仍为空则用 Untitled（绝不落库空白标题）。
  function resolveTitle(note) {
    const typed = String(titleValue ?? '').trim();
    if (typed) return typed;
    const ledger = String(note.title ?? '').trim();
    if (ledger && ledger !== UNTITLED) return ledger;
    const derived = firstLineTitle(bodyOf(note));
    return derived || UNTITLED;
  }
  // 某条笔记相对账本是否有未落库的改动（标题按归一后的解析值比较）。
  function dirtyFor(noteId) {
    const note = snapshot.notes.find(item => item.id === noteId);
    if (!note) return false;
    const title = resolveTitle(note);
    return bodyOf(note) !== String(note.body ?? '') || title !== String(note.title ?? '').trim();
  }
  // 当前选中笔记是否存在未落库的改动。
  function dirtyState() {
    return dirtyFor(selectedNoteId);
  }
  // 保存收尾：草稿相对账本仍有改动则保持「未保存」并继续安排自动保存，
  // 否则置为「已保存」；两种情况都清除内联错误提示。
  function settleSaveState(noteId) {
    if (dirtyFor(noteId)) {
      saveState = 'unsaved'; renderSaveState(); scheduleAutosave();
    } else {
      saveState = 'saved'; renderSaveState();
    }
    clearEditorError();
  }
  // 落库当前草稿：失败时保留草稿与未保存状态，并把原因交给内联错误提示。
  async function doPersist(noteId, persistOptions = {}) {
    const note = snapshot.notes.find(item => item.id === noteId);
    if (!note) return false;
    const body = bodyOf(note);
    const title = resolveTitle(note);
    const unchanged = body === String(note.body ?? '') && title === String(note.title ?? '').trim();
    // 草稿与账本一致：不写账本。没有改动就不该产生冗余账本行、
    // 也不该把 updated_at 前移（那会让笔记在按更新时间倒序的列表里跳到顶部）。
    if (unchanged) {
      if (!persistOptions.silent) settleSaveState(noteId);
      return true;
    }
    if (!persistOptions.silent) { saveState = 'saving'; renderSaveState(); }
    try {
      const updated = await ctx.call('notes.update', { id: noteId, title, body });
      publish({ notes: updated.notes, folders: updated.folders });
      // 落库标题回填标题框：用户正在输入时不覆盖他正在写的内容。
      if (!titleTouched && titleFor === noteId && titleValue.trim() !== title) {
        titleValue = title;
        if (editorTitleInput) editorTitleInput.value = title;
      }
      // 保存期间又有新输入 → 保持未保存并继续安排自动保存，不得误显「Saved」。
      if (!persistOptions.silent) settleSaveState(noteId);
      return true;
    } catch (cause) {
      if (!persistOptions.silent) { saveState = 'unsaved'; renderSaveState(); showEditorError(message(cause)); }
      return false;
    }
  }
  // 同一笔记的写入串行化：进行中的 promise 会被下一次写入等待，避免乱序覆盖。
  function persistDraft(noteId, persistOptions = {}) {
    const previous = writeInFlight;
    const promise = (async () => {
      // 前一次写入失败不阻塞本次：失败原因已由内联提示如实展示。
      if (previous) { try { await previous.promise; } catch { /* 忽略前一次失败 */ } }
      return doPersist(noteId, persistOptions);
    })();
    writeInFlight = { noteId, promise };
    promise.finally(() => { if (writeInFlight?.promise === promise) writeInFlight = null; });
    return promise;
  }
  // flush：切换笔记、切换模式、触发整理或导出、卸载视图前把未保存改动写回账本。
  // 写入期间的新输入不得丢失：写完若草稿仍与账本不一致就继续补存，
  // 轮数上限杜绝因前后端归一差异导致的死循环。
  async function flushDraft() {
    if (autosaveTimer) { clearTimeout(autosaveTimer); autosaveTimer = null; }
    if (!selectedNoteId) return true;
    const target = selectedNoteId;
    for (let round = 0; round < FLUSH_ROUNDS; round++) {
      // 首轮还要看「本笔记的写入是否尚未落定」：写入进行中时账本快照是旧的，
      // 单看草稿与旧快照的差异会漏判。是否真的要写由 doPersist 的短路判断，
      // 因此首轮多进来一次也不会产生冗余写入。
      const needWrite = round === 0 ? (dirtyFor(target) || writeInFlight?.noteId === target) : dirtyFor(target);
      if (!needWrite) return true;
      const ok = await persistDraft(target);
      if (!ok) return false;
      // 已经切走：当前笔记的草稿已落库，不再补存。
      if (target !== selectedNoteId) return true;
      if (!dirtyFor(target)) return true;
    }
    // 轮数用尽仍不一致：如实报错并阻止切换，草稿留在编辑区不丢。
    showEditorError('The draft could not be saved completely. Please retry saving.');
    return false;
  }
  // 手动保存的统一入口：Ctrl/Cmd+S 与「Save」按钮走同一条路径，
  // 与自动保存同口径——没有改动就不写账本，只把标签置为「已保存」作为操作反馈。
  async function saveNow() {
    const ok = await flushDraft();
    if (!ok) return false;
    if (saveState === 'idle') { saveState = 'saved'; renderSaveState(); }
    return true;
  }
  // 空笔记清理：正文为空且标题仍是默认占位时，离开即自动删除（失败不阻塞切换）。
  async function cleanupEmptyNote(noteId) {
    const note = snapshot.notes.find(item => item.id === noteId);
    if (!note) return;
    const bodyEmpty = String(note.body ?? '').trim() === '';
    const titleUntouched = !titleTouched && String(note.title ?? '') === UNTITLED;
    if (!bodyEmpty || !titleUntouched) return;
    try {
      const updated = await ctx.call('notes.delete', { id: noteId });
      if (!ctx.signal.aborted) publish({ notes: updated.notes, folders: updated.folders });
    } catch {
      // 清理失败不阻塞切换：笔记只是留在库里，不丢内容。
    }
  }
  // 离开当前笔记的统一入口：任何改变「当前选中笔记」的操作都先走这里。
  // flush 失败时返回 false，调用方必须阻止本次切换并保留草稿与内联错误提示。
  async function leaveCurrentNote() {
    if (switching) return false;
    switching = true;
    try {
      const target = selectedNoteId;
      const flushed = await flushDraft();
      if (!flushed) return false;
      if (target) await cleanupEmptyNote(target);
      return true;
    } finally {
      switching = false;
    }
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
  // 标记未保存：如实反映「草稿与账本是否一致」。
  // 改了又改回原样时草稿已与账本一致，标签必须立刻回到「已保存」，
  // 不能停在「Unsaved」诱使学习者反复手动保存。
  function markUnsaved() {
    // 本笔记的写入还没落定时不做判断：账本快照是旧的，说不准草稿是否已同步。
    const writing = writeInFlight?.noteId === selectedNoteId;
    if (!writing && !dirtyState()) {
      if (autosaveTimer) { clearTimeout(autosaveTimer); autosaveTimer = null; }
      // 尚未做过任何保存动作时保持 idle（标签为空），其余情况如实显示「已保存」。
      if (saveState !== 'idle') { saveState = 'saved'; renderSaveState(); }
      clearEditorError();
      return;
    }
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
          // 水平行：名称按钮占满余宽并单行省略，右侧同行放行菜单图标按钮。
          const row = el('div', 'nt-tree-row');
          const label = el('button', 'nt-tree-label');
          label.type = 'button';
          label.textContent = folder.name;
          label.title = folder.name;
          if (selectedFolderId === folder.id) label.classList.add('nt-tree-label-selected');
          // 切换文件夹前先离开当前笔记：草稿落库失败则阻止切换。
          label.addEventListener('click', async () => {
            const left = await leaveCurrentNote();
            if (!left) return;
            selectedFolderId = folder.id; selectedNoteId = null; render();
          }, { signal });
          row.append(label);
          const menuButton = ctx.ui.mountButton(row, {
            label: `Folder actions for ${folder.name}`,
            icon: ICON_MORE,
            iconOnly: true,
            title: `Folder actions for ${folder.name}`,
            size: 'sm', variant: 'ghost',
            onClick: () => ctx.ui.openMenu(row, {
              label: `Folder actions for ${folder.name}`,
              items: [
                { key: 'subfolder', label: 'New subfolder', onSelect: () => createFolder(viewSignal, folder.id) },
                { key: 'rename', label: 'Rename folder', onSelect: () => renameFolder(folder, viewSignal) },
                { key: 'delete', label: 'Delete folder', onSelect: () => deleteFolder(folder, viewSignal) },
              ],
            }, { signal: viewSignal }),
          }, { signal });
          container.append(row);
          // 清理回调：释放行菜单控件，并把本行 DOM 一并摘掉（宿主重绘时不会留下孤儿节点）。
          return () => { menuButton.dispose(); row.remove(); };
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
        // 新建子文件夹后自动展开父级，新文件夹即时可见。
        if (created.folder?.parent_id) expanded.add(created.folder.parent_id);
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
      // 新笔记的标题框留空（占位提示 Untitled）：未改写时按默认标题规则自动补全。
      titleValue = ''; titleFor = created.note.id; titleTouched = false;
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
      // 溯源信息只展示来源会话、捕获时间与摘录来源：内部消息 id 只留在数据里，不上界面。
      const from = selection ? 'Page selection' : (excerpt.text ? 'Assistant message' : 'Nothing captured');
      const rows = [['Session', sessionTitle], ['Captured', new Date().toLocaleString()], ['From', from]];
      for (const [label, value] of rows) { source.append(el('dt', 'nt-source-label', label), el('dd', 'nt-source-value', value)); }
      root.append(el('p', 'nt-muted', 'The note keeps this session reference so you can find it again.'), source);
      // 两个保存入口共用同一条落库路径：先离开当前笔记（flush 失败则阻断、不丢捕获内容），
      // 再落库；「Save note」留在当前会话，「Save & open in Notes」落库后打开笔记库。
      const save = async open => {
        const left = await leaveCurrentNote();
        if (!left) throw new Error('The current draft could not be saved, so the captured note was not saved.');
        const created = await ctx.call('notes.create', {
          title: title.value,
          body: body.value,
          folderId: select.value || null,
          source: { kind: 'session', session_id: String(view?.sessionId ?? ''), message_id: excerpt.messageId, session_title: sessionTitle, captured_text: body.value },
        });
        if (ds.aborted) return;
        // 先关闭捕获对话框，再切换选中笔记并广播：
        // 宿主 HostDialog 在弹窗卸载时排入 setTimeout(restoreFocus)，
        // 若编辑区先拿到焦点，宿主会把焦点抢回打开者（焦点在弹窗关闭后丢失）。
        // 先卸载弹窗，编辑区的聚焦就会落在宿主的焦点交接之前。
        close();
        if (ctx.signal.aborted) return;
        // 先切换选中笔记再广播：详情区（溯源栏、编辑区）必须渲染刚捕获的这条笔记。
        selectedNoteId = created.note.id;
        // 打开笔记库时记下「弹窗关闭后仍要把焦点交回编辑区」的笔记。
        if (open) { editing = true; focusTarget = created.note.id; focusAfterDialog = created.note.id; }
        publish({ notes: created.notes, folders: created.folders });
        // 打开笔记库由宿主导航负责：插件自己不切换视图。
        if (open) ctx.app.openView?.('library');
      };
      button(actions, 'Save note', run(async () => { await save(false); }), ds, { variant: 'default' });
      button(actions, 'Save & open in Notes', run(async () => { await save(true); }), ds, { variant: 'outline' });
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
        // 重命名的是当前选中笔记时，编辑区标题框与标题草稿同步为新标题，
        // 并标记为「用户已改写」——后续保存不会把标题改回旧值。
        if (note.id === selectedNoteId) {
          titleValue = title.value; titleFor = note.id; titleTouched = true;
          if (editorTitleInput) editorTitleInput.value = title.value;
        }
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
    // 笔记库默认处于编辑态：进入视图即可直接输入，不必先点「Edit」。
    // 同一次使用中切到预览后保持预览，直到再次切换或新建笔记。
    editing = true;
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
    // 归属栏的独立容器与生命周期：只在归属数据变化时重建，
    // 不动标题框、操作条与正文编辑区（重绘隔离规则不变）。
    const metaSlot = el('div', 'nt-meta-slot');
    let metaScope = null, metaWidgets = [], metaSignature = null;
    // 弹窗关闭后的焦点交接定时器：等宿主卸载捕获弹窗后再把焦点交回编辑区。
    let focusTimer = null;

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
          // 水平行：名称按钮占满余宽并单行省略，计数列由宿主树渲染在右侧。
          const row = el('div', 'nt-tree-row');
          const label = el('button', 'nt-tree-label');
          label.type = 'button';
          label.textContent = 'All notes';
          label.title = 'All notes';
          if (selectedFolderId === null) label.classList.add('nt-tree-label-selected');
          // 回到 All notes 同样先离开当前笔记：草稿落库失败则阻止切换。
          label.addEventListener('click', async () => {
            const left = await leaveCurrentNote();
            if (!left) return;
            selectedFolderId = null; selectedNoteId = null; render();
          }, { signal: treeSignal });
          row.append(label);
          node.append(row);
          return () => { row.remove(); };
        },
        cells: { count: String(state.notes.length) },
      }, ...folderRows(state, null, signal)];
      const props = { label: 'Folders', rows, columns: [{ key: 'count', header: 'Notes', width: 44, align: 'right' }] };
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
        // 三种空态：库为空给新建引导；搜索或筛选无匹配给清空入口；
        // 选中文件夹为空时只提示「文件夹为空」，不出现清空筛选按钮。
        const filtering = Boolean(searchText.trim()) || sourceFilter !== 'all';
        if (filtering) {
          listRoot.append(el('p', 'nt-empty', 'No notes match the current search and source filter.'));
          const clear = el('button', 'nt-link', 'Clear filters');
          clear.addEventListener('click', () => { clearFilters(); }, { signal: listSignal });
          listRoot.append(clear);
        } else if (selectedFolderId !== null) {
          listRoot.append(el('p', 'nt-empty', 'This folder is empty. Notes captured or written here will show up in this list.'));
        } else {
          listRoot.append(el('p', 'nt-empty', 'No notes here yet. Use New note to write one, or capture one from a session.'));
        }
      }
      const list = el('ul', 'nt-notes');
      for (const note of visible) {
        const item = el('li', 'nt-item');
        if (note.id === selectedNoteId) item.classList.add('nt-item-selected');
        const head = el('button', 'nt-item-title', note.title);
        // 切换笔记前先离开当前笔记：草稿落库失败则阻止切换，保留草稿与错误提示。
        head.addEventListener('click', async () => {
          if (note.id === selectedNoteId) {
            // 点击已选中的行：不走离开流程，也不重建编辑区，只把焦点交回编辑区。
            focusEditor();
            return;
          }
          const left = await leaveCurrentNote();
          if (!left) return;
          selectedNoteId = note.id;
          // 选中即聚焦：焦点交给编辑区，点击列表行后可直接开始输入。
          focusTarget = note.id;
          render();
        }, { signal: listSignal });
        const summary = el('p', 'nt-item-summary', summaryOf(note));
        const meta = el('div', 'nt-item-meta');
        // 更新时间：短格式（不带秒），完整时间放在 title 属性里。
        const time = el('span', 'nt-item-time', shortTime(note.updated_at));
        time.setAttribute('title', fullTime(note.updated_at));
        meta.append(time);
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
    // 归属栏有独立的生命周期与数据签名：只在归属数据变化时重建，
    // 数据未变化时控件原样保留（不打断正在展开的下拉）。
    function metaSignatureOf(state, note) {
      if (!note) return 'empty';
      const source = note.source ?? {};
      const folders = state.folders
        .map(folder => `${folder.id}\u0000${folder.name}\u0000${folder.parent_id ?? ''}`)
        .join('\u0001');
      return JSON.stringify([
        note.id, note.folder_id ?? '', note.updated_at ?? '',
        source.kind ?? '', source.session_id ?? '', source.session_title ?? '',
        source.captured_text ?? '', source.message_id ?? '', folders,
      ]);
    }
    // 释放归属栏挂载的全部宿主控件，并中止它的子作用域。
    function disposeMeta() {
      for (const handle of metaWidgets.splice(0)) handle.dispose();
      if (metaScope) { metaScope.abort(); metaScope = null; }
      metaSignature = null;
      metaSlot.replaceChildren();
    }
    function renderMeta(state, note) {
      metaSignature = metaSignatureOf(state, note);
      for (const handle of metaWidgets.splice(0)) handle.dispose();
      if (metaScope) metaScope.abort();
      metaScope = lifetime(signal);
      const metaSignal = metaScope.signal;
      const meta = el('div', 'nt-meta');
      const badgeSlot = el('span', 'nt-badge');
      meta.append(badgeSlot);
      metaWidgets.push(widget(ctx.ui.mountBadge(badgeSlot, { text: sourceLabel(note.source?.kind), color: SOURCE_COLOR[note.source?.kind] ?? SOURCE_COLOR.manual }, { signal: metaSignal }), metaSignal));
      const kind = note.source?.kind;
      if (kind === 'session' || kind === 'agent') {
        const sessionTitle = String(note.source?.session_title ?? '') || String(note.source?.session_id ?? '') || 'Untitled session';
        meta.append(el('span', 'nt-source-title', sessionTitle));
        // 来源会话回跳：先 flush 草稿，再确认会话仍在，最后经宿主导航打开该会话。
        const sessionId = String(note.source?.session_id ?? '').trim();
        if (sessionId) {
          metaWidgets.push(button(meta, 'Open session', async () => {
            const ok = await flushDraft();
            if (!ok) return;
            if (!(await sessionExists(sessionId))) {
              showEditorError(`The source session of this note is no longer available.`);
              return;
            }
            ctx.app.openSession?.(sessionId);
          }, metaSignal));
        }
      }
      // 所属文件夹下拉：切换即落库并刷新树与列表。
      const { wrapper, select } = folderSelect(state, note.folder_id ?? '', 'Folder', 'nt-folder-select');
      select.setAttribute('aria-label', 'Folder');
      select.addEventListener('change', async () => {
        try {
          const updated = await ctx.call('notes.update', { id: note.id, folderId: select.value || null });
          if (metaSignal.aborted) return;
          publish({ notes: updated.notes, folders: updated.folders });
        } catch (cause) { showEditorError(message(cause)); }
      }, { signal: metaSignal });
      meta.append(wrapper);
      // 更新时间：短格式（不带秒），完整时间放在 title 属性里。
      const updated = el('span', 'nt-updated', `Updated ${shortTime(note.updated_at)}`);
      updated.setAttribute('title', fullTime(note.updated_at));
      meta.append(updated);
      // 捕获引文：超过展示上限时截断，全文放在 title 属性里。
      const captured = String(note.source?.captured_text ?? '');
      if (captured) {
        const shown = captured.length > CAPTURED_PREVIEW ? `${captured.slice(0, CAPTURED_PREVIEW)}…` : captured;
        const quote = el('blockquote', 'nt-captured', shown);
        quote.setAttribute('title', captured);
        meta.append(quote);
      }
      metaSlot.replaceChildren(meta);
    }
    // 来源会话是否仍然存在：经后端只读 RPC 查询。
    // 真实宿主的学习上下文只在后端上下文上，前端没有 learning，必须问后端。
    async function sessionExists(sessionId) {
      try {
        const result = await ctx.call('notes.session.exists', { session_id: sessionId });
        return Boolean(result?.exists);
      } catch {
        return false;
      }
    }
    // 把焦点交回编辑区：编辑态聚焦正文输入框，预览态聚焦编辑区容器。
    function focusEditor() {
      if (editing && editorArea) { editorArea.focus?.(); return; }
      editorRoot.setAttribute('tabindex', '-1');
      editorRoot.focus?.();
    }
    // 弹窗关闭后的焦点交接：宿主 HostDialog 在弹窗卸载时排入 setTimeout(restoreFocus)，
    // 会把焦点从编辑区抢回打开者（真实场景里打开者是 document.body）。
    // 这里等弹窗真正卸载后再把焦点交回编辑区：
    // 早于宿主回焦时由 focusin 推进 focusRevision 让宿主放弃回焦，
    // 晚于宿主回焦时把被抢走的焦点拿回来；第二拍兜底再确认一次。
    function scheduleDialogFocusHandoff(noteId) {
      if (focusTimer) { clearTimeout(focusTimer); focusTimer = null; }
      let attempts = 0;
      const handoff = () => {
        focusTimer = null;
        if (signal.aborted || selectedNoteId !== noteId) return;
        const doc = editorRoot.ownerDocument ?? globalThis.document;
        // 弹窗还在 DOM 里：等 React 完成卸载再继续（最多 10 拍）。
        if (doc?.querySelector?.('[data-plugin-ui-dialog]') && attempts < 10) {
          attempts += 1;
          focusTimer = setTimeout(handoff, 0);
          return;
        }
        focusEditor();
        // 兜底：宿主的 restoreFocus 若晚于本次聚焦落地，焦点仍会被抢走。
        focusTimer = setTimeout(() => {
          focusTimer = null;
          if (signal.aborted || selectedNoteId !== noteId) return;
          const target = editing ? editorArea : editorRoot;
          if (doc?.activeElement !== target) focusEditor();
        }, 0);
      };
      focusTimer = setTimeout(handoff, 0);
    }
    function renderEditor(state) {
      const note = selectedNote(state);
      const key = note ? `${note.id}:${editing ? 'edit' : 'read'}` : 'empty';
      if (key === editorKey) {
        // 后台刷新（如 notes-changed）不重建编辑区：编辑态保持同一个 textarea，
        // 焦点、选区与未保存草稿都不丢；预览态只更新文本，不重建节点。
        if (!editing && note && markdownHandle) markdownHandle.update({ text: bodyOf(note) });
        renderSaveState();
        // 归属栏只在归属数据变化时重建：数据未变就不动它的控件（不打断展开中的下拉）。
        if (note) {
          if (metaSignatureOf(state, note) !== metaSignature) renderMeta(state, note);
        } else if (metaSignature !== null) {
          disposeMeta();
        }
        return;
      }
      // 换 key 重建：上一轮的焦点交接定时器作废（目标笔记或视图都已变化）。
      if (focusTimer) { clearTimeout(focusTimer); focusTimer = null; }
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
      // 归属栏随编辑区一起重建：先释放上一轮的归属控件。
      disposeMeta();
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
      // 标题草稿属于「当前选中笔记」：换笔记时重新取账本标题；
      // 账本标题仍是默认占位时标题框留空（用 placeholder 提示），保存时按默认标题规则补全。
      if (titleFor !== note.id) {
        const ledger = String(note.title ?? '');
        titleValue = ledger === UNTITLED ? '' : ledger;
        titleFor = note.id; titleTouched = false;
      }
      const bar = el('div', 'nt-editor-bar');
      const title = el('input', 'nt-title');
      title.value = titleValue;
      title.setAttribute('aria-label', TITLE_LABEL);
      title.setAttribute('placeholder', UNTITLED);
      // 标题长度上限与账本一致（200 字符）。
      title.maxLength = TITLE_LIMIT;
      title.setAttribute('maxlength', String(TITLE_LIMIT));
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
      // 快捷键绑定在编辑区容器上：标题框、编辑态与预览态下都能拦截 Ctrl/Cmd+S。
      editorRoot.addEventListener('keydown', event => {
        if (!(event.ctrlKey || event.metaKey) || (event.key !== 's' && event.key !== 'S')) return;
        event.preventDefault();
        void saveNow();
      }, { signal: editorSignal });
      const pane = el('div', 'nt-pane');
      editorRoot.append(bar, metaSlot, pane);
      // 归属栏内容填进独立容器：编辑区重建不影响它的控件句柄归属。
      renderMeta(state, note);
      // 操作按钮全部登记到本轮编辑区控件表：重建时统一释放。
      editorWidgets.push(button(actions, editing ? 'Preview' : 'Edit', async () => {
        // 切换模式前 flush：落库失败则保持当前模式，草稿与提示都留在原处。
        const ok = await flushDraft();
        if (!ok) return;
        editing = !editing;
        render();
      }, editorSignal));
      editorWidgets.push(button(actions, 'Save', () => saveNow(), editorSignal, { variant: 'default' }));
      refineButton = button(actions, 'Refine with AI', async () => {
        // 整理前 flush：落库失败则不发起整理请求，避免拿旧正文去整理。
        const ok = await flushDraft();
        if (!ok) return;
        await refineNote(note, editorSignal, refineButton);
      }, editorSignal);
      editorWidgets.push(refineButton);
      editorWidgets.push(button(actions, 'Move to folder', () => moveNote(note, editorSignal), editorSignal));
      editorWidgets.push(button(actions, 'Export md', async () => {
        const ok = await flushDraft();
        if (!ok) return;
        await exportNote(note, editorSignal);
      }, editorSignal));
      editorWidgets.push(button(actions, 'Delete', () => deleteNote(note, editorSignal), editorSignal, { variant: 'destructive' }));
      if (editing) {
        // 编辑区是插件自有的多行 textarea：Enter 正常换行，不被任何提交逻辑拦截；
        // Ctrl/Cmd+S 的拦截绑定在编辑区容器上（覆盖标题框与预览态）。
        const area = el('textarea', 'nt-editor-textarea');
        area.setAttribute('aria-label', EDITOR_LABEL);
        area.value = bodyOf(note);
        area.addEventListener('input', () => { draft = area.value; markUnsaved(); }, { signal: editorSignal });
        editorArea = area;
        pane.append(area);
        // 选中即聚焦：编辑态把焦点交给正文输入框。
        if (focusTarget === note.id) { focusTarget = null; focusEditor(); }
      } else {
        markdownHandle = widget(ctx.ui.mountMarkdown(pane, { text: bodyOf(note) }, { signal: editorSignal }), editorSignal);
        editorWidgets.push(markdownHandle);
        // 预览态没有输入框：焦点交给编辑区容器（可编程聚焦，不进 Tab 序列）。
        if (focusTarget === note.id) {
          focusTarget = null;
          focusEditor();
        }
      }
      // 捕获弹窗刚关闭：把焦点交接排到宿主 restoreFocus 之后，焦点不会被抢回打开者。
      if (focusAfterDialog === note.id) {
        focusAfterDialog = null;
        scheduleDialogFocusHandoff(note.id);
      }
      // 重建编辑区时草稿与账本不一致：显示未保存并安排自动保存，不谎报已保存。
      if (dirtyFor(note.id)) { saveState = 'unsaved'; renderSaveState(); scheduleAutosave(); }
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
    // 保存成功后收起内联错误提示。
    clearEditorError = () => {
      if (!editorErrorText) return;
      editorErrorText = '';
      const node = editorRoot.querySelector('.nt-editor-error');
      if (node && !signal.aborted) node.textContent = '';
    };
    render = () => {
      if (signal.aborted) return;
      const state = snapshot;
      // 选中的文件夹已被删除（含随父文件夹级联删除）→ 回落「All notes」。
      if (selectedFolderId !== null && !state.folders.some(folder => folder.id === selectedFolderId)) selectedFolderId = null;
      renderTree(state); renderList(state); renderEditor(state);
    };
    // 列表栏的「New note」：先离开当前笔记（草稿落库失败则不新建），
    // 再立即创建一条归入当前选中文件夹的笔记并聚焦编辑区。
    button(listBar, 'New note', async () => {
      const left = await leaveCurrentNote();
      if (!left) return;
      await createNoteImmediately();
    }, signal, { variant: 'default' });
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
      // 焦点交接定时器同样要清理：卸载后不得再去聚焦已销毁的编辑区。
      if (focusTimer) { clearTimeout(focusTimer); focusTimer = null; }
      void persistDraft(selectedNoteId, { silent: true });
      disposeMeta();
      render = () => {}; renderSaveState = () => {}; showEditorError = () => {}; syncEditorDraft = () => {}; clearEditorError = () => {};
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
      // 与「New note」按钮同一条路径：先离开当前笔记，草稿落库失败则不新建。
      void (async () => {
        const left = await leaveCurrentNote();
        if (!left) return;
        await createNoteImmediately();
      })();
    },
  }));
  registrations.push(ctx.onNotification(() => { void refresh(); }));
  registrations.push(ctx.onResync(() => { void refresh(); }));
  const dispose = () => { for (const unregister of registrations.splice(0).reverse()) unregister(); observers.clear(); };
  ctx.cleanup(dispose);
  return dispose;
}
