---
id: files
name: Files / Finder
platform: both
package: com.google.android.documentsui
tree: node
opens: ["tap a file row (may open, share or send it)", "move or rename a file"]
dock: ["hamburger 菜单 (Android)", "Search 搜索", "sort menu ⋮"]
---
## What it is
Files（Android 文件 / document picker）and Finder（desktop）— navigation is the whole job: read the
listing, open the folder you need, stop before anything destructive. 关键词: 文件 · 目录 · 查找 · 重命名

## Safe loop
1. `crossdive screen` (add `--device android` on the phone) → 2. read the breadcrumb/title line to know
   where you are → 3. click a folder row by `--id` → 4. re-read and quote the new title before the next tap.

## Steps
- Navigate to a folder: read the current title (`crossdive screen` first line) → click the folder row by
  `--id` → re-read; go up with `crossdive phone back` (Android) or `crossdive key "cmd+up"` (Finder).
- Find a file by name: Android → tap the search row → `crossdive type "report" --device android`;
  Finder → `crossdive key "cmd+f"` → `crossdive type "report"` → re-read the result list.
- Read metadata without opening: click the `⋮` / right-click the row
  (`crossdive click --id <n> --right --label "open context menu"`) → re-read → `Get Info` / `详情`.
- Open a folder that needs a specific path: Finder → `crossdive key "shift+cmd+g"` →
  `crossdive type "~/Downloads" --enter` → re-read the title.
- Select several entries: click the first row, then `crossdive key "cmd+a"` (Finder) or long-press the
  first row on Android, then tap the rest.
- Confirm a save dialog path: `crossdive key "shift+cmd+g"` → `crossdive type "<target-dir>" --enter` →
  re-read the sheet before pressing `Save`.

## Never without asking
- Deleting, moving out of place, or overwriting an existing file (a `Replace?` sheet is a stop sign).
- Renaming a file the user did not name explicitly.
- Sharing/uploading a file, or opening a file that leaves the picker into another app to send it.
- Anything under a credentials folder (`.ssh`, `.env`, keychains, password-manager exports) — never open.

## Failure branches
- Android picker shows only recent items → switch to the root/browse view via the hamburger, then re-read.
- `--id` fail after an operation → the list re-rendered; re-read `crossdive screen` before the next click.
- Desktop: the sheet is modal and the tree points at the parent window → re-read after the sheet opens,
  the frontmost window is now the sheet.
- Rows show icons but empty labels (shot-only listing) → `crossdive screen --image /tmp/cd-files.jpg`,
  read the filenames from the picture, click normalized coordinates, and re-read to verify.
- Sort order changed under you (modified-time sort) → never trust row numbers from an earlier read.
