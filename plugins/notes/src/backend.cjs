'use strict';
// Notes plugin backend: private operations for the notes view, the save_note
// agent tool, and one-shot model refinement. Every write goes through the
// plugin-owned ledger under ctx.dataDirectory.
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
  const snapshot = () => ({ notes: store.notes(), folders: store.folders() });

  function register(name, handler) {
    ctx.handle(name, async (input = {}) => {
      await alive();
      if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Invalid operation input.');
      return handler(input);
    });
  }

  register('notes.list', input => {
    const folderId = input.folderId === undefined || input.folderId === null ? null : String(input.folderId);
    const state = snapshot();
    const notes = folderId === null ? state.notes : state.notes.filter(note => note.folder_id === folderId);
    const sorted = [...notes].sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
    return { notes: sorted, folders: state.folders };
  });
  register('notes.create', input => {
    const note = store.createNote({ title: input.title, body: input.body, source: input.source, folder_id: input.folderId ?? null });
    return { note, ...snapshot() };
  });
  register('notes.update', input => {
    const note = store.updateNote(input.id, { title: input.title, body: input.body, folder_id: input.folderId });
    return { note, ...snapshot() };
  });
  register('notes.delete', input => {
    store.deleteNote(input.id);
    return { deleted: true, id: input.id, ...snapshot() };
  });
  register('notes.folder.create', input => {
    const folder = store.createFolder({ name: input.name, parent_id: input.parentId ?? null });
    return { folder, ...snapshot() };
  });
  register('notes.folder.rename', input => {
    const folder = store.renameFolder(input.id, input.name);
    return { folder, ...snapshot() };
  });
  register('notes.folder.delete', input => {
    const result = store.deleteFolder(input.id);
    return { ...result, ...snapshot() };
  });
  register('notes.export', input => {
    const exported = store.exportNote(input.id);
    // The exported Markdown is a real file the learner can hand to the host
    // extraction pipeline; it lives beside the plugin data, never in core data.
    const exportsDirectory = path.join(ctx.dataDirectory, 'exports');
    fs.mkdirSync(exportsDirectory, { recursive: true });
    const file = path.join(exportsDirectory, exported.fileName);
    atomicWrite(file, exported.markdown);
    return { ...exported, path: file };
  });

  // One-shot refinement: the preview never touches the note; the learner
  // confirms the replacement in the view before anything is written.
  register('notes.refine', async input => {
    const note = store.note(input.id);
    const catalog = await ctx.inference.catalog();
    await alive();
    const pinned = catalog?.slots?.cheap?.model;
    const entry = pinned && catalog?.models?.find(model => model.provider === pinned.provider && model.id === pinned.id);
    if (!pinned || !entry) fail('No model is configured for notes. Configure a model in Settings → Agent → Models, then try again.');
    const spec = { ...pinned, ...(catalog.slots?.cheap?.thinkingLevel ? { thinkingLevel: catalog.slots.cheap.thinkingLevel } : {}) };
    const message = await ctx.inference.complete({
      model: spec,
      context: { systemPrompt: REFINE_PROMPT, messages: [{ role: 'user', content: note.body }] },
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
        description: 'Record one learner note in the Notes plugin. Use it only when the learner explicitly asks you to remember or note something.',
        parameters: saveNoteParameters,
        async execute(_toolCallId, input, signal) {
          const problems = problemsFor(input);
          if (problems.length) return invalidInputResult(problems);
          if (disposed || ctx.signal?.aborted || signal?.aborted) throw abortError();
          // The session identity comes from the host-injected turn context, never
          // from what the model reported.
          const note = store.createNote({
            title: input.title.trim(),
            body: input.body,
            source: { kind: 'agent', session_id: context.chatId, chat_id: context.chatId, captured_text: textOf(input.captured_text) },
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

function activate(ctx) {
  return createBackend(ctx);
}
module.exports = { activate, createBackend, saveNoteParameters, REFINE_PROMPT, INSTRUCTIONS };
