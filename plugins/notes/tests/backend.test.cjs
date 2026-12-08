'use strict';
// Notes 后端用例：账本写入、原子写、文件夹、save_note 工具、AI 整理与中止协作。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');
const { reported } = require('./reporter.cjs');
const { createBackend } = require('../src/backend.cjs');

const emptyCatalog = { slots: {}, models: [] };
const workingCatalog = {
  slots: { cheap: { model: { provider: 'test', id: 'cheap-model' } } },
  models: [{ provider: 'test', id: 'cheap-model', name: 'Cheap', supportedLevels: ['off'] }],
};

// 加载构建产物；产物缺失时先构建一次，保证用例始终针对真实 dist 契约
function loadDistBackend() {
  const dist = path.join(__dirname, '../dist/backend.cjs');
  if (!fs.existsSync(dist)) {
    execFileSync(process.execPath, [path.join(__dirname, '../scripts/build.mjs')], { stdio: 'ignore' });
  }
  return require(dist);
}

function fixture(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-backend-'));
  const directory = options.directory ?? path.join(root, 'data');
  const controller = new AbortController();
  const handlers = new Map(), cleanups = [], toolFactories = [], instructions = [], events = [];
  const ctx = {
    manifest: { id: 'notes' },
    directory: path.join(root, 'code'),
    dataDirectory: directory,
    signal: controller.signal,
    cleanup(fn) { cleanups.push(fn); },
    handle(name, handler) { handlers.set(name, handler); return () => handlers.delete(name); },
    registerInstructions(contribution) { instructions.push(contribution); return () => {}; },
    registerTools(contribution) { toolFactories.push(contribution); return () => {}; },
    inference: options.inference ?? { catalog: async () => emptyCatalog, complete: async () => { throw new Error('no model'); } },
    events: { emit(topic, data) { events.push({ topic, data }); } },
    learning: options.learning ?? { directory: root },
  };
  const backend = createBackend(ctx, { hooks: options.hooks });
  return {
    root, directory, ctx, controller, handlers, cleanups, toolFactories, instructions, events, backend,
    call(name, input = {}) { const handler = handlers.get(name); assert.ok(handler, `Missing operation: ${name}`); return handler(input); },
    stop() { for (const fn of cleanups.splice(0)) fn(); },
    close() { fs.rmSync(root, { recursive: true, force: true }); },
  };
}
const source = () => ({ kind: 'manual' });

reported(test, 'UT-S01-01', '创建笔记写入账本', async () => {
  const h = fixture();
  try {
    const created = await h.call('notes.create', { title: 'Fractions', body: 'A half plus a half is one.', source: source() });
    assert.ok(created.note.id);
    assert.equal(created.note.title, 'Fractions');
    assert.equal(created.note.body, 'A half plus a half is one.');
    assert.equal(created.note.created_at, created.note.updated_at);
    assert.equal(created.note.source.kind, 'manual');
    const raw = fs.readFileSync(path.join(h.directory, 'notes.jsonl'), 'utf8').trim().split('\n');
    assert.equal(raw.length, 1);
    const row = JSON.parse(raw[0]);
    assert.equal(row.id, created.note.id);
    assert.equal(row.title, 'Fractions');
    assert.equal(row.created_at, row.updated_at);
    assert.equal(row.source.kind, 'manual');
    // 写成功后必须广播变更事件，供笔记库视图刷新
    assert.deepEqual(h.events, [{ topic: 'notes-changed', data: { reason: 'create' } }]);
  } finally { h.close(); }
});

reported(test, 'UT-S01-02', '账本读时合并与坏行容错', async () => {
  const h = fixture();
  try {
    fs.mkdirSync(h.directory, { recursive: true });
    const older = { id: 'n1', title: 'Old', body: 'old body', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', folder_id: null, tags: [], source: { kind: 'manual' } };
    const newer = { ...older, title: 'New', body: 'new body', updated_at: '2026-02-02T00:00:00.000Z' };
    // 指向已删除文件夹的悬空 folder_id，读侧必须归一化为 null
    const dangling = { ...older, id: 'n2', title: 'Dangling', folder_id: 'ghost-folder' };
    fs.writeFileSync(path.join(h.directory, 'notes.jsonl'), [JSON.stringify(older), '{not json', JSON.stringify(newer), JSON.stringify(dangling), ''].join('\n'));
    const listed = await h.call('notes.list');
    assert.equal(listed.notes.length, 2);
    assert.equal(listed.notes[0].title, 'New');
    assert.equal(listed.notes[0].body, 'new body');
    const orphan = listed.notes.find(note => note.id === 'n2');
    assert.equal(orphan.folder_id, null);
  } finally { h.close(); }
});

reported(test, 'UT-S01-03', '原子写无半写状态', async () => {
  const h = fixture();
  try {
    const created = await h.call('notes.create', { title: 'First', body: 'body', source: source() });
    // 在 rename 之前注入故障：旧账本必须完好，且不留临时文件残留
    const faulty = fixture({
      directory: h.directory,
      hooks: { beforeRename(file) { if (String(file).endsWith('notes.jsonl')) throw new Error('simulated crash before the rename'); } },
    });
    try {
      await assert.rejects(() => faulty.call('notes.create', { title: 'Second', body: 'body', source: source() }), /simulated crash/);
      const files = fs.readdirSync(h.directory);
      assert.equal(files.filter(file => file.endsWith('.tmp')).length, 0);
      const raw = fs.readFileSync(path.join(h.directory, 'notes.jsonl'), 'utf8').trim().split('\n');
      assert.equal(raw.length, 1);
      assert.equal(JSON.parse(raw[0]).id, created.note.id);
    } finally { faulty.close(); }
    // 故障消失后重试成功
    const retry = fixture({ directory: h.directory });
    try {
      const again = await retry.call('notes.create', { title: 'Second', body: 'body', source: source() });
      assert.equal(again.note.title, 'Second');
      const listed = await retry.call('notes.list');
      assert.equal(listed.notes.length, 2);
    } finally { retry.close(); }
  } finally { h.close(); }
});

reported(test, 'UT-S01-04', '删除走 tombstone', async () => {
  const h = fixture();
  try {
    const created = await h.call('notes.create', { title: 'Doomed', body: 'body', source: source() });
    const deleted = await h.call('notes.delete', { id: created.note.id });
    assert.equal(deleted.deleted, true);
    const rows = fs.readFileSync(path.join(h.directory, 'notes.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(rows.at(-1), { id: created.note.id, deleted: true });
    const listed = await h.call('notes.list');
    assert.equal(listed.notes.length, 0);
    const again = await h.call('notes.delete', { id: created.note.id });
    assert.equal(again.deleted, true);
    const after = fs.readFileSync(path.join(h.directory, 'notes.jsonl'), 'utf8').trim().split('\n');
    assert.equal(after.length, rows.length);
  } finally { h.close(); }
});

reported(test, 'UT-S01-05', '文件夹创建与笔记归入', async () => {
  const h = fixture();
  try {
    const folder = await h.call('notes.folder.create', { name: 'Algebra' });
    assert.ok(folder.folder.id);
    const folders = JSON.parse(fs.readFileSync(path.join(h.directory, 'folders.json'), 'utf8'));
    assert.equal(folders.folders.length, 1);
    assert.equal(folders.folders[0].name, 'Algebra');
    const created = await h.call('notes.create', { title: 'Rule', body: 'body', source: source() });
    const updated = await h.call('notes.update', { id: created.note.id, folderId: folder.folder.id });
    assert.equal(updated.note.folder_id, folder.folder.id);
    const filtered = await h.call('notes.list', { folderId: folder.folder.id });
    assert.equal(filtered.notes.length, 1);
    assert.equal(filtered.notes[0].id, created.note.id);
    const other = await h.call('notes.list', { folderId: 'missing' });
    assert.equal(other.notes.length, 0);
    // 删除文件夹后，笔记内容保留但文件夹引用被清空
    await h.call('notes.folder.delete', { id: folder.folder.id });
    const afterDelete = await h.call('notes.list');
    assert.equal(afterDelete.notes.length, 1);
    assert.equal(afterDelete.notes[0].folder_id, null);
  } finally { h.close(); }
});

reported(test, 'UT-S01-06', 'save_note 工具参数校验', async () => {
  const h = fixture();
  try {
    assert.equal(h.toolFactories.length, 1);
    const tools = h.toolFactories[0].create({ chatId: 'chat-42', agent: 'teacher' });
    assert.equal(tools.length, 1);
    const tool = tools[0];
    assert.equal(tool.name, 'save_note');
    // 宿主装配原生工具时要求 label 为字符串
    assert.equal(tool.label, 'Save note');
    const blank = await tool.execute('call-1', { title: '  ', body: 'body' });
    assert.equal(blank.isError, true);
    assert.ok(blank.details.problems.some(problem => problem.includes('title')));
    const oversized = await tool.execute('call-2', { title: 'Title', body: 'x'.repeat(50001) });
    assert.equal(oversized.isError, true);
    assert.ok(oversized.details.problems.some(problem => problem.includes('body')));
    const listed = await h.call('notes.list');
    assert.equal(listed.notes.length, 0);
    const saved = await tool.execute('call-3', { title: 'Derived step', body: 'The proof uses induction.', sessionId: 'model-claimed' });
    assert.notEqual(saved.isError, true);
    assert.match(saved.content[0].text, /Saved note/);
    const notes = await h.call('notes.list');
    assert.equal(notes.notes.length, 1);
    assert.equal(notes.notes[0].source.kind, 'agent');
    assert.equal(notes.notes[0].source.session_id, 'chat-42');
    // 工具落库同样要广播变更事件
    assert.ok(h.events.some(event => event.topic === 'notes-changed' && event.data.reason === 'save_note'));
  } finally { h.close(); }
});

reported(test, 'UT-S01-07', 'AI 整理模型不可用', async () => {
  const h = fixture({ inference: { catalog: async () => emptyCatalog, complete: async () => { throw new Error('must not be called'); } } });
  try {
    const created = await h.call('notes.create', { title: 'Draft', body: 'Original body.', source: source() });
    await assert.rejects(() => h.call('notes.refine', { id: created.note.id }), /No model is configured/);
    const listed = await h.call('notes.list');
    assert.equal(listed.notes[0].body, 'Original body.');
    assert.equal(listed.notes[0].updated_at, created.note.updated_at);
  } finally { h.close(); }
  // 目录里没有该模型：诚实报错且不改正文
  const missingEntry = fixture({
    inference: {
      catalog: async () => ({ slots: { cheap: { model: { provider: 'test', id: 'gone' } } }, models: [], providers: [] }),
      complete: async () => { throw new Error('must not be called'); },
    },
  });
  try {
    const created = await missingEntry.call('notes.create', { title: 'Draft', body: 'Original body.', source: source() });
    await assert.rejects(() => missingEntry.call('notes.refine', { id: created.note.id }), /not available in the host catalog/);
    const listed = await missingEntry.call('notes.list');
    assert.equal(listed.notes[0].body, 'Original body.');
  } finally { missingEntry.close(); }
  // 连接没有密钥：诚实报错且不改正文
  const noKey = fixture({
    inference: {
      catalog: async () => ({
        slots: { cheap: { model: { provider: 'test', id: 'cheap-model' } } },
        models: [{ provider: 'test', id: 'cheap-model', supportedLevels: ['off'] }],
        providers: [{ id: 'test', keyPresent: false }],
      }),
      complete: async () => { throw new Error('must not be called'); },
    },
  });
  try {
    const created = await noKey.call('notes.create', { title: 'Draft', body: 'Original body.', source: source() });
    await assert.rejects(() => noKey.call('notes.refine', { id: created.note.id }), /no API key/);
    const listed = await noKey.call('notes.list');
    assert.equal(listed.notes[0].body, 'Original body.');
  } finally { noKey.close(); }
  // 思考档位不在模型支持范围内：诚实报错且不改正文
  const badLevel = fixture({
    inference: {
      catalog: async () => ({
        slots: { cheap: { model: { provider: 'test', id: 'cheap-model' }, thinkingLevel: 'max' } },
        models: [{ provider: 'test', id: 'cheap-model', supportedLevels: ['off', 'low'] }],
        providers: [{ id: 'test', keyPresent: true }],
      }),
      complete: async () => { throw new Error('must not be called'); },
    },
  });
  try {
    const created = await badLevel.call('notes.create', { title: 'Draft', body: 'Original body.', source: source() });
    await assert.rejects(() => badLevel.call('notes.refine', { id: created.note.id }), /does not support the thinking level/);
    const listed = await badLevel.call('notes.list');
    assert.equal(listed.notes[0].body, 'Original body.');
  } finally { badLevel.close(); }
  // cheap 槽位缺失但目录里有默认模型：回退使用 defaults 模型，不静默降级。
  let fallbackRequest = null;
  const fallback = fixture({
    inference: {
      catalog: async () => ({
        slots: { cheap: null },
        defaults: { model: { provider: 'test', id: 'default-model' } },
        models: [{ provider: 'test', id: 'default-model', supportedLevels: ['off'] }],
        providers: [{ id: 'test', keyPresent: true }],
      }),
      async complete(input) {
        fallbackRequest = input;
        return { role: 'assistant', content: [{ type: 'text', text: '# Refined\n\nFallback body.' }], stopReason: 'stop', usage: { input: 1, output: 1, totalTokens: 2 } };
      },
    },
  });
  try {
    const created = await fallback.call('notes.create', { title: 'Draft', body: 'Original body.', source: source() });
    const refined = await fallback.call('notes.refine', { id: created.note.id });
    assert.equal(refined.original, 'Original body.', 'The refine preview must keep the original body.');
    assert.match(refined.refined, /Fallback body\./);
    assert.ok(fallbackRequest, 'The fallback model must actually be called.');
    assert.equal(fallbackRequest.model.provider, 'test');
    assert.equal(fallbackRequest.model.id, 'default-model', 'A missing cheap slot must fall back to the catalog default model.');
    const listed = await fallback.call('notes.list');
    assert.equal(listed.notes[0].body, 'Original body.', 'The refine preview must not change the body.');
  } finally { fallback.close(); }
});

reported(test, 'UT-S01-08', 'AI 整理确认后应用', async () => {
  let request = null;
  const h = fixture({
    inference: {
      catalog: async () => workingCatalog,
      async complete(input) {
        request = input;
        return { role: 'assistant', content: [{ type: 'text', text: '# Refined\n\nClear body.' }], stopReason: 'stop', usage: { input: 1, output: 1, totalTokens: 2 } };
      },
    },
  });
  try {
    const created = await h.call('notes.create', { title: 'Draft', body: 'Original body.', source: source() });
    const preview = await h.call('notes.refine', { id: created.note.id });
    assert.equal(preview.original, 'Original body.');
    assert.match(preview.refined, /Clear body\./);
    assert.equal(request.purpose, 'user');
    assert.equal(request.model.provider, 'test');
    assert.equal(request.model.id, 'cheap-model');
    // 用户消息必须带时间戳，否则宿主的消息契约不成立
    assert.equal(typeof request.context.messages[0].timestamp, 'number');
    assert.ok(request.context.messages[0].timestamp > 0);
    // 预览不写任何数据
    const untouched = await h.call('notes.list');
    assert.equal(untouched.notes[0].body, 'Original body.');
    assert.equal(untouched.notes[0].updated_at, created.note.updated_at);
    await new Promise(resolve => setTimeout(resolve, 5));
    const applied = await h.call('notes.update', { id: created.note.id, body: preview.refined });
    assert.equal(applied.note.body, preview.refined);
    assert.notEqual(applied.note.updated_at, created.note.updated_at);
  } finally { h.close(); }
});

reported(test, 'UT-S01-09', '溯源字段生成', async () => {
  const h = fixture();
  try {
    const created = await h.call('notes.create', {
      title: 'Captured', body: 'Session excerpt.',
      source: { kind: 'session', session_id: 's-1', message_id: 'm-7', session_title: 'Fractions', captured_text: 'Session excerpt.' },
    });
    assert.deepEqual(created.note.source, {
      kind: 'session', session_id: 's-1', message_id: 'm-7', session_title: 'Fractions', captured_text: 'Session excerpt.',
    });
    // 无助手消息的会话：message_id 允许为空，标题缺失时回退
    const fallback = await h.call('notes.create', {
      title: 'No assistant', body: 'body.',
      source: { kind: 'session', session_id: 's-2', message_id: '', session_title: '' },
    });
    assert.equal(fallback.note.source.message_id, '');
    assert.equal(fallback.note.source.session_title, 'Untitled session');
    // 超长引文：统一截断至 5000 字符（会话来源与 agent 来源同口径）
    const long = 'x'.repeat(5200);
    const clipped = await h.call('notes.create', {
      title: 'Long excerpt', body: 'body.',
      source: { kind: 'session', session_id: 's-3', message_id: 'm-8', session_title: 'Long', captured_text: long },
    });
    assert.equal(clipped.note.source.captured_text.length, 5000, 'The session captured_text must be clipped to 5000 characters.');
    assert.equal(clipped.note.source.captured_text, long.slice(0, 5000));
    const agentClipped = await h.call('notes.create', {
      title: 'Agent excerpt', body: 'body.',
      source: { kind: 'agent', session_id: 's-4', chat_id: 'c-1', captured_text: long },
    });
    assert.equal(agentClipped.note.source.captured_text.length, 5000, 'The agent captured_text must be clipped to 5000 characters.');
    assert.equal(agentClipped.note.source.captured_text, long.slice(0, 5000));
  } finally { h.close(); }
});

reported(test, 'UT-S01-10', '导出 md 格式', async () => {
  const h = fixture();
  try {
    const created = await h.call('notes.create', {
      title: 'Exported', body: '# Heading\n\nBody line.',
      source: { kind: 'session', session_id: 's-1', message_id: 'm-7', session_title: 'Fractions', captured_text: 'x' },
    });
    const exported = await h.call('notes.export', { id: created.note.id });
    assert.equal(exported.fileName, 'Exported.md');
    const lines = exported.markdown.split('\n');
    assert.equal(lines[0], '---');
    assert.ok(lines.some(line => line.includes('exported_at')));
    assert.ok(lines.some(line => line.includes('"session_id":"s-1"')));
    assert.ok(exported.markdown.includes('# Heading\n\nBody line.'));
    assert.ok(fs.existsSync(path.join(h.directory, 'exports', 'Exported.md')));
  } finally { h.close(); }
});

reported(test, 'UT-S01-11', '中止协作检查', async () => {
  const h = fixture();
  try {
    h.controller.abort();
    await assert.rejects(() => h.call('notes.create', { title: 'Late', body: 'body', source: source() }), error => error?.name === 'AbortError');
    assert.equal(fs.existsSync(path.join(h.directory, 'notes.jsonl')), false);
    const listed = await h.call('notes.list').catch(error => error);
    assert.ok(listed instanceof Error);
  } finally { h.close(); }
});

reported(test, 'UT-S01-13', '写接口返回与列表同序', async () => {
  const h = fixture();
  try {
    const created = [];
    for (const title of ['A', 'B', 'C']) {
      created.push((await h.call('notes.create', { title, body: `${title} body`, source: source() })).note);
      // 相邻笔记的更新时间必须错开，倒序才可判定。
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const titles = rows => rows.map(note => note.title);
    const listed = await h.call('notes.list');
    assert.deepEqual(titles(listed.notes), ['C', 'B', 'A'], 'notes.list must return the notes by updated_at descending.');

    // 更新最早的那条：它必须浮到首位，且写接口返回的集合与 notes.list 同序。
    const updated = await h.call('notes.update', { id: created[0].id, body: 'A updated' });
    const afterUpdate = await h.call('notes.list');
    assert.equal(titles(afterUpdate.notes)[0], 'A', 'The updated note must move to the front.');
    assert.deepEqual(titles(updated.notes), titles(afterUpdate.notes), 'notes.update must return the notes in the same order as notes.list.');

    // 新建文件夹：返回的笔记集合同样与 notes.list 同序。
    const folder = await h.call('notes.folder.create', { name: 'F' });
    assert.deepEqual(titles(folder.notes), titles(afterUpdate.notes), 'notes.folder.create must return the notes in the same order as notes.list.');

    // 把笔记归入文件夹：归属变化不算内容改动，不推进更新时间，顺序保持不变，
    // 写接口返回的集合仍与列表同序。
    const moved = await h.call('notes.update', { id: created[1].id, folderId: folder.folder.id });
    const afterMove = await h.call('notes.list');
    assert.deepEqual(titles(moved.notes), titles(afterMove.notes), 'notes.update must keep the list order after moving a note.');
    assert.deepEqual(titles(afterMove.notes), ['A', 'C', 'B'], 'Moving a note must not move it to the front of the list.');

    // 新建与删除同理。
    await new Promise(resolve => setTimeout(resolve, 5));
    const createdAgain = await h.call('notes.create', { title: 'D', body: 'D body', source: source() });
    const afterCreate = await h.call('notes.list');
    assert.deepEqual(titles(createdAgain.notes), titles(afterCreate.notes), 'notes.create must return the notes in the same order as notes.list.');
    const deleted = await h.call('notes.delete', { id: created[2].id });
    const afterDelete = await h.call('notes.list');
    assert.deepEqual(titles(deleted.notes), titles(afterDelete.notes), 'notes.delete must return the notes in the same order as notes.list.');
    assert.deepEqual(titles(afterDelete.notes), ['D', 'A', 'B'], 'The delete must not disturb the list order.');
  } finally { h.close(); }

  // 相同 updated_at 的笔记保持账本顺序（稳定排序），不得被随意打乱。
  const tied = fixture();
  try {
    fs.mkdirSync(tied.directory, { recursive: true });
    const stamp = '2026-01-01T00:00:00.000Z';
    const rows = [
      { id: 'n1', title: 'First', body: 'b', created_at: stamp, updated_at: stamp, folder_id: null, tags: [], source: { kind: 'manual' } },
      { id: 'n2', title: 'Second', body: 'b', created_at: stamp, updated_at: stamp, folder_id: null, tags: [], source: { kind: 'manual' } },
      { id: 'n3', title: 'Third', body: 'b', created_at: stamp, updated_at: '2025-12-31T00:00:00.000Z', folder_id: null, tags: [], source: { kind: 'manual' } },
    ];
    fs.writeFileSync(path.join(tied.directory, 'notes.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
    const listed = await tied.call('notes.list');
    assert.deepEqual(listed.notes.map(note => note.title), ['First', 'Second', 'Third'], 'Notes with the same updated_at must keep their ledger order.');
  } finally { tied.close(); }
});

reported(test, 'ST-S01-02', 'agent 代记端到端', async () => {
  const h = fixture();
  try {
    const tools = h.toolFactories[0].create({ chatId: 'chat-teach-9', agent: 'teacher' });
    assert.equal(tools[0].label, 'Save note');
    const result = await tools[0].execute('call-9', { title: 'Derivation', body: 'Induction on n.', captured_text: 'the induction step' });
    assert.notEqual(result.isError, true);
    assert.match(result.content[0].text, /Saved note "Derivation"/);
    assert.ok(result.details.id);
    assert.ok(h.instructions[0].text.includes('save_note'));
    const listed = await h.call('notes.list');
    assert.equal(listed.notes.length, 1);
    assert.equal(listed.notes[0].source.kind, 'agent');
    assert.equal(listed.notes[0].source.session_id, 'chat-teach-9');
    assert.equal(listed.notes[0].source.captured_text, 'the induction step');
    assert.ok(h.events.some(event => event.topic === 'notes-changed' && event.data.reason === 'save_note'));
  } finally { h.close(); }
});

reported(test, 'ST-S01-04', '重启恢复', async () => {
  const h = fixture();
  try {
    const parent = await h.call('notes.folder.create', { name: 'Parent' });
    await h.call('notes.folder.create', { name: 'Child', parentId: parent.folder.id });
    for (const title of ['One', 'Two', 'Three']) await h.call('notes.create', { title, body: `${title} body`, source: source() });
    h.stop();
    const recovered = fixture({ directory: h.directory });
    try {
      const listed = await recovered.call('notes.list');
      assert.equal(listed.notes.length, 3);
      assert.deepEqual([...listed.notes].map(note => note.title).sort(), ['One', 'Three', 'Two']);
      assert.equal(listed.folders.length, 2);
      const child = listed.folders.find(folder => folder.name === 'Child');
      assert.equal(child.parent_id, parent.folder.id);
    } finally { recovered.close(); }
  } finally { h.close(); }
});

reported(test, 'UT-S01-12', '后端 activate 契约', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-activate-'));
  try {
    const controller = new AbortController();
    const cleanups = [], handlers = new Map();
    const ctx = {
      manifest: { id: 'notes' },
      directory: root,
      dataDirectory: path.join(root, 'data'),
      signal: controller.signal,
      cleanup(fn) { cleanups.push(fn); },
      handle(name, handler) { handlers.set(name, handler); return () => handlers.delete(name); },
      registerInstructions() { return () => {}; },
      registerTools() { return () => {}; },
      inference: { catalog: async () => emptyCatalog, complete: async () => { throw new Error('no model'); } },
      events: { emit() {} },
    };
    const backend = loadDistBackend();
    const returned = backend.activate(ctx);
    // 宿主只接受 undefined 或清理函数；返回普通对象会让插件加载即报错
    assert.ok(returned === undefined || typeof returned === 'function', 'activate must return undefined or a cleanup function.');
    assert.equal(returned, undefined);
    assert.ok(handlers.has('notes.create'), 'activate must register the private operations.');
    // 清理钩子必须可以安全执行
    for (const fn of cleanups) fn();
    assert.ok(cleanups.length > 0, 'The backend must register at least one cleanup hook.');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// 会话存在性 RPC：规格未登记新的 reported 用例 ID，这里用普通 test() 覆盖，
// 不写入 OpenLogos 结果文件，22 条 reported ID 保持不变。
test('notes.session.exists 按学习上下文判定会话存在性', async () => {
  const h = fixture({ learning: { getSession: async id => (id === 'sess-live' ? { id } : null) } });
  try {
    assert.deepEqual(await h.call('notes.session.exists', { session_id: 'sess-live' }), { exists: true });
    assert.deepEqual(await h.call('notes.session.exists', { session_id: 'sess-gone' }), { exists: false });
    assert.deepEqual(await h.call('notes.session.exists', { session_id: '' }), { exists: false });
  } finally { h.close(); }

  // 没有学习上下文的最小环境不做拦截判断，交由宿主导航处理
  const minimal = fixture();
  try {
    assert.deepEqual(await minimal.call('notes.session.exists', { session_id: 'sess-any' }), { exists: true });
  } finally { minimal.close(); }

  // 查询抛错时按会话已消失处理，界面据此拦下回跳
  const failing = fixture({ learning: { getSession: async () => { throw new Error('session lookup failed'); } } });
  try {
    assert.deepEqual(await failing.call('notes.session.exists', { session_id: 'sess-any' }), { exists: false });
  } finally { failing.close(); }
});
