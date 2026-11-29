# Page Tag Record

An HFS 3 plugin that remembers one page per folder for each account, so the account can continue where it left off next time.

- Plugin folder: `Page-Tag-Record`
- Repository: `hugo529100/hfs-Page-Tag-Record`
- Requirement: HFS 3 with API 12.3 or newer (tested on HFS 3.4.2 / API 13.73)

## Features

- Right-click a page number to record that page. Right-click an already recorded page to clear only that page.
- Several pages can be recorded in the same folder at the same time; each page toggles independently.
- Records are kept separately for each sort (field, direction, folders-first, numeric). Switching the sort shows only that sort's page records, so a page number never points at different content.
- On a touch screen, long-press a page number instead.
- Records belong to the signed-in account. Records for different accounts never mix.
- Left-click still behaves exactly like HFS's normal paging.
- Every recorded page is always visible:
  - If the pager collapses page labels, each recorded page is inserted into the bar in numeric order.
  - If a recorded page is outside a long scrollable page bar, a single marker is brought into view once.
  - Clicking an inserted page still navigates normally.
- Page 0 (the folder's first page) is never recorded. Right-clicking or long-pressing the first arrow shows a hint instead of adding a record.
- Hovering any page number shows a tooltip: `Right-click or long-press to record range 150–199.`
- Notifications show the file range, not just the page index:
  - `Recorded range 150–199.`
  - `Cleared range 150–199.`
  - The range follows the server's `page_size` setting automatically.
- The recorded marker uses a slow breathing highlight:
  - border top/left/right: `var(--text)`
  - text: `var(--bg)` (inverse)
  - fill: `var(--text)`, with a fast, pronounced 1.6-second opacity breathing pulse and no shadow
  - bottom edge open, matching HFS's own paging buttons

## Multiple records, separated by sort

A folder can have **several** remembered pages at the same time, and each sort has its own set. A sort key is made of:

- sort field: name, size, time, creation or extension
- direction: ascending or descending
- folders first or files first
- numeric or text name ordering

For example, page 4 under name sorting is a different record from page 4 under size sorting. Switching sort swaps the visible page records; it never reuses a page number from another ordering.

The stock pager, List-cache's own pager and List-cache's `lc-localsort` mode address the same folder pages for the same sort, so they share that sort's page list.

| Pager | How the plugin reads/clicks it |
| --- | --- |
| HFS stock pager (`#paging`) | stock page buttons |
| List-cache pager (`#lc-paging`) | List-cache's `data-page` buttons |
| List-cache 6.x `lc-localsort`, which uses the stock pager over its frozen list (`body.lc-frozen`) | stock page buttons |

Filtered views are not recorded; clear the filter first. Guests are never recorded.

## One file per account

Records are stored under the plugin's `storage/accounts/` folder. Each account gets one JSON file:

```
storage/accounts/admin-3f2a1c9d7e.json
storage/accounts/alice-9b40d2e6c1.json
```

The file name starts with a readable account name and ends with a short hash, so accounts differing only by case cannot collide on Windows. The file contains one shared page list per folder and sort:

```json
{
  "v": 5,
  "username": "admin",
  "pages": {
    "/Pictures/Wallpaper/": [
      {
        "sort": "name|desc|folders|numeric",
        "page": 4,
        "offset": 150,
        "pageSize": 50,
        "at": 1795767975210
      },
      {
        "sort": "size|asc|folders|text",
        "page": 2,
        "offset": 50,
        "pageSize": 50,
        "at": 1795767975220
      }
    ]
  }
}
```

Older v2 files with separate `native` / `listcache` sections, v3 files with a single object per folder and v4 files with one list per folder are read automatically. Records without a sort are tied to the first sort that reads them; the file is written as v5 on the next update. Any old page-0 record is dropped on load.

Writes are atomic (temporary file + rename). An account file is deleted automatically when it has no records left.

## Record expiry

The `Keep records for` setting controls how long each page record is kept after it was last recorded. The default is **365 days**. Set it to `0` to keep records forever.

Expired page records are removed when the account is read or written, and a background sweep runs shortly after startup and once per day. A folder keeps its remaining pages; an empty account file is deleted.

## Configuration

| Setting | Meaning |
| --- | --- |
| Only for accounts | Leave empty to allow every signed-in account. Guests are never recorded. |
| Show notifications | Hide or show record, clear and error messages. |
| Keep records for | Days before a folder record expires. Default 365; 0 means forever. |

## Install

1. Copy the `Page-Tag-Record` folder into HFS's `plugins` folder:
   ```
   C:\0THER\HFS3\plugins\Page-Tag-Record\
   ```
2. Open `http://127.0.0.1/~/admin/#/plugins/installed` and start "Page-Tag-Record".
3. Refresh the browsing page.

The folder name is the plugin id. Keep it as `Page-Tag-Record`; do not add the `hfs-` prefix.

## Use

1. Sign in.
2. Open a paginated folder, for example `/Pictures/Wallpaper/`.
3. Right-click a page number (or long-press it on a touch screen):
   - A page that is not recorded is added to the folder's page list.
   - An already recorded page is removed, leaving the other pages untouched.
4. Refresh or revisit the folder later; every recorded page is highlighted.
5. Left-click any page, including the highlighted one, to navigate.

## List-cache compatibility

- Supports List-cache's own `#lc-paging` bar (`#lc-paging-middle`, `data-page`).
- Supports List-cache 6.x `lc-localsort`, which loads the full list and uses HFS's stock pager.
- The same folder/sort page list is used with and without List-cache; loading or stopping List-cache does not create a second list.
- Supports both normal and collapsed page bars. Each recorded page is injected when needed and remains clickable.
- Filter mode (`lc-filtering` or HFS `filteredList`) is not recorded.

## Tests

```powershell
# Backend: multiple pages per folder, sort separation, one file per account, migration, auth, validation, restart, expiry
node tests/server.test.js

# Browser end-to-end: stock pager, List-cache, toggle clear, touch long-press,
# range toasts, tooltips, breathing highlight, collapsed pages, navigation
node tests/browser.e2e.mjs
```

The browser test starts headless Chrome, uses `http://127.0.0.1/Pictures/Wallpaper/` and `/Musics/CloudMusic/`, and temporarily enables List-cache. It restores List-cache to its original disabled state when finished.

## Files

```
Page-Tag-Record/
  plugin.js              backend: per-account files, customRest, expiry
  public/main.js         frontend: right-click/long-press, toggle, ranges, navigation
  public/style.css       breathing highlight
  tests/server.test.js   backend tests
  tests/browser.e2e.mjs  browser end-to-end tests
  README.md
```
