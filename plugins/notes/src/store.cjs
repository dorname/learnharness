'use strict';
// Notes ledger storage: an append-only JSONL ledger for notes and an atomically
// replaced folders.json. The plugin owns this schema; reads tolerate damaged
// ledger lines, writes never leave a half-written file behind.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const NOTES_FILE = 'notes.jsonl';
const FOLDERS_FILE = 'folders.json';
const TITLE_LIMIT = 200;
const BODY_LIMIT = 50000;

const fail = message => { throw new Error(message); };
const text = (value, label, limit) => {
  if (typeof value !== 'string' || !value.trim()) fail(`${label} must not be blank.`);
  if (value.length > limit) fail(`${label} must be at most ${limit} characters.`);
  return value;
};

// Replace a file in one step: a temporary file plus rename. A failed write
// never replaces the previous content and leaves no temporary file behind.
function atomicWrite(file, content) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, content); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    fs.renameSync(temporary, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function noteSource(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('A note needs a source.');
  const kind = value.kind;
  if (kind === 'manual') return { kind: 'manual' };
  if (kind === 'session') {
    const sessionId = text(value.session_id, 'Session ID', 200);
    const messageId = text(value.message_id, 'Message ID', 200);
    const sessionTitle = text(value.session_title, 'Session title', 500);
    return { kind: 'session', session_id: sessionId, message_id: messageId, session_title: sessionTitle,
      captured_text: typeof value.captured_text === 'string' ? value.captured_text : '' };
  }
  if (kind === 'agent') {
    const sessionId = text(value.session_id, 'Session ID', 200);
    return { kind: 'agent', session_id: sessionId, chat_id: typeof value.chat_id === 'string' ? value.chat_id : '',
      captured_text: typeof value.captured_text === 'string' ? value.captured_text : '' };
  }
  fail('Unknown note source.');
}

// A note is immutable except for its own fields; the ledger keeps the newest
// row per id and honours tombstones.
function readLedger(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const notes = new Map();
  for (const line of raw.split('\n')) {
    const text = line.trim();
    if (!text) continue;
    let row;
    try { row = JSON.parse(text); } catch { continue; } // Damaged rows never break a read.
    if (!row || typeof row !== 'object' || typeof row.id !== 'string' || !row.id) continue;
    if (row.deleted === true) { notes.delete(row.id); continue; }
    notes.set(row.id, row);
  }
  return [...notes.values()];
}

function readFolders(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return { folders: [] }; throw error; }
  let state;
  try { state = JSON.parse(raw); } catch { fail('The notes folder file is damaged. No data was changed.'); }
  if (!state || typeof state !== 'object' || !Array.isArray(state.folders)) fail('The notes folder file is damaged. No data was changed.');
  for (const folder of state.folders) {
    if (!folder || typeof folder.id !== 'string' || typeof folder.name !== 'string') fail('The notes folder file is damaged. No data was changed.');
  }
  return { folders: state.folders };
}

function openStore(directory, options = {}) {
  const hooks = options.hooks ?? {};
  fs.mkdirSync(directory, { recursive: true });
  const ledgerFile = path.join(directory, NOTES_FILE);
  const foldersFile = path.join(directory, FOLDERS_FILE);

  function notes() { return readLedger(ledgerFile); }
  function folders() { return readFolders(foldersFile).folders; }
  function note(id) {
    if (typeof id !== 'string' || !id.trim()) fail('A note ID is required.');
    const found = notes().find(note => note.id === id);
    if (!found) fail('Note not found.');
    return found;
  }
  function append(row) {
    hooks.beforeAppend?.(row);
    fs.appendFileSync(ledgerFile, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  }
  function writeFolders(list) {
    hooks.beforeRename?.(foldersFile);
    atomicWrite(foldersFile, `${JSON.stringify({ folders: list }, null, 2)}\n`);
  }
  function createNote(input) {
    const title = text(input?.title, 'Title', TITLE_LIMIT).trim();
    const body = text(input?.body, 'Body', BODY_LIMIT);
    const source = noteSource(input?.source);
    const folderId = input?.folder_id === undefined || input?.folder_id === null ? null : text(input.folder_id, 'Folder ID', 200);
    if (folderId && !folders().some(folder => folder.id === folderId)) fail('Folder not found.');
    const now = new Date().toISOString();
    const row = { id: randomUUID(), title, body, created_at: now, updated_at: now, folder_id: folderId, tags: [], source };
    append(row);
    return row;
  }
  function updateNote(id, patch) {
    const current = note(id);
    const next = { ...current };
    if (patch.title !== undefined) next.title = text(patch.title, 'Title', TITLE_LIMIT).trim();
    if (patch.body !== undefined) next.body = text(patch.body, 'Body', BODY_LIMIT);
    if (patch.folder_id !== undefined) {
      if (patch.folder_id === null) next.folder_id = null;
      else {
        const folderId = text(patch.folder_id, 'Folder ID', 200);
        if (!folders().some(folder => folder.id === folderId)) fail('Folder not found.');
        next.folder_id = folderId;
      }
    }
    next.updated_at = new Date().toISOString();
    append(next);
    return next;
  }
  function deleteNote(id) {
    if (typeof id !== 'string' || !id.trim()) fail('A note ID is required.');
    if (!notes().some(note => note.id === id)) return { deleted: true, id };
    append({ id, deleted: true });
    return { deleted: true, id };
  }
  function createFolder(input) {
    const name = text(input?.name, 'Folder name', 200).trim();
    const parentId = input?.parent_id === undefined || input?.parent_id === null ? null : text(input.parent_id, 'Parent folder ID', 200);
    if (parentId && !folders().some(folder => folder.id === parentId)) fail('Parent folder not found.');
    const folder = { id: randomUUID(), name, parent_id: parentId };
    writeFolders([...folders(), folder]);
    return folder;
  }
  function renameFolder(id, name) {
    const label = text(name, 'Folder name', 200).trim();
    const list = folders();
    const folder = list.find(folder => folder.id === id);
    if (!folder) fail('Folder not found.');
    const next = list.map(folder => folder.id === id ? { ...folder, name: label } : folder);
    writeFolders(next);
    return next.find(folder => folder.id === id);
  }
  function deleteFolder(id) {
    const list = folders();
    if (!list.some(folder => folder.id === id)) fail('Folder not found.');
    const removed = new Set([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const folder of list) if (folder.parent_id && removed.has(folder.parent_id) && !removed.has(folder.id)) { removed.add(folder.id); grew = true; }
    }
    const next = list.filter(folder => !removed.has(folder.id));
    writeFolders(next);
    // Notes keep their content; only the folder reference is cleared.
    for (const note of notes()) if (note.folder_id && removed.has(note.folder_id)) append({ ...note, folder_id: null, updated_at: new Date().toISOString() });
    return { removed: [...removed] };
  }
  function exportNote(id) {
    const current = note(id);
    const exportedAt = new Date().toISOString();
    const source = current.source ?? { kind: 'manual' };
    const frontmatter = [
      '---',
      `title: ${JSON.stringify(current.title)}`,
      `exported_at: ${JSON.stringify(exportedAt)}`,
      `source: ${JSON.stringify(source)}`,
      '---',
      '',
    ].join('\n');
    const fileName = `${current.title.replace(/[\\/:*?"<>|]/g, '_').trim() || 'note'}.md`;
    return { fileName, markdown: `${frontmatter}${current.body}\n` };
  }
  return {
    directory, ledgerFile, foldersFile,
    notes, folders, note, createNote, updateNote, deleteNote,
    createFolder, renameFolder, deleteFolder, exportNote,
  };
}
module.exports = { openStore, atomicWrite, TITLE_LIMIT, BODY_LIMIT };
