'use strict';
// Notes 插件后端：笔记库视图的私有操作、save_note 代记工具，以及一次性模型整理。
// 所有数据都落在 ctx.dataDirectory 下的插件自有账本里。
const fs = require('node:fs');
const path = require('node:path');
const { openStore, atomicWrite, TITLE_LIMIT, BODY_LIMIT } = require('./store.cjs');

const fail = message => { throw new Error(message); };
const abortError = () => new DOMException('Notes is disabled.', 'AbortError');
const REFINE_PROMPT = [
  'You tidy up a learner note. Keep every fact, formula and citation from the original.',
  'Return Markdown only: no preamble, no commentary, no code fence around the whole note.',
  'Improve structure, headings and clarity. Never invent content that is not in the original.',
].join(' ');
const INSTRUCTIONS = [
  'You may record a note for the learner with the save_note tool when the learner explicitly asks you to remember something.',
  'Record at most one note per request, keep it to the point, and never use save_note instead of answering the learner.',
].join(' ');

const saveNoteParameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: { type: 'string', minLength: 1, maxLength: TITLE_LIMIT },
    body: { type: 'string', minLength: 1, maxLength: BODY_LIMIT },
    captured_text: { type: 'string', maxLength: 5000 },
  },
  required: ['title', 'body'],
};

function textOf(value) {
  if (typeof value !== 'string') return '';
  return value;
}
function problemsFor(input) {
  const problems = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) return ['Call save_note with a title and a body.'];
  const title = input.title;
  if (typeof title !== 'string' || !title.trim()) problems.push('title must be a non-empty string.');
  else if (title.length > TITLE_LIMIT) problems.push(`title must be at most ${TITLE_LIMIT} characters.`);
  const body = input.body;
  if (typeof body !== 'string' || !body.trim()) problems.push('body must be a non-empty string.');
  else if (body.length > BODY_LIMIT) problems.push(`body must be at most ${BODY_LIMIT} characters.`);
  if (input.captured_text !== undefined && typeof input.captured_text !== 'string') problems.push('captured_text must be a string.');
  return problems;
}
function invalidInputResult(problems) {
  return {
    content: [{ type: 'text', text: `Invalid tool input for tool "save_note":\n${problems.map(problem => `- ${problem}`).join('\n')}` }],
    isError: true,
    details: { tool: 'save_note', problems },
  };
}
function refinedText(message) {
  const parts = Array.isArray(message?.content) ? message.content : [];
  const text = parts.filter(part => part && part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('').trim();
  return text;
}

function createBackend(ctx, options = {}) {
  const store = openStore(ctx.dataDirectory, { hooks: options.hooks });
  let disposed = false;
  const alive = async () => {
    await Promise.resolve();
    if (disposed || ctx.signal?.aborted) throw abortError();
  };
  // 串行写队列：所有写操作排成一条 Promise 链，保证账本写入互不覆盖、顺序确定。
  // 前一次写失败不会阻塞后续写，只把失败传递给对应调用方。
  let writeQueue = Promise.resolve();
  function enqueueWrite(task) {
    const run = writeQueue.then(task, task);
    writeQueue = run.then(() => undefined, () => undefined);
    return run;
  }
  // 写成功后通知前端视图刷新（宿主 ctx.events.emit，主题非法时才由宿主抛错）
  const notify = reason => { ctx.events?.emit?.('notes-changed', { reason }); };
  // 笔记排序口径：updated_at 倒序（最近更新在前）；时间相同时保持账本顺序（排序稳定）。
  // 所有返回笔记集合的接口都经由 snapshot()，写接口与 notes.list 因此始终同序。
  const byUpdatedDesc = (left, right) => {
    const a = String(left?.updated_at ?? ''), b = String(right?.updated_at ?? '');
    if (a === b) return 0;
    return a < b ? 1 : -1;
  };
  const snapshot = () => ({ notes: [...store.notes()].sort(byUpdatedDesc), folders: store.folders() });

  function register(name, handler) {
    ctx.handle(name, async (input = {}) => {
      await alive();
      if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Invalid operation input.');
      return handler(input);
    });
  }
  // 写操作统一入队：进入队列后再次校验存活状态，写完再校验一次，最后广播变更事件
  function registerWrite(name, reason, handler) {
    register(name, input => enqueueWrite(async () => {
      await alive();
      const result = await handler(input);
      await alive();
      notify(reason);
      return result;
    }));
  }

  register('notes.list', input => {
    const folderId = input.folderId === undefined || input.folderId === null ? null : String(input.folderId);
    const state = snapshot();
    // 过滤不改变顺序：notes.list 与各写接口返回的集合始终是同一个排序口径。
    const notes = folderId === null ? state.notes : state.notes.filter(note => note.folder_id === folderId);
    return { notes, folders: state.folders };
  });
  // 只读 RPC：查询来源会话是否仍在。
  // 真实宿主的学习上下文（ctx.learning.getSession）只存在于后端上下文，
  // 前端拿不到，因此会话存在性必须经本 RPC 查询，界面才能拦下已删除的会话。
  register('notes.session.exists', async input => {
    await alive();
    const sessionId = typeof input?.session_id === 'string' ? input.session_id.trim() : '';
    if (!sessionId) return { exists: false };
    // 没有学习上下文的最小环境不做拦截判断，交由宿主导航处理。
    if (typeof ctx.learning?.getSession !== 'function') return { exists: true };
    try {
      const session = await ctx.learning.getSession(sessionId);
      return { exists: Boolean(session) };
    } catch {
      return { exists: false };
    }
  });
  registerWrite('notes.create', 'create', input => {
    const note = store.createNote({ title: input.title, body: input.body, source: input.source, folder_id: input.folderId ?? null });
    return { note, ...snapshot() };
  });
  registerWrite('notes.update', 'update', input => {
    const note = store.updateNote(input.id, { title: input.title, body: input.body, folder_id: input.folderId });
    return { note, ...snapshot() };
  });
  registerWrite('notes.delete', 'delete', input => {
    store.deleteNote(input.id);
    return { deleted: true, id: input.id, ...snapshot() };
  });
  registerWrite('notes.folder.create', 'folder.create', input => {
    const folder = store.createFolder({ name: input.name, parent_id: input.parentId ?? null });
    return { folder, ...snapshot() };
  });
  registerWrite('notes.folder.rename', 'folder.rename', input => {
    const folder = store.renameFolder(input.id, input.name);
    return { folder, ...snapshot() };
  });
  registerWrite('notes.folder.delete', 'folder.delete', input => {
    const result = store.deleteFolder(input.id);
    return { ...result, ...snapshot() };
  });
  registerWrite('notes.export', 'export', input => {
    const exported = store.exportNote(input.id);
    // 导出的 Markdown 是学习者可以交给宿主抽取流程的真实文件，
    // 它与插件数据同目录存放，不会写进核心数据目录。
    const exportsDirectory = path.join(ctx.dataDirectory, 'exports');
    fs.mkdirSync(exportsDirectory, { recursive: true });
    const file = path.join(exportsDirectory, exported.fileName);
    atomicWrite(file, exported.markdown);
    return { ...exported, path: file };
  });

  // 一次性整理：只返回预览，绝不改写笔记正文，
  // 学习者在视图里确认后才由 notes.update 落库。
  register('notes.refine', async input => {
    const note = store.note(input.id);
    const catalog = await ctx.inference.catalog();
    await alive();
    // 优先用 cheap 槽位；未配置时回退到用户已配置的默认模型，不静默伪造模型
    const pin = catalog?.slots?.cheap ?? catalog?.defaults ?? null;
    const model = pin?.model;
    if (!model || typeof model.provider !== 'string' || !model.provider || typeof model.id !== 'string' || !model.id) {
      fail('No model is configured for notes. Configure a model in Settings → Agent → Models, then try again.');
    }
    const entry = (catalog?.models ?? []).find(item => item && item.provider === model.provider && item.id === model.id);
    if (!entry) fail(`The model ${model.provider}/${model.id} is not available in the host catalog. Choose another model in Settings → Agent → Models.`);
    // 宿主目录里 provider 的 keyPresent 为 false 表示连接没有可用密钥，调用必然失败
    const provider = (catalog?.providers ?? []).find(item => item && item.id === model.provider);
    if (provider && provider.keyPresent === false) {
      fail(`The ${model.provider} connection has no API key. Add it in Settings → Agent → Models, then try again.`);
    }
    const thinkingLevel = pin.thinkingLevel;
    if (thinkingLevel && Array.isArray(entry.supportedLevels) && entry.supportedLevels.length && !entry.supportedLevels.includes(thinkingLevel)) {
      fail(`The model ${model.provider}/${model.id} does not support the thinking level "${thinkingLevel}". Choose another model or level in Settings → Agent → Models.`);
    }
    const spec = { provider: model.provider, id: model.id, ...(thinkingLevel ? { thinkingLevel } : {}) };
    const message = await ctx.inference.complete({
      model: spec,
      context: { systemPrompt: REFINE_PROMPT, messages: [{ role: 'user', content: note.body, timestamp: Date.now() }] },
      purpose: 'user',
      signal: ctx.signal,
    });
    await alive();
    if (message?.stopReason === 'aborted') throw abortError();
    if (message?.stopReason === 'error') fail(`The model could not refine this note: ${textOf(message.errorMessage) || 'the request failed'}.`);
    const refined = refinedText(message);
    if (!refined) fail('The model returned no refined text. The note was not changed.');
    return { id: note.id, original: note.body, refined };
  });

  ctx.cleanup(() => { disposed = true; });
  ctx.registerInstructions({ agents: ['teacher', 'practice'], text: INSTRUCTIONS });
  ctx.registerTools({
    agents: ['teacher', 'practice'],
    create(context) {
      return [{
        name: 'save_note',
        // label 是宿主装配原生工具时的必填字段（src/server/plugin-host.ts 校验）
        label: 'Save note',
        description: 'Record one learner note in the Notes plugin. Use it only when the learner explicitly asks you to remember or note something.',
        parameters: saveNoteParameters,
        async execute(_toolCallId, input, signal) {
          const problems = problemsFor(input);
          if (problems.length) return invalidInputResult(problems);
          if (disposed || ctx.signal?.aborted || signal?.aborted) throw abortError();
          // 会话身份只取宿主注入的回合上下文，绝不采信模型自报的值
          const note = await enqueueWrite(async () => {
            await alive();
            if (disposed || ctx.signal?.aborted || signal?.aborted) throw abortError();
            const created = store.createNote({
              title: input.title.trim(),
              body: input.body,
              source: { kind: 'agent', session_id: context.chatId, chat_id: context.chatId, captured_text: textOf(input.captured_text) },
            });
            await alive();
            notify('save_note');
            return created;
          });
          return {
            content: [{ type: 'text', text: `Saved note "${note.title}" at ${note.updated_at}.` }],
            details: { id: note.id, title: note.title, updated_at: note.updated_at },
          };
        },
      }];
    },
  });
  return { store };
}

// 宿主 PluginBackendModule.activate 契约：返回值只能是 undefined 或清理函数。
// 返回普通对象会让宿主在装配阶段抛「Plugin cleanup must be a function」，
// 插件随即 status=error、整包不可用。内部实例改由 createBackend 导出供单元测试使用。
function activate(ctx) {
  createBackend(ctx);
}
module.exports = { activate, createBackend, saveNoteParameters, REFINE_PROMPT, INSTRUCTIONS };
