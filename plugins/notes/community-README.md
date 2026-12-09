# Notes

Notes is a LearnHarness community plugin for keeping what matters and finding it
again: capture a note from a session, file it in a folder-based library, and ask
your own model to refine a single note. It writes nothing to the learning graph,
starts no managed agents, and ships no rich-text editor — just a small, local,
Markdown-based notebook.

This is the community edition of Notes. It installs under the plugin id
`notes-community` and runs entirely on your own machine.

## Requirements

- LearnHarness 0.8.0 or newer. The plugin declares `minAppVersion` 0.8.0, and
  LearnHarness refuses to load it on an older host.
- Community plugins turned on. In **Settings → Community plugins**, the
  **Restricted mode** row shows the hint **Community plugins are off.** and a
  button labelled **Exit restricted mode**; press that button to leave restricted
  mode. While restricted mode is on, the section also shows the trust warning
  that community plugins run unreviewed third-party code, and the catalog is
  hidden.
- Optional: a model configured in LearnHarness. Everything works offline except
  **Refine with AI**, which asks the model you already configured.

## Installation

1. Open **Settings → Community plugins** and press **Exit restricted mode** next
   to the **Restricted mode** row. The catalog is only reachable once restricted
   mode is off.
2. Under **Community catalog**, press **Browse**.
3. Find **Notes** in the catalog and press **Install**. LearnHarness downloads the
   release archive, verifies its checksum against the published listing and
   unpacks it into your own plugin directory.
4. Press **Enable** to switch the plugin on. The **Notes** entry then appears in
   your sidebar.

### Core Notes or the community edition — pick one

Some LearnHarness distributions ship a built-in **Notes** core plugin. The core
plugin and this community edition are two separate plugins: each keeps its own
code and its own notes, and neither can read the other's.

- If your LearnHarness already includes the core Notes plugin, do not install
  this community edition — keep using the built-in one.
- If your LearnHarness does not ship Notes, install this community edition.

Installing both is allowed, but the two copies register the same action names and
the same `save_note` agent tool. LearnHarness keeps the core plugin's copy of the
tool and reports a tool-name collision for the other one, so the agent always
writes to a single notebook. Choose one and leave the other uninstalled.

## Usage

### The notes library

The library is a dedicated view with three zones. The left zone is the folder
tree: create, rename and delete folders, and move notes into a folder from the
note menu. A folder count covers its own notes and those of every folder below
it; deleting a folder keeps its notes, which simply become uncategorized.

The middle zone lists the current folder, or all notes, newest update first.
Each entry shows its title, a summary, the update time and a source badge
(manual, session or agent). Above the list sit **New note**, a search box over
titles, bodies and session titles, and a filter for the note source.

The right zone holds the selected note. The toolbar switches between editing
and preview, and offers **Refine with AI**, **Move to folder**, **Export md** and
**Delete**. Editing happens in the plugin's own Markdown editor: Enter inserts a
newline, and the title is capped at 200 characters.

**New note** creates the note and focuses the editor right away. Typing marks the
note unsaved, a short pause autosaves it, and `Ctrl/Cmd+S` saves immediately.
Saving without any change writes nothing, so the note's update time only moves
when the note really changed. Leaving a note saves the draft first; if the save
fails the switch is blocked and the draft stays where it is. A note that is still
empty when you leave it is deleted again.

### Capture a note

Teaching and practice sessions carry a **Save note** action in the top bar. It
opens a "Save note from session" dialog with an editable **Excerpt** pre-filled
with the last visible course text, a **Title** field and a **Target folder**
picker. Under the fields the dialog shows where the capture came from:
**Session** for the session title, **Captured** for the capture time, and
**From** for the origin of the excerpt — **Page selection**, **Assistant
message** or **Nothing captured**. The identifier of the captured message is kept
in the note's data and is not shown in the dialog. Press **Save note** to store
it and stay in the session, or **Save & open in Notes** to store it and open the
library. If you selected text on the page, the selection wins over the
assistant message: it becomes the excerpt and its first line becomes the default
title. Captured excerpts are truncated to 5000 characters.

### Keyboard shortcuts

`mod` is Cmd on macOS and Ctrl on Windows and Linux.

- `mod+shift+s` — capture a note from the current teaching or practice session.
- `mod+shift+n` — create a new note, from inside the library view.

### Let the agent take the note

The teacher and practice agents receive a `save_note(title, body, captured_text?)`
tool, so you can ask for a step to be recorded. The plugin adds one usage rule to
the agent instructions: one note at a time, only when you ask for it, never
instead of answering you. The session id comes from the app, never from the
model, and invalid arguments are reported back for correction instead of being
stored.

### Refine with AI

**Refine with AI** asks your configured model for a single pass over the note.
The result is never written directly: a dialog shows the original text and the
refined text side by side, and only **Apply** replaces the body. **Cancel**
leaves the note untouched. When no model is configured, the action reports that
it is unavailable, sends no request and changes nothing.

### Export

**Export md** writes `<title>.md` into the plugin's export folder, with the
export time and the note's provenance in the front matter and the note text
verbatim below. The dialog shows the full path on disk and offers a one-click
download of the file.

## Data and privacy

Everything stays on your machine. The plugin keeps its notes in its own data
directory inside your LearnHarness data folder:

- `notes.jsonl` — an append-only ledger with one note per line; deleting a note
  appends a tombstone instead of rewriting history.
- `folders.json` — the folder hierarchy, replaced atomically.
- `exports/` — files written by **Export md**.

Nothing is uploaded anywhere by the plugin itself, and the package contains no
provider credentials and no runtime dependencies. The one exception is the one
you ask for: pressing **Refine with AI** sends the text of that note to the model
provider you configured in LearnHarness, and to nobody else.

Disabling the plugin withdraws every action and removes the agent tool, but your
notes and folders stay where they are; enabling it again restores them.

## Source and license

The source of this community edition, including the build and packaging scripts,
lives in [the plugin's source repository](https://github.com/dorname/learnharness-note-plugin).

The plugin is licensed under **AGPL-3.0-only**. You may use, study, modify and
redistribute it under that license; if you distribute it, you must also offer
the corresponding source code under the same terms.
