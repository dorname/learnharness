'use strict';
// Notes 插件的前端夹具：只暴露公开的受控 UI 契约，
// 并用一个内存后端顶替插件操作，让前端用例不依赖真实账本。
const { parseHTML } = require('linkedom');

// 宿主徽标校验依赖 CSS.supports；Node 环境没有 CSS 对象，
// 这里补一个最小实现，让夹具与真实宿主走同一条判定路径。
const FIXTURE_COLORS = ['#64748b', '#2563eb', '#7c3aed'];
function installCssStub() {
  globalThis.CSS = {
    supports(property, value) {
      const text = String(value).trim();
      if (property === 'color') return FIXTURE_COLORS.includes(text);
      if (property === 'background-color') return FIXTURE_COLORS.some(color => text === `color-mix(in oklab, ${color} 15%, transparent)`);
      return false;
    },
  };
}

// 与宿主 components/plugin-ui-host.tsx 的 validateButton 同规则：
// iconOnly 按钮必须同时有非空图标与非空 label，否则挂载即抛 TypeError。
function validateButton(props) {
  const { icon, iconOnly, label } = props ?? {};
  if (icon !== undefined && typeof icon !== 'string') throw new TypeError('Button icon must be SVG markup.');
  if (iconOnly !== undefined && typeof iconOnly !== 'boolean') throw new TypeError('Button iconOnly must be a boolean.');
  if (typeof label !== 'string') throw new TypeError('Button label must be a string.');
  if (iconOnly && (!icon?.trim() || !label.trim())) throw new TypeError('Icon-only buttons require a nonblank label and icon.');
}

// 与宿主 validateBadge 同规则：text 必须是字符串，color 必须是非空且支持背景色的合法颜色。
function validateBadge(props) {
  const { text, color } = props ?? {};
  if (typeof text !== 'string') throw new TypeError('Badge text must be a string.');
  if (color !== undefined && (typeof color !== 'string' || !color.trim() ||
    !globalThis.CSS?.supports('color', color) ||
    !globalThis.CSS.supports('background-color', `color-mix(in oklab, ${color} 15%, transparent)`))) {
    throw new TypeError('Badge color must be a valid CSS color supporting a background tint.');
  }
}

// 与宿主 components/plugin-tree.tsx 的 validatePluginTree 同规则：
// 列键唯一、列宽合法、行键全局唯一。
function validatePluginTree(tree) {
  const columns = new Set();
  for (const column of tree?.columns ?? []) {
    if (typeof column.key !== 'string' || columns.has(column.key)) throw new TypeError('Tree column keys must be unique strings.');
    columns.add(column.key);
    if (typeof column.width === 'number' ? !Number.isFinite(column.width) || column.width < 0 : typeof column.width !== 'string' || !column.width.trim()) {
      throw new TypeError('Tree column width must be a finite nonnegative number or a nonblank CSS width string.');
    }
  }
  const rows = new Set();
  const visit = entries => {
    for (const row of entries) {
      if (typeof row.key !== 'string' || rows.has(row.key)) throw new TypeError('Tree row keys must be globally unique strings.');
      rows.add(row.key);
      if (row.children) visit(row.children);
    }
  };
  visit(tree?.rows ?? []);
}

function createDocument() {
  installCssStub();
  const { document, window } = parseHTML('<html><body></body></html>');
  global.document = document;
  if (!global.crypto) global.crypto = require('node:crypto').webcrypto;
  // linkedom 的 HTMLSelectElement.value 只有 getter，浏览器接受赋值并选中对应 option。
  // 这里的假 DOM 与浏览器保持一致，插件代码可以直接使用标准 API。
  const select = window.HTMLSelectElement?.prototype;
  if (select) {
    Object.defineProperty(select, 'value', {
      configurable: true,
      get() {
        const options = [...this.querySelectorAll('option')];
        return options.find(option => option.hasAttribute('selected'))?.value ?? options[0]?.value ?? '';
      },
      set(value) {
        for (const option of this.querySelectorAll('option')) option.removeAttribute('selected');
        const match = [...this.querySelectorAll('option')].find(option => option.value === String(value));
        if (match) match.setAttribute('selected', '');
      },
    });
  }
  return document;
}

function backend() {
  const state = { notes: [], folders: [], sessions: null };
  let counter = 0;
  const now = () => new Date().toISOString();
  // 排序口径与真实后端一致：updated_at 倒序，时间相同保持账本顺序。
  // sorted() 永远返回新数组：state.notes 必须保持账本插入顺序，不得被原地排序改写。
  const sorted = () => [...state.notes].sort((a, b) => {
    const left = String(a?.updated_at ?? ''), right = String(b?.updated_at ?? '');
    if (left === right) return 0;
    return left < right ? 1 : -1;
  });
  return {
    state,
    calls: [],
    async call(operation, input = {}) {
      this.calls.push([operation, input]);
      switch (operation) {
        case 'notes.list':
          return { notes: sorted(), folders: [...state.folders] };
        case 'notes.create': {
          const note = {
            id: `n${++counter}`, title: input.title, body: input.body,
            created_at: now(), updated_at: now(), folder_id: input.folderId ?? null, tags: [],
            source: input.source ?? { kind: 'manual' },
          };
          state.notes.push(note);
          return { note, notes: sorted(), folders: state.folders };
        }
        case 'notes.update': {
          const note = state.notes.find(note => note.id === input.id);
          if (!note) throw new Error('Note not found.');
          const before = { title: note.title, body: note.body };
          if (input.title !== undefined) note.title = input.title;
          if (input.body !== undefined) note.body = input.body;
          if (input.folderId !== undefined) note.folder_id = input.folderId;
          // 与真实账本一致：只有标题或正文变了才推进更新时间（仅调整归属不算内容改动）。
          if (note.title !== before.title || note.body !== before.body) note.updated_at = now();
          return { note, notes: sorted(), folders: state.folders };
        }
        case 'notes.delete':
          state.notes = state.notes.filter(note => note.id !== input.id);
          return { deleted: true, id: input.id, notes: sorted(), folders: state.folders };
        case 'notes.folder.create': {
          const folder = { id: `f${++counter}`, name: input.name, parent_id: input.parentId ?? null };
          state.folders.push(folder);
          return { folder, notes: sorted(), folders: state.folders };
        }
        case 'notes.folder.rename': {
          const folder = state.folders.find(folder => folder.id === input.id);
          if (!folder) throw new Error('Folder not found.');
          folder.name = input.name;
          return { folder, notes: sorted(), folders: state.folders };
        }
        case 'notes.folder.delete': {
          // 与真实账本一致：连同子孙文件夹一并移除，笔记内容保留并归入未归类。
          const removed = new Set([input.id]);
          let grew = true;
          while (grew) {
            grew = false;
            for (const folder of state.folders) {
              if (folder.parent_id && removed.has(folder.parent_id) && !removed.has(folder.id)) { removed.add(folder.id); grew = true; }
            }
          }
          state.folders = state.folders.filter(folder => !removed.has(folder.id));
          for (const note of state.notes) if (note.folder_id && removed.has(note.folder_id)) note.folder_id = null;
          return { removed: [...removed], notes: sorted(), folders: state.folders };
        }
        case 'notes.export':
          return { fileName: 'note.md', markdown: '---\n---\n', path: '/tmp/note.md' };
        case 'notes.session.exists':
          // 会话存在性：state.sessions 为会话 ID 集合时按集合判定，未配置时一律放行。
          return { exists: state.sessions ? state.sessions.has(input?.session_id) : true };
        case 'notes.refine':
          return { id: input.id, original: 'Original body.', refined: 'Refined body.' };
        default:
          throw new Error(`Unknown operation: ${operation}`);
      }
    },
  };
}

function fixture(document, options = {}) {
  const app = document.createElement('main'); document.body.append(app);
  const controller = new AbortController();
  const actions = new Set(), placements = new Set(), views = new Set(), cleanups = [];
  const handles = [], listeners = new Set(), resync = new Set();
  const calls = [];
  const errors = [];
  const store = options.backend ?? backend();
  let view;

  function handle(kind, container, props, signal, render, cleanup, validate) {
    let current = props, disposed = false;
    const mount = {
      kind, container, get props() { return current; }, signal,
      update(next) { if (!disposed) { const updated = { ...current, ...next }; validate?.(updated); current = updated; render?.(current); } },
      dispose() { if (disposed) return; disposed = true; cleanup?.(); container.replaceChildren(); },
      get disposed() { return disposed; },
    };
    handles.push(mount);
    signal.addEventListener('abort', () => mount.dispose(), { once: true });
    // 与宿主一致：校验先于渲染，非法属性同步抛错，不留下半挂载的控件。
    validate?.(current);
    render?.(current);
    return mount;
  }
  function overlay(kind, props, { signal }) {
    const container = document.createElement('section');
    container.setAttribute('role', 'dialog');
    container.setAttribute('aria-label', props.title);
    document.body.append(container);
    const scope = new AbortController();
    let disposed = false, cleanup;
    const mount = {
      kind, container, props, signal,
      dispose() { if (disposed) return; disposed = true; scope.abort(); cleanup?.(); container.remove(); },
      close() { mount.dispose(); props.onClose?.(); },
      update() {}, get disposed() { return disposed; },
    };
    handles.push(mount);
    const close = document.createElement('button');
    close.textContent = 'Close'; close.setAttribute('aria-label', 'Close');
    close.onclick = () => mount.close();
    container.append(close);
    cleanup = props.content(container, scope.signal);
    signal.addEventListener('abort', () => mount.dispose(), { once: true });
    if (signal.aborted) mount.dispose();
    return mount;
  }

  const ctx = {
    signal: controller.signal,
    manifest: { id: 'notes' },
    cleanup(fn) { cleanups.push(fn); },
    registerView(value) { views.add(value); view = value; return () => views.delete(value); },
    registerAction(value) { actions.add(value); return () => actions.delete(value); },
    placeAction(value) { placements.add(value); return () => placements.delete(value); },
    registerSettings() { return () => {}; },
    app: { openView(id) { calls.push(['openView', id]); } },
    onNotification(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    onResync(fn) { resync.add(fn); return () => resync.delete(fn); },
    onAppEvent() { return () => {}; },
    async call(operation, input) { calls.push([operation, input]); return store.call(operation, input); },
    ui: {
      mountButton(container, props, { signal }) {
        const button = document.createElement('button');
        container.append(button);
        button.addEventListener('click', () => { if (!button.disabled) Promise.resolve(mount.props.onClick()).catch(error => { errors.push(error); }); });
        const mount = handle('button', container, props, signal, p => {
          button.replaceChildren();
          button.disabled = !!p.disabled;
          if (p.title) button.title = p.title; else button.removeAttribute('title');
          if (p.icon) { const icon = document.createElement('span'); icon.setAttribute('aria-hidden', 'true'); icon.innerHTML = p.icon; button.append(icon); }
          if (p.iconOnly) button.setAttribute('aria-label', p.label);
          else { button.removeAttribute('aria-label'); button.append(document.createTextNode(p.label)); }
        }, undefined, validateButton);
        return mount;
      },
      mountBadge(container, props, { signal }) {
        const badge = document.createElement('span');
        container.append(badge);
        return handle('badge', container, props, signal, p => { badge.textContent = p.text; }, undefined, validateBadge);
      },
      mountComposer(container, props, { signal }) {
        const area = document.createElement('textarea');
        container.append(area);
        area.value = props.value ?? '';
        area.addEventListener('input', () => { if (!mount.props.disabled) mount.props.onChange(area.value); });
        const mount = handle('composer', container, props, signal, p => { if (area.value !== (p.value ?? '')) area.value = p.value ?? ''; });
        return mount;
      },
      mountMarkdown(container, props, { signal }) {
        const text = document.createElement('div');
        container.append(text);
        return handle('markdown', container, props, signal, p => { text.textContent = p.text; });
      },
      mountTree(container, props, { signal }) {
        const entries = new Map();
        function drop(entry) { for (const slot of entry.slots.values()) { slot.scope?.abort(); slot.cleanup?.(); } entry.node.remove(); }
        function content(entry, key, value, marker) {
          let slot = entry.slots.get(key);
          if (!slot) {
            slot = { node: document.createElement('span') };
            if (marker) slot.node.setAttribute('data-fixture-cell', marker);
            entry.slots.set(key, slot); entry.node.append(slot.node);
          }
          if (slot.value === value) return;
          slot.scope?.abort(); slot.cleanup?.(); slot.node.replaceChildren(); slot.value = value;
          if (typeof value === 'function') { slot.scope = new AbortController(); slot.cleanup = value(slot.node, slot.scope.signal); }
          else if (value?.nodeType) slot.node.append(value);
          else slot.node.textContent = String(value ?? '');
        }
        function render(p) {
          const visible = new Set();
          function rows(list) {
            for (const row of list) {
              visible.add(row.key);
              let entry = entries.get(row.key);
              if (!entry) {
                entry = { node: document.createElement('div'), slots: new Map() };
                entry.node.setAttribute('data-fixture-row', row.key);
                entries.set(row.key, entry);
              }
              container.append(entry.node);
              if (row.disclosure) {
                if (!entry.toggle) { entry.toggle = document.createElement('button'); entry.toggle.addEventListener('click', () => entry.disclosure.onChange(!entry.disclosure.expanded)); entry.node.prepend(entry.toggle); }
                entry.disclosure = row.disclosure; entry.toggle.textContent = row.disclosure.label; entry.toggle.setAttribute('aria-expanded', String(row.disclosure.expanded));
              } else { entry.toggle?.remove(); entry.toggle = null; }
              content(entry, 'content', row.content);
              for (const column of p.columns ?? []) content(entry, column.key, row.cells?.[column.key], column.key);
              if (row.disclosure?.expanded) rows(row.children ?? []);
            }
          }
          rows(p.rows);
          for (const [key, entry] of entries) if (!visible.has(key)) { drop(entry); entries.delete(key); }
        }
        return handle('tree', container, props, signal, render, () => { for (const entry of entries.values()) drop(entry); entries.clear(); }, validatePluginTree);
      },
      openDialog(props, options) { return overlay('dialog', props, options); },
      openMenu(anchor, props, { signal }) {
        const container = document.createElement('div');
        container.setAttribute('role', 'menu');
        document.body.append(container);
        let mount;
        mount = handle('menu', container, props, signal, p => {
          container.replaceChildren();
          for (const item of p.items) {
            const button = document.createElement('button');
            button.textContent = item.label; button.disabled = !!item.disabled;
            button.setAttribute('role', 'menuitem');
            container.append(button);
            button.onclick = () => { if (!button.disabled) { mount.dispose(); props.onClose?.(); Promise.resolve(item.onSelect()).catch(error => { errors.push(error); }); } };
          }
        }, () => container.remove());
        return mount;
      },
    },
  };
  let viewController, viewCleanup;
  return {
    ctx, app, actions, placements, views, handles, calls, errors, store,
    get view() { return view; },
    mount() { viewController = new AbortController(); viewCleanup = view?.mount(app, viewController.signal); },
    unmount() { viewController?.abort(); viewCleanup?.(); viewController = undefined; viewCleanup = undefined; },
    dispose() { for (const fn of cleanups.splice(0)) fn(); controller.abort(); app.remove(); },
  };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

function click(root, name) {
  const button = [...root.querySelectorAll('button')].find(button => (button.getAttribute('aria-label') || button.textContent) === name);
  if (!button) throw new Error(`Missing button: ${name}`);
  if (button.disabled) throw new Error(`Disabled button: ${name}`);
  button.click();
  return button;
}
module.exports = { fixture, backend, createDocument, flush, click, validateButton, validateBadge, validatePluginTree };
