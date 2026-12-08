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

Requires a matching host exposing `ctx.ui.mountTree`, `ctx.ui.mountComposer`,
`ctx.ui.mountMarkdown`, `ctx.ui.mountButton`, `ctx.ui.mountBadge`,
`ctx.ui.openDialog` and `ctx.ui.openMenu`. A version string alone does not
establish capabilities: the plugin refuses to activate against a host without
them.

## Build

This JavaScript project needs no `.sdk/` or SDK generation and has no runtime
dependency, so the distributable package is a straight copy of the source
entries. From this folder:

```sh
npm run build
```

The build writes to this project's **`dist/`** (`manifest.json`, `main.js`,
`backend.cjs`, `styles.css`). Cleanup replaces only `dist/`, refuses a
symlinked `dist/` or a misplaced `dist/data/`, and preserves sibling `data/`.
Building does not install, enable or update a Core plugin.

## Use

### Capture from a session

The session top bar carries a **Save note** action in teaching and practice
sessions. It reads the frozen session view snapshot, opens a dialog with the
last visible course text pre-filled as an editable excerpt, shows the session
title, message id and capture time, and writes the note after you confirm.
The sidebar carries a **Notes** action that opens the library view.

Captured notes keep their provenance: `source = { kind: "session", session_id,
message_id, session_title, captured_text }`. Handwritten notes use
`source = { kind: "manual" }`. The plugin never links into a session, because
the host has no navigation API: find the session again by its title in the
host sidebar.

### Library

The library is a dedicated view with three zones. The left zone is the folder
tree (create, rename and delete folders; move notes into a folder from the note
menu). The middle zone lists the current folder, or all notes, ordered by
`updated_at` descending, each entry showing its title, first body line, update
time and a source badge (manual / session / agent). The right zone holds the
selected note: the toolbar switches between editing (`mountComposer`, Markdown
source) and preview (`mountMarkdown`), and offers **Refine with AI**,
**Move to folder**, **Export md** and **Delete**.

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
note verbatim. The file can be imported through the host's graph extract-files
pipeline.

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
`logos/resources/verify/test-results.jsonl`.
