---
id: notes
name: Notes
platform: desktop
tree: node
opens: ["share or send a note", "open a note stored in a shared folder"]
dock: ["sidebar: Folders / Notes", "toolbar: New Note", "search field"]
---
## What it is
Apple Notes（备忘录）— a text editor with a real accessibility tree, which makes it the reference app
for "click by id, then type into a focused field". 关键词: 备忘录 · 笔记 · 正文编辑

## Safe loop
1. `crossdive screen` → 2. click the note row (or `New Note`) by `--id` → 3. re-read to confirm the
   editor gained focus (a text area element appears) → 4. `crossdive type`, then re-read the body.

## Steps
- Read an existing note: `crossdive screen` → find the row whose label is the note title → click its
  `--id` → re-read and report the body text; scroll inside the editor with
  `crossdive scroll down --amount 3` if the note is long.
- Create a note and write into it: click `New Note` (toolbar) → re-read → click the body area
  (`--id` of the text area, or `--x 500 --y 400`) → `crossdive type "shopping list" --enter` →
  re-read; the title line should now echo the first line you typed.
- Find a note: click the search field in the sidebar → `crossdive type "invoice"` → re-read the result
  list, then click the matching row.
- Add a second line / newline: `crossdive key "enter"` after focusing the body — `type --enter` also works
  but submits one trailing newline.
- Move a note to a folder: drag is unreliable — use the note's `⋯` menu → `Move` → pick the folder row →
  re-read the sidebar count.

## Never without asking
- Deleting a note (`Delete`), emptying `Recently Deleted`, or `Delete All`.
- Sharing (`Share`, `Send a Copy`), adding a collaborator, or locking/unlocking a note.
- Pasting anything the user did not just hand you into a note that is shared.

## Failure branches
- Editor has no text-area element in the tree → click the body by coordinates, then `crossdive type`;
  re-read to prove the text landed before continuing.
- Typing goes to the wrong app (title bar is not Notes) → the window was not frontmost; click the
  Notes window title first, or `crossdive key "cmd+tab"`, then re-read.
- iCloud note shows a spinner → the body is not editable yet; re-read once more, then report instead of
  typing into a loading view.
- Tree caps out on a long note list → scroll the sidebar once, then look for the row again.
