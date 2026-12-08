'use strict';
// 笔记账本存储：notes.jsonl 为追加式 JSONL 账本（保留同一 id 的最新行与 tombstone），
// folders.json 为整体替换的文件。所有写路径都是「同目录临时文件 + fsync + rename」原子替换，
// 因此失败的写入不会留下半写状态，也不会留下临时文件残留。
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
// 笔记正文允许是空串：界面上的「立即新建」先落一条空正文草稿，再由自动保存补齐。
// 非空要求仍由工具层（save_note）自己把关，工具契约不受影响。
const bodyText = (value, limit) => {
  if (typeof value !== 'string') fail('Body must be a string.');
  if (value.length > limit) fail(`Body must be at most ${limit} characters.`);
  return value;
};

// 原子替换写：先写同目录临时文件并 fsync，再 rename 覆盖目标。
// options.beforeRename 用于故障注入：注入点位于「临时文件已落盘」与「rename」之间，
// 触发后旧文件保持完好，临时文件在 finally 中被清理。
function atomicWrite(file, content, options = {}) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, content); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    options.beforeRename?.(file);
    fs.renameSync(temporary, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

// 溯源信息：会话来源允许没有助手消息（message_id 为空串），
// 会话标题缺失时回退到 'Untitled session'，避免无助手消息的会话捕获直接报错。
// captured_text 统一截断至 5000 字符（与 save_note 工具 schema 口径一致），
// session 与 agent 两种来源都适用。
const CAPTURED_LIMIT = 5000;
const capturedText = value => typeof value.captured_text === 'string' ? value.captured_text.slice(0, CAPTURED_LIMIT) : '';
function noteSource(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('A note needs a source.');
  const kind = value.kind;
  if (kind === 'manual') return { kind: 'manual' };
  if (kind === 'session') {
    const sessionId = text(value.session_id, 'Session ID', 200);
    const messageId = typeof value.message_id === 'string' ? value.message_id.slice(0, 200) : '';
    const sessionTitle = typeof value.session_title === 'string' && value.session_title.trim()
      ? value.session_title.slice(0, 500)
      : 'Untitled session';
    return { kind: 'session', session_id: sessionId, message_id: messageId, session_title: sessionTitle,
      captured_text: capturedText(value) };
  }
  if (kind === 'agent') {
    const sessionId = text(value.session_id, 'Session ID', 200);
    return { kind: 'agent', session_id: sessionId, chat_id: typeof value.chat_id === 'string' ? value.chat_id : '',
      captured_text: capturedText(value) };
  }
  fail('Unknown note source.');
}

// 读账本：同 id 保留最新行，deleted 为 true 的行即 tombstone；坏行跳过而不中断读取。
function readLedger(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const notes = new Map();
  for (const line of raw.split('\n')) {
    const text = line.trim();
    if (!text) continue;
    let row;
    try { row = JSON.parse(text); } catch { continue; } // 坏行不影响整体读取
    if (!row || typeof row !== 'object' || typeof row.id !== 'string' || !row.id) continue;
    if (row.deleted === true) { notes.delete(row.id); continue; }
    notes.set(row.id, row);
  }
  return [...notes.values()];
}

// 读取现有账本文本，保证追加前每行独立成行
function ledgerContent(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
  if (raw.length && !raw.endsWith('\n')) return `${raw}\n`;
  return raw;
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

  // 读侧归一化：指向已删除文件夹的悬空 folder_id 一律视为未归类
  function notes() {
    const rows = readLedger(ledgerFile);
    const known = new Set(folders().map(folder => folder.id));
    return rows.map(row => (row.folder_id && !known.has(row.folder_id) ? { ...row, folder_id: null } : row));
  }
  function folders() { return readFolders(foldersFile).folders; }
  function note(id) {
    if (typeof id !== 'string' || !id.trim()) fail('A note ID is required.');
    const found = notes().find(note => note.id === id);
    if (!found) fail('Note not found.');
    return found;
  }
  // 账本追加：多行合批一次原子写入，格式仍是逐行 JSON
  function appendRows(rows) {
    if (!rows.length) return;
    for (const row of rows) hooks.beforeAppend?.(row);
    const content = ledgerContent(ledgerFile) + rows.map(row => `${JSON.stringify(row)}\n`).join('');
    atomicWrite(ledgerFile, content, { beforeRename: hooks.beforeRename });
  }
  function append(row) { appendRows([row]); }
  function writeFolders(list) {
    atomicWrite(foldersFile, `${JSON.stringify({ folders: list }, null, 2)}\n`, { beforeRename: hooks.beforeRename });
  }
  function createNote(input) {
    const title = text(input?.title, 'Title', TITLE_LIMIT).trim();
    const body = bodyText(input?.body, BODY_LIMIT);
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
    if (patch.body !== undefined) next.body = bodyText(patch.body, BODY_LIMIT);
    if (patch.folder_id !== undefined) {
      if (patch.folder_id === null) next.folder_id = null;
      else {
        const folderId = text(patch.folder_id, 'Folder ID', 200);
        if (!folders().some(folder => folder.id === folderId)) fail('Folder not found.');
        next.folder_id = folderId;
      }
    }
    // 只有标题或正文真的变了才推进更新时间：调整归属（移入文件夹）不是内容改动，
    // 无谓前移会让笔记在按更新时间倒序的列表里无端跳到首位。
    const contentChanged = next.title !== current.title || next.body !== current.body;
    next.updated_at = contentChanged ? new Date().toISOString() : current.updated_at;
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
    // 连同子孙文件夹一并移除
    const removed = new Set([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const folder of list) if (folder.parent_id && removed.has(folder.parent_id) && !removed.has(folder.id)) { removed.add(folder.id); grew = true; }
    }
    const next = list.filter(folder => !removed.has(folder.id));
    writeFolders(next);
    // 笔记内容保留，只清空文件夹引用；受影响笔记合批一次原子写入
    const now = new Date().toISOString();
    const detached = notes()
      .filter(note => note.folder_id && removed.has(note.folder_id))
      .map(note => ({ ...note, folder_id: null, updated_at: now }));
    appendRows(detached);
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
