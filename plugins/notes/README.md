# Notes

A Core LearnHarness plugin: capture a note from a session, organize notes in
folders, and refine one note with your configured model. **No learning-graph
writes, no managed agents, no rich text.** No runtime npm dependencies, private
app imports or provider credentials in the package.

## Core plugin and source reference

Enable Notes in **Settings → Core plugins**. The app supplies and updates its
code; its writable records live under
`<learning data>/core-plugin-data/notes/`. This source project is reference
material, not an installable Community copy: `notes` is a reserved Core ID even
when the Core plugin is disabled or missing. A Community fork needs its own
manifest/folder ID and a review of contribution and tool names that could
conflict. Do not copy this build into a Community `plugins/notes/` folder.

Requires a matching host exposing `ctx.ui.mountTree`, `ctx.ui.mountMarkdown`,
`ctx.ui.mountButton`, `ctx.ui.mountBadge`, `ctx.ui.openDialog` and
`ctx.ui.openMenu`. A version string alone does not establish capabilities: the
plugin refuses to activate against a host without them. The editor is the
plugin's own Markdown source `<textarea>`; the host composer is deliberately
unused, because its Enter-to-send convention does not fit long-form notes.

## Build

This JavaScript project needs no `.sdk/` or SDK generation and has no runtime
dependency, so the distributable package is a straight copy of the source
entries. From this folder:

```sh
npm run build
```

The build writes to this project's **`dist/`** (`manifest.json`, `main.js`,
`backend.cjs`, `store.cjs`, `styles.css`). Cleanup replaces only `dist/`,
refuses a symlinked `dist/` or a misplaced `dist/data/`, and preserves sibling
`data/`. Building does not install, enable or update a Core plugin.

## Use

### Capture from a session

The session top bar carries a **Save note** action in teaching and practice
sessions. It reads the frozen session view snapshot, opens a dialog with the
last visible course text pre-filled as an editable excerpt, shows the session
title, message id and capture time, and writes the note after you confirm.
The sidebar carries a **Notes** action that opens the library view.

A non-empty page selection wins over the assistant message: the selection
becomes the excerpt and its first line becomes the default title. Without a
selection the excerpt is the last assistant message; without any assistant
message the excerpt is empty, the message id is an empty string and the session
title falls back to `Untitled session`. Captured excerpts are truncated to 5000
characters before they reach the ledger.

Two keyboard actions are registered: **capture-note** (`mod+shift+s`, bound in
teaching and practice sessions) behaves like the top-bar action, and
**new-note** (`mod+shift+n`, bound inside the library view only) creates a note
immediately.

Captured notes keep their provenance: `source = { kind: "session", session_id,
message_id, session_title, captured_text }`. Handwritten notes use
`source = { kind: "manual" }`. The plugin never links into a session, because
the host has no navigation API: find the session again by its title in the
host sidebar.

### Library

The library is a dedicated view with three zones. The left zone is the folder
tree (create, rename and delete folders; move notes into a folder from the note
menu). It is a multi-level tree: the count column of a folder covers the notes
of that folder and of all its descendants, only folders with children render a
disclosure arrow, creating a subfolder expands its parent immediately, deleting
a folder keeps its notes (they become uncategorized) and a selected folder
that disappears falls back to **All notes**.

The middle zone lists the current folder, or all notes, ordered by
`updated_at` descending, each entry showing its title, summary, update time
and a source badge (manual / session / agent). The summary is the first
non-empty body line; when that line equals the title — after the leading
Markdown heading marker is removed — the summary moves on to the next non-empty
line, so a note titled from a `# Heading` never repeats itself. Above the list
sit **New note**, a local search box (title, body and session title) and a
source filter (All / Session / Agent / Manual). The three empty states are
distinct: an empty library shows a create hint, a search or filter without
matches shows **Clear filters**, and an empty folder shows a folder-is-empty
hint without that button.

The right zone holds the selected note: the toolbar switches between editing
and preview (`mountMarkdown`), and offers **Refine with AI**, **Move to
folder**, **Export md** and **Delete**. Editing uses the plugin's own Markdown
source `<textarea>`: Enter inserts a newline, and the title input caps the
title at 200 characters.

**New note** creates the note immediately and focuses the editor — no form
dialog. Typing marks the note unsaved; a pause of about two seconds
autosaves it, and `Ctrl/Cmd+S` saves at once from the title input, the editor
or the preview. Manual save and autosave share the same semantics: both
persist only what actually changed. Saving without any change writes nothing
to the ledger and leaves `updated_at` untouched, and a draft that is changed
and then changed back shows **Saved** again right away — the save state always
tells the truth about the ledger. Leaving the current note — clicking another
row, **New note**, a folder in the tree, **All notes**, or saving a capture —
flushes the draft
first: if the write fails the switch is blocked, the draft stays in the editor
and an inline error explains why. A note that is still empty (no body and the
default `Untitled` title) is deleted when you leave it. The default title is
completed from the first non-empty body line, with a leading Markdown heading
marker removed; renaming a note from the list menu syncs the title input and
later saves never write the old title back.

The provenance bar under the title carries the source badge, the source
session title, a folder select, the update time and the captured excerpt; an
excerpt longer than 160 characters is truncated for display and the full text
stays available in its `title` attribute.

### Refine with AI

**Refine with AI** asks your configured model for one single pass over the
note. The result is never written directly: a dialog shows the original and the
refined text side by side, and only **Apply** replaces the body and moves
`updated_at` forward. **Cancel** leaves the note untouched. When no model is
configured, the action reports an honest unavailable error, sends no request
and changes nothing.

### Export

**Export md** writes `<title>.md` under the plugin data directory. Its
front matter carries the export time and the note's provenance; the body is the
note verbatim. The dialog shows the full path on disk, offers a one-click
download of the `.md` file, and points at the host's **Graph → Extract files…**
import pipeline.

### Agent-authored notes

The teacher and practice agents get a `save_note(title, body, captured_text?)`
tool, so you can ask for a step to be recorded. The plugin adds a short usage
rule to the agent instructions: one note at a time, only when you ask for it,
never instead of a teaching answer. The session id comes from the injected
agent context, never from the model. Invalid arguments return a correctable
error and store nothing.

## Disable semantics

Disabling the plugin withdraws every action, hides the view, and removes the
`save_note` tool and its instructions with the activation cycle. The data
directory is kept; re-enabling restores every note and folder.

## Data layout

```
<learning data>/core-plugin-data/notes/notes.jsonl   # append-only ledger, one note JSON per line
<learning data>/core-plugin-data/notes/folders.json  # folder hierarchy, replaced atomically
```

Writes go through the backend's private `ctx.handle` operations. The ledger is
appended and read back merged by id, so the newest line wins; a corrupt line is
skipped on read. Deleting a note appends a `{ id, deleted: true }` tombstone
instead of rewriting history. `folders.json` is replaced atomically through a
temporary file and a rename.

## Tests

```sh
npm test
```

The suite covers the ledger, the tool contract, the model refinement contract
and the library UI. Every case reports its outcome to the OpenLogos reporter at
`logos/resources/verify/test-results.jsonl`. `npm test` clears that result file
first, so a full run always starts from an empty ledger of results; on a busy
machine run it under a CPU and priority limit:

```sh
taskset -c 0-15 nice -n 19 npm test
```

The repository-level `npm test` chains the plugin-side cases through
`tests/notes-plugin.test.ts` — it loads the built `dist/` with the real host
and runs the plugin package tests as a child process — and merges all 21 case
IDs (UT-S01-01..12 and ST-S01-01..09) into one result file.
