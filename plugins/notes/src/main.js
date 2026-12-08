// Notes plugin frontend: the notes library view (folder tree, note list,
// editor/preview) plus the capture entry points. Every value is owned by the
// plugin; the host widgets are controlled.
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

function lifetime(...parents) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  for (const parent of parents) { if (parent.aborted) abort(); else parent.addEventListener('abort', abort, { once: true }); }
  controller.signal.addEventListener('abort', () => { for (const parent of parents) parent.removeEventListener('abort', abort); }, { once: true });
  return controller;
}

// The last visible assistant text and its message id form the capture excerpt.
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

export function activate(ctx) {
  for (const capability of ['mountBadge', 'mountButton', 'mountComposer', 'mountMarkdown', 'mountTree', 'openDialog', 'openMenu']) {
    if (typeof ctx.ui?.[capability] !== 'function') throw new Error(`Notes requires a newer LearnHarness host with ctx.ui.${capability}. Please update LearnHarness.`);
  }
  const registrations = [], observers = new Set();
  let snapshot = { notes: [], folders: [] };
  let selectedFolderId = null, selectedNoteId = null;
  const expanded = new Set();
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

  function notesOf(state) {
    if (selectedFolderId === null) return state.notes;
    return state.notes.filter(note => note.folder_id === selectedFolderId);
  }
  const selectedNote = state => state.notes.find(note => note.id === selectedNoteId) ?? null;

  function folderRows(folders, parentId) {
    return folders.filter(folder => (folder.parent_id ?? null) === parentId).map(folder => ({
      key: `folder:${folder.id}`,
      content: (container, signal) => {
        const handle = ctx.ui.mountButton(container, {
          label: folder.name,
          size: 'sm',
          variant: selectedFolderId === folder.id ? 'default' : 'ghost',
          onClick: () => { selectedFolderId = folder.id; selectedNoteId = null; render(); },
        }, { signal });
        const menu = ctx.ui.mountButton(container, {
          label: '⋯', iconOnly: true, title: `Actions for ${folder.name}`,
          size: 'sm', variant: 'ghost',
          onClick: () => ctx.ui.openMenu(container, {
            label: `Actions for ${folder.name}`,
            items: [
              { key: 'rename', label: 'Rename folder', onSelect: () => renameFolder(folder, signal) },
              { key: 'delete', label: 'Delete folder', onSelect: () => deleteFolder(folder, signal) },
            ],
          }, { signal }),
        }, { signal });
        return () => { handle.dispose(); menu.dispose(); };
      },
      cells: { count: String(folders.filter(other => other.parent_id === folder.id).length) },
      disclosure: { label: '▸', expanded: expanded.has(folder.id), onChange: value => {
        if (value) expanded.add(folder.id); else expanded.delete(folder.id);
        render();
      } },
      children: folderRows(folders, folder.id),
    }));
  }

  async function createFolder(signal) {
    dialog('New folder', signal, ({ root, actions, signal: ds, run, close }) => {
      const name = field(root, 'Folder name', '');
      button(actions, 'Create', run(async () => {
        const created = await ctx.call('notes.folder.create', { name: name.value });
        if (ds.aborted) return;
        publish({ notes: created.notes, folders: created.folders }); close();
      }), ds, { variant: 'default' });
    });
  }
  async function renameFolder(folder, signal) {
    dialog('Rename folder', signal, ({ root, actions, signal: ds, run, close }) => {
      const name = field(root, 'Folder name', folder.name);
      button(actions, 'Save', run(async () => {
        const updated = await ctx.call('notes.folder.rename', { id: folder.id, name: name.value });
        if (ds.aborted) return;
        publish({ notes: updated.notes, folders: updated.folders }); close();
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
        publish({ notes: updated.notes, folders: updated.folders }); close();
      }), ds, { variant: 'destructive' });
    });
  }
  async function createNote(signal) {
    dialog('New note', signal, ({ root, actions, signal: ds, run, close }) => {
      const title = field(root, 'Title', ''), body = field(root, 'Note (Markdown)', '', 'textarea');
      button(actions, 'Save note', run(async () => {
        const created = await ctx.call('notes.create', { title: title.value, body: body.value, source: { kind: 'manual' } });
        if (ds.aborted) return;
        publish({ notes: created.notes, folders: created.folders });
        selectedNoteId = created.note.id; close();
      }), ds, { variant: 'default' });
    });
  }
  async function captureNote(view, signal) {
    const excerpt = excerptOf(view);
    dialog('Save note from session', signal, ({ root, actions, signal: ds, run, close }) => {
      const title = field(root, 'Title', '');
      const body = field(root, 'Excerpt', excerpt.text, 'textarea');
      const source = el('dl', 'nt-source');
      const rows = [['Session', view?.title ?? ''], ['Message', excerpt.messageId], ['Captured', new Date().toISOString()]];
      for (const [label, value] of rows) { source.append(el('dt', 'nt-source-label', label), el('dd', 'nt-source-value', value)); }
      root.append(el('p', 'nt-muted', 'The note keeps this session reference so you can find it again.'), source);
      button(actions, 'Save note', run(async () => {
        const created = await ctx.call('notes.create', {
          title: title.value,
          body: body.value,
          source: { kind: 'session', session_id: String(view?.sessionId ?? ''), message_id: excerpt.messageId, session_title: String(view?.title ?? ''), captured_text: body.value },
        });
        if (ds.aborted) return;
        publish({ notes: created.notes, folders: created.folders });
        selectedNoteId = created.note.id; close();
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
        publish({ notes: updated.notes, folders: updated.folders }); close();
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
      const select = el('select', 'nt-input');
      const none = el('option', null, 'No folder'); none.value = ''; select.append(none);
      for (const folder of snapshot.folders) { const option = el('option', null, folder.name); option.value = folder.id; select.append(option); }
      select.value = note.folder_id ?? '';
      root.append(el('label', 'nt-field', 'Folder'), select);
      button(actions, 'Move note', run(async () => {
        const updated = await ctx.call('notes.update', { id: note.id, folderId: select.value || null });
        if (ds.aborted) return;
        publish({ notes: updated.notes, folders: updated.folders }); close();
      }), ds, { variant: 'default' });
    });
  }
  async function refineNote(note, signal, showError) {
    let preview;
    try { preview = await ctx.call('notes.refine', { id: note.id }); }
    catch (cause) { showError(message(cause)); return; }
    if (signal.aborted) return;
    dialog('Refine note', signal, ({ root, actions, signal: ds, run, close }) => {
      const original = el('div', 'nt-compare nt-original'), refined = el('div', 'nt-compare nt-refined');
      original.append(el('h3', 'nt-compare-title', 'Original'), el('pre', 'nt-compare-body', preview.original));
      refined.append(el('h3', 'nt-compare-title', 'Refined'), el('pre', 'nt-compare-body', preview.refined));
      const compare = el('div', 'nt-compare-grid'); compare.append(original, refined); root.append(compare);
      button(actions, 'Apply', run(async () => {
        const updated = await ctx.call('notes.update', { id: note.id, body: preview.refined });
        if (ds.aborted) return;
        publish({ notes: updated.notes, folders: updated.folders }); close();
      }), ds, { variant: 'default' });
    });
  }
  async function exportNote(note, signal, showError) {
    try {
      const exported = await ctx.call('notes.export', { id: note.id });
      if (signal.aborted) return;
      showError('');
      dialog('Exported note', signal, ({ root }) => {
        root.append(el('p', 'nt-muted', `Saved as ${exported.fileName}.`));
      }, 'Close');
    } catch (cause) { showError(message(cause)); }
  }

  let render = () => {};
  function mountLibrary(container, hostSignal) {
    const scope = lifetime(hostSignal, ctx.signal), signal = scope.signal;
    const root = el('div', 'nt-root nt-library');
    const toolbar = el('div', 'nt-toolbar'), error = el('p', 'nt-error');
    error.setAttribute('role', 'alert');
    const showError = text => { if (!signal.aborted) error.textContent = text; };
    const openNoteMenu = (note, anchor, menuSignal, reportError) => ctx.ui.openMenu(anchor, {
      label: `Actions for ${note.title}`,
      items: [
        { key: 'move', label: 'Move to folder', onSelect: () => moveNote(note, menuSignal) },
        { key: 'rename', label: 'Rename', onSelect: () => renameNote(note, menuSignal) },
        { key: 'export', label: 'Export md', onSelect: () => exportNote(note, menuSignal, reportError) },
        { key: 'delete', label: 'Delete', onSelect: () => deleteNote(note, menuSignal) },
      ],
    }, { signal: menuSignal });
    const treeSlot = el('div', 'nt-tree'), listSlot = el('section', 'nt-list'), editorSlot = el('section', 'nt-editor');
    const body = el('div', 'nt-body');
    treeSlot.setAttribute('aria-label', 'Folders'); listSlot.setAttribute('aria-label', 'Notes');
    body.append(treeSlot, listSlot, editorSlot);
    root.append(toolbar, error, body); container.append(root);

    let tree, composerHandle, markdownHandle, draft = '', draftFor = null, editing = false;
    const listRoot = listSlot, editorRoot = editorSlot;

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
      }, ...folderRows(state.folders, null)];
      const props = { label: 'Folders', rows, columns: [{ key: 'count', header: 'Notes', width: 60, align: 'right' }] };
      if (tree) tree.update(props); else tree = widget(ctx.ui.mountTree(treeSlot, props, { signal }), signal);
    }
    function renderList(state) {
      listRoot.replaceChildren();
      const list = el('ul', 'nt-notes');
      const visible = notesOf(state);
      if (!visible.length) {
        listRoot.append(el('p', 'nt-empty', 'No notes here yet. Capture one from a session or write a new note.'));
      }
      for (const note of visible) {
        const item = el('li', 'nt-item');
        if (note.id === selectedNoteId) item.classList.add('nt-item-selected');
        const head = el('button', 'nt-item-title', note.title);
        head.addEventListener('click', () => { selectedNoteId = note.id; render(); }, { signal });
        const summary = el('p', 'nt-item-summary', String(note.body ?? '').split('\n')[0] ?? '');
        const meta = el('div', 'nt-item-meta');
        meta.append(el('span', 'nt-item-time', new Date(note.updated_at).toLocaleString()));
        const badge = el('span', 'nt-badge');
        meta.append(badge);
        widget(ctx.ui.mountBadge(badge, { text: sourceLabel(note.source?.kind), color: SOURCE_COLOR[note.source?.kind] ?? SOURCE_COLOR.manual }, { signal }), signal);
        ctx.ui.mountButton(meta, {
          label: '⋯', iconOnly: true, title: `Actions for ${note.title}`,
          size: 'sm', variant: 'ghost',
          onClick: () => openNoteMenu(note, item, signal, showError),
        }, { signal });
        item.append(head, summary, meta); list.append(item);
        item.addEventListener('contextmenu', event => {
          event.preventDefault?.();
          openNoteMenu(note, item, signal, showError);
        }, { signal });
      }
      listRoot.append(list);
    }
    function renderEditor(state) {
      if (composerHandle) { composerHandle.dispose(); composerHandle = undefined; }
      if (markdownHandle) { markdownHandle.dispose(); markdownHandle = undefined; }
      editorRoot.replaceChildren();
      const note = selectedNote(state);
      if (!note) {
        editorRoot.append(el('p', 'nt-empty', 'Select a note to read or edit it.'));
        return;
      }
      const bar = el('div', 'nt-editor-bar');
      const title = el('input', 'nt-title'); title.value = note.title; title.setAttribute('aria-label', 'Note title');
      title.addEventListener('change', () => { void saveNote(note.id, { title: title.value }); }, { signal });
      bar.append(title);
      const actions = el('div', 'nt-actions');
      bar.append(actions);
      button(actions, editing ? 'Preview' : 'Edit', () => { editing = !editing; render(); }, signal);
      button(actions, 'Save', () => saveNote(note.id, { body: editing ? draft : note.body, title: title.value }), signal, { variant: 'default' });
      button(actions, 'Refine with AI', () => refineNote(note, signal, showError), signal);
      button(actions, 'Move to folder', () => moveNote(note, signal), signal);
      button(actions, 'Export md', () => exportNote(note, signal, showError), signal);
      button(actions, 'Delete', () => deleteNote(note, signal), signal, { variant: 'destructive' });
      const pane = el('div', 'nt-pane');
      editorRoot.append(bar, pane);
      if (editing) {
        if (draftFor !== note.id) { draft = note.body ?? ''; draftFor = note.id; }
        composerHandle = widget(ctx.ui.mountComposer(pane, {
          value: draft,
          onChange: value => { draft = value; },
          onSend: () => saveNote(note.id, { body: draft, title: title.value }),
          placeholder: 'Write Markdown here',
        }, { signal }), signal);
      } else {
        markdownHandle = widget(ctx.ui.mountMarkdown(pane, { text: note.body ?? '' }, { signal }), signal);
      }
    }
    async function saveNote(id, patch) {
      try {
        const updated = await ctx.call('notes.update', { id, ...patch });
        if (signal.aborted) return;
        publish({ notes: updated.notes, folders: updated.folders });
      } catch (cause) { showError(message(cause)); }
    }
    render = () => {
      if (signal.aborted) return;
      const state = snapshot;
      renderTree(state); renderList(state); renderEditor(state);
    };
    button(toolbar, 'New note', () => createNote(signal), signal, { variant: 'default' });
    button(toolbar, 'New folder', () => createFolder(signal), signal);
    observe((state, loadError) => {
      if (signal.aborted) return;
      if (loadError) { showError(loadError); return; }
      showError(''); render();
    }, signal);
    return () => { scope.abort(); render = () => {}; root.remove(); };
  }

  registrations.push(ctx.registerView({ id: 'library', name: 'Notes', mount: mountLibrary }));
  registrations.push(ctx.registerAction({
    id: 'open-notes', name: 'Notes',
    shortcut: { scope: { views: ['library'] } },
    run: () => ctx.app.openView('library'),
  }));
  registrations.push(ctx.placeAction({ id: 'open-notes-sidebar', actionId: 'open-notes', location: 'sidebar' }));
  registrations.push(ctx.registerAction({
    id: 'capture-note', name: 'Save note',
    shortcut: { scope: { sessions: ['teaching', 'practice'] } },
    run(context) {
      if (context.surface !== 'session') { void ctx.app.openView('library'); return; }
      void captureNote(context.view, ctx.signal);
    },
  }));
  registrations.push(ctx.placeAction({ id: 'capture-note-top-bar', actionId: 'capture-note', location: 'top-bar', sessions: ['teaching', 'practice'] }));
  registrations.push(ctx.onNotification(() => { void refresh(); }));
  registrations.push(ctx.onResync(() => { void refresh(); }));
  const dispose = () => { for (const unregister of registrations.splice(0).reverse()) unregister(); observers.clear(); };
  ctx.cleanup(dispose);
  return dispose;
}
