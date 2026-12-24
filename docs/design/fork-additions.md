# Fork additions design notes

This document describes the features this fork (`fashandge/obsidian-clipper`)
adds on top of the official `obsidianmd/obsidian-clipper`. It is a design /
maintenance reference for those changes, not user-facing help. The official
user docs are maintained upstream in the
[obsidian-help repo](https://github.com/obsidianmd/obsidian-help/tree/master/en/Obsidian%20Web%20Clipper).

## Why this fork exists

The upstream clipper saves notes by opening an `obsidian://` URI, which requires
the Obsidian app to come to the foreground. This fork adds the ability to write
Markdown **directly into a local Obsidian vault folder** (Chrome only), so
clipping never has to foreground Obsidian, plus some quality-of-life features
around it (a selection context-menu, auto-save on open).

## Feature overview

| Feature | Entry point | Key modules |
| --- | --- | --- |
| Local-folder ("local vault") saves | `SaveBehavior = 'saveToLocalFolder'` | `utils/local-vault-writer.ts`, `utils/local-vault-storage.ts`, `utils/title-normalizer.ts` |
| Connect a vault to a local folder | Settings UI | `managers/general-settings.ts`, `utils/local-vault-storage.ts` |
| "Clip selection as new note" context menu | Right-click menu | `background.ts`, `content.ts`, `core/popup.ts` |
| Auto-save to local folder on popup open | `autoSaveLocalFolderOnOpen` setting | `core/popup.ts` |
| Background-worker write offload (perf) | `saveToLocalVaultFolder` message | `background.ts`, `core/popup.ts` |
| X/Twitter post extractor (all three markups) | `getPageContent` handler | `utils/x-post-extractor.ts`, `content.ts` |
| X conversation sweep (whole thread + replies) | `getPageContent` handler | `utils/x-conversation-sweep.ts`, `content.ts` |
| ChatGPT conversation extractor (2026 markup) | `getPageContent` handler | `utils/chatgpt-conversation-extractor.ts`, `content.ts` |
| Claude conversation extractor (CDS + virtualized turns) | `getPageContent` handler | `utils/claude-conversation-extractor.ts`, `utils/conversation-extractor-utils.ts`, `content.ts` |
| Google Gemini conversation extractor (title, chips, videos) | `getPageContent` handler | `utils/gemini-conversation-extractor.ts`, `utils/conversation-extractor-utils.ts`, `content.ts` |

---

## 1. Local-folder ("local vault") saves

### Concept

Each Obsidian **vault name** known to the clipper can be *bound* to a local
folder on disk via the [File System Access API][fsa]. Once bound, choosing the
`saveToLocalFolder` behavior writes the `.md` file straight into that folder
(under the template's path), with no `obsidian://` round-trip and no app
foregrounding.

This is **Chrome-only** — it depends on `window.showDirectoryPicker` and the
`FileSystemDirectoryHandle` write APIs. `isChromeLocalVaultWriteSupported()`
gates the whole feature; on Firefox/Safari it is inert and the clipper behaves
exactly as upstream.

[fsa]: https://developer.mozilla.org/en-US/docs/Web/API/File_System_API

### Persisting folder access — `utils/local-vault-storage.ts`

Browsers can't serialize a directory handle into normal extension storage, so
handles are kept in **IndexedDB**:

- DB `obsidian-clipper-local-vaults`, object store `vault-handles`, keyed by
  `vaultName`.
- `chooseLocalVaultFolder(vaultName)` opens the OS folder picker, requests
  read-write permission, stores the handle, and returns a `LocalVaultBinding`
  (`{ folderName, configuredAt }`) for display.
- `getStoredLocalVaultHandle`, `getLocalVaultPermissionState`,
  `requestLocalVaultPermission`, `clearStoredLocalVaultFolder` manage the handle
  and its permission lifecycle.

The lightweight, serializable `LocalVaultBinding` metadata (folder name, when it
was configured) is mirrored in `Settings.localVaultBindings`
(`Record<vaultName, LocalVaultBinding>`) so the settings UI can render bindings
without touching IndexedDB. The **authoritative** handle always lives in
IndexedDB; `localVaultBindings` is display-only.

Chrome may downgrade a granted handle back to the `prompt` state (e.g. after a
restart). Restoring write access then needs a real user gesture, which is why
permission handling is split into a "query" path (no gesture) and a "request"
path (needs a click) — see the auto-save section.

Chrome 158+ can also leave pre-M158 handles serialized in IndexedDB in a broken
state where every async method (`queryPermission`, `requestPermission`, etc.)
hangs indefinitely without resolving or rejecting (Chromium issues 587468319 /
588328253). `queryLocalVaultHandlePermission` bounds `queryPermission` with a
timeout (`HANDLE_PERMISSION_QUERY_TIMEOUT_MS`, 2.5s) and returns `'unresponsive'`
so `ensureReadWritePermission` fails fast with `LocalVaultWriteError('stale-handle')`
(never calling `requestPermission` on the hung handle), auto-save/manual saves
surface `localVaultErrorStaleHandle` instead of stalling silently, and Settings
reports `NeedsReconnect` instead of remaining stuck on "Connected". Reconnecting
the folder via `showDirectoryPicker` replaces the stale IndexedDB handle.

A stored handle can also point to a directory that was later **deleted or moved**
on disk (for example, if a subfolder was accidentally bound instead of the vault
root and later cleaned up). Chrome's `queryPermission` only checks the saved
permission grant and still returns `'granted'` for a missing directory, which
previously caused Settings to claim "Connected" and the popup to offload doomed
writes that failed in the background with `code: 'unknown'`.
`probeLocalVaultDirectoryHandle` performs a non-mutating, timeout-bounded
`handle.keys().next()` check after `queryPermission` succeeds: `NotFoundError`
maps to `'not-found'` in Settings (`localVaultStatusFolderNotFound`) and
`LocalVaultWriteError('folder-not-found')` in `ensureReadWritePermission` /
`saveToLocalVault`, surfacing `localVaultErrorFolderNotFound` immediately while
the popup is still open. `chooseLocalVaultFolder` also checks for `.obsidian`
and vault-name mismatches and asks for confirmation before binding a subfolder
instead of the vault root.

### Writing the file — `utils/local-vault-writer.ts`

`saveToLocalVault(params, deps)` is the core writer. Steps:

1. Reject `append-daily` / `prepend-daily` (daily notes still use the Obsidian
   URI — the extension doesn't know the vault's daily-note path).
2. Resolve the directory handle for the vault (`deps.getVaultHandle`).
3. `ensureReadWritePermission` — `queryPermission`, and only `requestPermission`
   when `allowPermissionPrompt` is true. Throws `LocalVaultWriteError` with a
   typed `code` (`missing-vault`, `missing-binding`, `permission-denied`,
   `file-exists`, `daily-notes-unsupported`, …) otherwise.
4. Walk/create the template path with `getDirectoryHandle({ create: true })`.
5. `writeMarkdownFile` — read any existing file, apply the merge behavior, then
   `getFileHandle({create:true})` → `createWritable()` → `write()` → `close()`.

Filename handling (`buildLocalVaultFileName` + `title-normalizer.ts`):
- Normalize the title (NFKC), strip illegal/zero-width characters, collapse
  whitespace, guard Windows reserved names, and truncate to a **180-byte** UTF-8
  budget (leaving room for `.md`).
- If the OS rejects the name (`isHandleNameError`), retry once with
  `buildFallbackLocalVaultFileName` — an ASCII-only slug plus a stable FNV hash
  of the original title, so two different titles never collide on the fallback.

Merge behaviors (`mergeNoteContent`) mirror the clipper's existing semantics:
`create`/`overwrite` replace; `append-specific`/`prepend-specific` splice the new
body around the existing body while preserving the existing frontmatter.

### Settings / type changes

- `SaveBehavior` gains `'saveToLocalFolder'`; `Settings.stats` gains a
  `saveToLocalFolder` counter; `Template.action`/triggers accept it too.
- `Settings.localVaultBindings: Record<string, LocalVaultBinding>`.
- New i18n keys: `saveToLocalFolder` and the `localVault*` family
  (status/error strings) in `_locales/*/messages.json`.

---

## 2. "Clip selection as new note" context menu

Lets you right-click a text selection and clip just that selection.

Flow:
1. `background.ts` registers a `contextMenus` item titled `clipSelectionAsNewNote`.
2. On click, `cacheSelectionClipRequest(tabId, info)` asks the content script for
   a rich snapshot (`content.ts` handles `captureSelectionSnapshot`, returning the
   selection's `innerHTML`), falling back to escaped `info.selectionText` if the
   content script is unavailable.
3. The snapshot is stored in `storage.local` under
   `selection_clip_request` (`{ tabId, selectedHtml, createdAt }`), and the popup
   is opened.
4. On open, `popup.ts#loadPendingSelectionClipRequest` reads and clears that
   record for the current tab and parks the HTML in `forcedSelectedHtml`, which
   `refreshFields` then prefers over the page's own selection when building
   `{{selection}}`/`{{selectionHtml}}` variables.

A `storage.local` handoff is used (rather than a direct message) because the
context-menu click and the popup are separate lifecycles.

---

## 3. Auto-save to local folder on popup open

When `Settings.autoSaveLocalFolderOnOpen` is on, the save behavior is
`saveToLocalFolder`, the browser is Chrome, and we're not in the side panel or an
iframe, the popup saves automatically shortly after it opens.

- `shouldAutoSaveLocalFolderOnOpen` is computed during popup init.
- After the initial content load, `scheduleAutoSaveLocalFolderIfNeeded()` arms a
  ~1s timer that runs `handleClipToLocalFolder({ allowPermissionPrompt: false })`.
- `allowPermissionPrompt: false` is important: auto-save must not pop a
  permission dialog without a user gesture. If Chrome has downgraded the handle
  to `prompt`, the save throws `permission-denied` and the popup shows the
  `autoSaveLocalFolderNeedsClick` inline notice asking for one manual click.

### Auto-save ignores incidental page selections

The clipper's normal rule is "if the page has a text selection, clip just that
selection" — `refreshFields` (`popup.ts`) prefers the selection over the
full-page content, and `initializePageContent` swaps the whole note body for it.
That is the right behavior for a *manual* clip, but for auto-save-on-open the
user's intent is "save the whole page", so a stray selection left on the page
(e.g. a double-click that selected a sidebar date) must not silently hijack the
body. When `shouldAutoSaveLocalFolderOnOpen` is true, `refreshFields` therefore
ignores the page's own `selectedHtml`; only an **explicit** "Clip selection as
new note" request (§2, via `forcedSelectedHtml`) still overrides the body.

Defensively, `content.ts`'s `getPageContent` handler also only treats a
selection as real when it is non-collapsed and carries trimmed text (mirroring
`captureSelectionSnapshot`) — a collapsed caret reports `rangeCount > 0` but
must not count as a selection.

---

## 4. Background-worker write offload (performance)

### Problem

On a **synced** vault folder (notably iCloud Drive with "Optimize Mac Storage"),
`FileSystemWritableFileStream.close()` — the atomic commit that renames the
`.crswap` swap file onto the target and waits for the file provider to confirm
durability — can block for ~20s. The file content lands on local disk quickly
(Obsidian sees it almost immediately), but the `close()` *call* doesn't return
until the OS/iCloud coordination finishes. Because the popup `await`ed that
`close()`, the popup window stayed open ~20s. This only became constant once
auto-save started running the write on *every* popup open (before, local-folder
writes were only triggered manually).

This was diagnosed with temporary timing instrumentation forwarded to the
service-worker console; the entire delay was isolated to the single `close()`
call. (See commit history around `popup.ts#getCurrentTabInfo` for a related,
separate fix: it stopped re-extracting the whole page just to read the title for
the history entry.)

### Solution

`handleClipToLocalFolder` no longer performs the write itself. Instead:

1. The popup still does `primeLocalVaultPermission` **synchronously while open**,
   so the common errors (`missing-binding`, `missing-vault`, `permission-denied`)
   are surfaced before anything is offloaded.
2. It prepares the content and sends a `saveToLocalVaultFolder` message to the
   background service worker **without awaiting completion**, then closes
   immediately (~1s).
3. `background.ts` handles `saveToLocalVaultFolder`: it loads the handle from
   IndexedDB and runs `saveToLocalVault` (with `allowPermissionPrompt: false`).
   The slow `close()` happens here, in the persistent worker, where nothing the
   user sees is waiting on it. On success it records the stat/history entry; on
   failure it stores `local_vault_last_error` in `storage.local`.

Why keep awaiting `close()` in the worker at all, since the file appears
instantly? Two reasons: (a) abandoning `close()` risks a half-committed write or
a stray `.crswap`; awaiting it makes completion deterministic instead of relying
on popup-teardown behavior; (b) the worker needs the result to record history
accurately and to report failures.

Error surfacing: on the next popup open, `surfacePendingLocalVaultError()` reads
and clears `local_vault_last_error`, shows the matching inline notice, and
**skips that open's auto-save** so a persistently failing write doesn't retry
silently in a loop. A successful background write clears the stored error.

### Trade-off

Rare failures that occur *after* the permission/binding checks (e.g. disk full,
an OS-rejected filename that even the fallback can't satisfy) are reported on the
*next* popup open rather than instantly, because the triggering popup has already
closed. This is an accepted trade-off for making the popup responsive.

---

## 5. X/Twitter post extractor

### Problem

X serves (at least) **three different web front-ends** for a tweet, chosen by
session/rollout (observed: logged-out → new, logged-in → classic — not
guaranteed):

1. **Classic** React SPA — `article[data-testid="tweet"]`,
   `[data-testid="tweetText"]`, `[data-testid="User-Name"]`, `css-*` classes.
   Line breaks are real `\n` inside `<span>`s (no `<br>`/`<p>`).
2. **New** lightweight Tailwind page — `article[data-tweet-id]`,
   `white-space: pre-wrap` text nodes, **no `data-testid` at all**. Line breaks
   are real `\n` made visible only by the pre-wrap CSS.
3. **Redesign (Nov 2026)** — bare `<article>`s in a `<ul>` of `<li>`s, with
   neither `data-testid` nor `data-tweet-id`; a post is identified by its own
   `/<handle>/status/<id>` links. Logged in, the **focal post has no bare
   permalink** — only `/status/<id>/history`, `/analytics`, `/quotes` — and the
   list ends in a "Discover more" `<li>` holding its `<h2>` *and* unrelated posts.

`defuddle` ships a `TwitterExtractor` that only understands markup (1). On markup
(2) its `canExtract()` returns false; and on markup (1) it sometimes still does
not run in this extension's pipeline. Whenever no site-specific extractor runs,
defuddle falls back to its **generic reader**, which (a) scrapes surrounding UI
chrome (`View quotes`, `Post your reply`, engagement counts) and (b) collapses
the tweet's `\n` line breaks — insignificant to HTML flow, significant only via
CSS the Markdown step never sees — into a single dense, unreadable paragraph.

### Solution — `utils/x-post-extractor.ts`

A fork-local extractor that reads **all three** markups and mirrors defuddle's
`TwitterExtractor` output:

- `extractXPost(doc, url)` returns an override `{ content, title, author, site,
  description, published?, extractedContent }` or `null`. It picks the markup
  (`article[data-tweet-id]` → new path, else `article[data-testid="tweet"]` →
  classic path, else `collectRedesign`), splits the tweet text on `\n` into `<p>` paragraphs (**the core
  fix**), keeps emoji `<img alt>` as inline text, upgrades media images to
  `&name=large`, and classifies self-replies by the main author as an appended
  thread (`<hr>`-separated) with other authors' replies in a `## Replies`
  blockquote section.
- `isXStatusUrl(url)` / `isNewXPostPage(doc, url)` are helpers for gating/tests.

Since defuddle 0.19 its `TwitterExtractor` also reads markup (3), but only finds
posts by a bare permalink, so on the logged-in page it drops the focal post,
promotes the first reply to "the post", and appends the "Discover more" posts as
comments. `extractXPost` parses (3) too (`collectRedesign`): it picks the focal
post by the URL's status id from *any* of its status links, skips ads (no status
link), and stops at the first heading `<li>` after the focal post.

`content.ts`'s `getPageContent` handler runs `extractXPost` on X status URLs and
uses it when `shouldOverrideDefuddle` says so: **defuddle produced no
`extractorType`** (it fell back to the generic reader), **or defuddle's
`tweetAuthor` differs from the focal post's author** (it anchored on a reply). It
then overrides `defuddled.content/title/author/site/description/
published/variables`; a defuddle extraction of the right post is never
clobbered. All other metadata
(favicon, image, schemaOrgData, wordCount) stays from defuddle, and a try/catch
falls back to defuddle's output on any error.

### Whole conversations — `utils/x-conversation-sweep.ts`

X mounts only the posts near the viewport (classic markup) and cuts long posts
short behind an in-place "Show more" button (classic and redesign), so one read of
the page gives the first few posts of a thread, truncated, and few or no replies.
Before extracting, `getPageContent` calls `sweepXConversation(document)`, which:

- scrolls from the top, clicks "Show more" (never inside a quoted post, where it
  would navigate away), and restores the scroll position afterwards;
- copies each conversation item once, in order, into a detached document **with
  X's own markup**, keeping the separator cells that mark where a reply chain ends
  and leaving out ads (no permalink) and "Discover more". defuddle and
  `extractXPost` then read that copy exactly as they read a live page, under the
  same `shouldOverrideDefuddle` gate, so link cards and reply nesting survive;
- stops collecting replies after 8 s, but always finishes the author's own thread
  (30 s hard limit). If it stopped early, the note ends with a line saying so.

Calls for the same URL share one sweep for 60 s, because the popup can request the
page several times. The sweep is skipped for selection clips, X Articles and the
`article[data-tweet-id]` markup. Replies behind "Show replies" are not opened. The
"copy Markdown" and "save Markdown file" actions do not sweep.

This is **not** browser-gated — it helps X clips on Chrome, Firefox, and Safari.
Because defuddle's `ExtractorRegistry` is not exported from the package's public
entry points, the override lives in the extension rather than being registered as
a defuddle extractor.

## 6. ChatGPT conversation extractor

### Problem

defuddle's `ChatGPTExtractor` (still true in defuddle 0.19.4) only matches the
old markup: `article[data-testid^="conversation-turn-"]` turns holding
`[data-message-author-role]` messages. ChatGPT's current web app (observed
2026-10) has neither:

- turns are `[data-turn-key]` blocks;
- each message is a `[data-content-search-unit-key="fallback-turn-N:i:<role>"]`
  unit, with a localized sr-only heading ("You said:" sits *beside* the user
  unit; "ChatGPT said:" is `h4[data-conversation-role]` inside the assistant one);
- the assistant body is `[data-markdown-text-style="assistant-message"]`, in one
  of two shapes: **classic Markdown** (semantic tags, sources as
  `a[data-testid="chatgpt-citation"]` pills) or a **generative-UI layout**
  (`data-d-component="title|text|list|table|box|grid|badge|…"`, with bold/italic
  carried by `data-d-default-strong`, `data-d-weight`, `data-d-font-style`, and
  sources as href-less favicon badges).

With no extractor matching, defuddle's generic reader kept the user prompt but
dropped the **entire assistant answer** on generative-UI pages (19 words for a
~600-word answer): partial-selector and hidden-element removal strip it, and the
retry passes don't recover it (the `removePartialSelectors: false` retry returned
24 words, although the same option on a fresh document returns ~610).

### Solution — `utils/chatgpt-conversation-extractor.ts`

`extractChatGPTConversation(doc, url)` walks the top-level units in document
order, clones each message body, and cleans the clone: removes buttons, SVGs,
`[hidden]`/sr-only nodes and the "ChatGPT can make mistakes" footer; turns
citation pills and source badges into footnotes (deduplicated by URL,
`utm_source=chatgpt.com` stripped); converts the generative-UI emphasis
attributes into `<strong>`/`<em>` and captions into italic paragraphs; keeps user
prompt line breaks as `<br>`; and strips all styling attributes. The output
mirrors defuddle's `ConversationExtractor` HTML (bold author header per message,
`<hr>` between messages, footnotes section).

Unlike `ConversationExtractor` it does **not** re-run defuddle over the
assembled HTML: that pass's heuristics drop the assistant header and the
answer's leading `<h1>`.

`content.ts` applies it with the same gate as the X override — **only when
defuddle produced no `extractorType`** on a `chatgpt.com/c/…`, `/g/…/c/…` or
`/share/…` URL — and overrides `content/title/site/description/wordCount/
variables` (`{{messageCount}}`). It returns `null` (keeping defuddle's output)
when the page has no units or no assistant message yet.

Like the X extractor this is not browser-gated.

Known limits: the units must be in the DOM (they were for every conversation
checked, up to 5 turns; a virtualized very long thread may not render every
turn); generative-UI badges only expose the source's site, not the exact page,
so their footnotes link to the site origin; chart-like rows (label + value)
come out as separate lines.

## 7. Claude conversation extractor

### Problem

defuddle's `ClaudeExtractor` (in defuddle 0.19.13) has three failure modes on
Claude's current CDS (Claude Design System) web UI (`claude.ai/chat/…`,
`claude.ai/share/…`):

1. **Drops every assistant reply**: `ClaudeExtractor` queries
   `div[data-testid="user-message"], div[data-testid="assistant-message"], div.font-claude-response`,
   so `canExtract()` returns `true` (`extractorType = 'claude'`), but its
   message loop skips any element with `data-testid` other than `user-message`.
   Since Claude's current UI uses `div[data-testid="assistant-message"]` without
   `.font-claude-response`, every assistant message is silently dropped (leaving
   only user prompts, or an empty note when scrolled past them).
2. **Drops post-tool-use prose blocks**: when Claude runs web search or
   thinking tools, a single assistant turn contains multiple
   `[data-reply-words="true"]` / `.standard-markdown` blocks separated by
   `[data-testid="TurnStatus"]` bars. A singular `querySelector('.standard-markdown')`
   only captures the short lead-in before the first tool call.
3. **Virtualized off-screen turns**: Claude's `[data-rocksteady-sizer]`
   transcript list unmounts off-screen turns into empty `<div class="shell-turn">`
   placeholders. Opening a chat auto-scrolls to the bottom, so even on a
   2-message conversation row 0 (the user prompt) can be unmounted at clip time.

### Solution — `utils/claude-conversation-extractor.ts`

- `extractClaudeConversationAsync(doc, url)` detects unmounted `.shell-turn`
  placeholders (or fewer mounted `[data-testid="transcript-row"]` elements than
  `data-message-count` / `aria-setsize`) and sweeps `[data-autoscroll-container]`
  in viewport-sized steps (restoring `scrollTop` in `finally`, capped at 2.5s),
  harvesting each turn by `data-index` before scrolling away. When all turns are
  already mounted, no scrolling occurs.
- Collects all top-level `[data-reply-words="true"]` (falling back to
  `.standard-markdown` / `.progressive-markdown` and legacy
  `.font-claude-response`) per assistant turn, stripping `[data-testid="TurnStatus"]`,
  `[data-testid="message-actions"]`, `[data-testid="paper-finch-chip"]`,
  `[data-cds="Icon"]` private-use glyphs, buttons, and sr-only nodes.
- Converts inline `[data-citations]` source pills into deduplicated Markdown
  footnotes, resolving full titles from hidden `aria-describedby` elements
  before stripping `[hidden]` nodes. Converts KaTeX math to `<math data-latex>`
  and strips code-block copy toolbars.
- `content.ts` runs it on `claude.ai/chat/…` and `claude.ai/share/…` and applies
  it whenever `shouldOverrideClaudeDefuddle` sees that defuddle fell back to
  generic, returned fewer messages or empty/truncated content, or left raw
  citation pills inline. Not browser-gated.

## 8. Google Gemini conversation extractor

### Problem

defuddle's `GeminiExtractor` (in defuddle 0.19.13) has four defects on Gemini's
current web UI (`gemini.google.com/app/…`, `/u/<n>/app/…`, `/share/…`, `/gem/…`):

1. **Wrong title (`Agent`)**: `document.title` is `"<Conversation Title> - Google Gemini"`.
   `GeminiExtractor#getTitle()` rejects `document.title` whenever it contains
   `"Gemini"` and falls back to `document.querySelector('.title-text')`, which
   matches the first sidebar nav button (`"Agent"`).
2. **Duplicated screen-reader prompt**: `.query-text` now embeds
   `<h5 class="cdk-visually-hidden screen-reader-user-query-label">You said …</h5>`,
   which defuddle copies verbatim above the actual prompt.
3. **Inline source-chip UI chrome and dropped video cards**: href-less
   `.source-inline-chip-container` buttons render as dangling indented lines
   (`Emergent+ 1`, `NVlabs`) inside lists, while embedded YouTube
   `.base-video-card` carousels are dropped.
4. **URL coverage**: defuddle's registry only matches `/app/…`, missing
   `/u/<n>/app/…` and `/share/…`.

### Solution — `utils/gemini-conversation-extractor.ts`

- `extractGeminiTitle(doc)` strips invisible bidi/zero-width marks and the
  trailing ` - Google Gemini` / ` - Gemini` suffix from `document.title`, then
  checks only scoped active-conversation / immersive-panel selectors (such as
  `conversations-list a[aria-current="page"] .title-text` — never bare
  `.title-text`), falling back to `'Google Gemini'` when the session has no
  title yet.
- Removes `.cdk-visually-hidden` / `.screen-reader-user-query-label` from user
  prompts and removes `.source-inline-chip-container`, `sources-carousel-inline`,
  `source-footnote`, `.hide-from-message-actions`, buttons, and icon elements
  from assistant replies.
- Preserves LaTeX math (`.math-inline[data-math]` / `.math-block[data-math]` →
  `<math data-latex>`), tables, code blocks, and `browse-item` footnotes, and
  converts `.base-video-card` YouTube thumbnails (`i.ytimg.com/vi/<id>/…`) into
  clickable Markdown links.
- Shared DOM/HTML/footnote/math helpers live in
  `utils/conversation-extractor-utils.ts`. `content.ts` applies the override on
  Gemini conversation URLs whenever turns are extracted. Not browser-gated.

## Files added by the fork

```
src/utils/local-vault-storage.ts      IndexedDB handle storage + permission helpers
src/utils/local-vault-writer.ts       saveToLocalVault + filename/merge logic
src/utils/title-normalizer.ts         filename title normalization
src/utils/x-post-extractor.ts         X/Twitter new-markup extractor (+ .test.ts)
src/utils/x-conversation-sweep.ts     X scroll-and-expand sweep (+ .test.ts)
src/utils/chatgpt-conversation-extractor.ts  ChatGPT 2026-markup extractor (+ .test.ts)
src/utils/conversation-extractor-utils.ts    Shared HTML/footnote/math helpers for conversation extractors
src/utils/claude-conversation-extractor.ts   Claude CDS + virtualized-turn extractor (+ .test.ts)
src/utils/gemini-conversation-extractor.ts   Google Gemini conversation extractor (+ .test.ts)
src/types/file-system-access.d.ts     ambient types for the File System Access API
src/utils/local-vault-writer.test.ts  writer unit tests
src/utils/storage-utils.test.ts       settings/stat tests
src/utils/title-normalizer.test.ts    normalizer unit tests
docs/design/fork-additions.md         this document
```

Notably touched upstream files: `core/popup.ts` (save flow, auto-save, selection
clip, permission priming), `background.ts` (context menu, selection snapshot
cache, `saveToLocalVaultFolder` offload), `managers/general-settings.ts` (bind /
reconnect / clear folder UI), `content.ts` (X, ChatGPT, Claude, and Gemini extractor overrides),
`types/types.ts`, and the locale catalogs.

## Browser support

All of the above is **Chrome-only**, gated by `isChromeLocalVaultWriteSupported()`.
On other browsers the new save behavior is unavailable and the clipper falls back
to upstream behavior. Daily-note templates always use the Obsidian URI, even on
Chrome.
