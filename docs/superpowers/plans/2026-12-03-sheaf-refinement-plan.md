# Sheaf refinement plan (merged from 5 audits + 2 sync designs)

Read-only audit, 3 Dec 2026. Nothing under `/home/user/Vishal-Kaul` was changed.

## 1. Does it work today?

**On one computer: yes, with four real bugs. Across devices or for the public: not yet.**

- Unit tests 73/73 and e2e 11/11 pass (four auditors ran them independently). None of the bugs below are covered by those tests.
- Save, de-duplication, visit counting, search, tabs, sort, paging, bulk select, JSON export/import and the weekly backup all work, including at 3,000 and 20,000 records.
- There is no sync code at all. The library lives in one Chrome profile. A phone cannot see it. A new computer works only through manual Export then Import.
- The real Alt+Shift+S key press could not be exercised by anyone (headless Chromium cannot press extension shortcuts). Every save was driven through the worker test hook. A manual check on a real Chrome is still needed.

### What I checked myself as lead

| Claim | Result |
| --- | --- |
| Toolbar icon never changes (functional auditor) vs "badge empty, as designed" (flows auditor) | Functional auditor is right. I ran `chrome.action.setIcon` inside the real worker: `assets/icons/saved-16.png` fails with "Failed to fetch"; `/assets/icons/saved-16.png` succeeds. The flows auditor only saw an empty badge and assumed it was intended. |
| Bulk undo writes one record at a time | Confirmed in `library/library.js` `doUndo()`: `for (const r of back) await store.put(r)`, and `undo = null` is set before the write. |
| Fragment dropped from the URL key | Confirmed in `lib/url-key.js` `normalizeUrl()`: the hash is never read. `ref` is in the tracking list. |
| Backup keeps skipping after a cleanup | Confirmed in `background/backup.js`: `records.length > prev` skips again, so a growing library never clears the guard. |
| Shortcut path has no error handling | Confirmed: `if (command === "save-and-close") saveActive();` with no `.catch`. |
| Manifest has no `key`, `tabs` + `downloads` are required permissions, `icons` points at the idle set | Confirmed in `manifest.json`. |

### Severity disagreements, and what I decided

- **Hash-routed pages** (critical per public and data auditors, important per functional and flows): **critical.** The user is told the page is saved, the tab closes, and nothing was stored.
- **New folder = empty library** (critical per data, important per public): **must fix before public release.** Data is stranded rather than deleted, but a non-technical user cannot get it back.
- **Undo timing** (96 s vs "not done after 68 s"): same bug, different stopwatches. Both reproduced permanent loss by closing the tab.

### Findings I dropped

- **Add a "Saved" date column** — contradicts the four-column decision. Replaced by "third click on a header returns to newest first".
- **Large empty-state headline with keycaps** — contradicts "empty library shows nothing extra". Replaced by a one-line hint, as an owner decision.
- **Replace the category list with general categories / let users type new ones** — contradicts the fixed category list. Kept only the rule bug (a video is not a blog). Raised as an owner decision.
- **Confirmation dialog for large deletes** — a reliable undo is simpler and covers the same risk.
- **Save/Cancel buttons in edit mode** — two auditors proposed buttons, one proposed save-on-blur. I chose save-on-blur: no new controls, behaves like a spreadsheet cell.
- **Backups panel with Restore/Replace** — too much UI; sync becomes the safety net.

---

## 2. Must fix

Critical bugs, plus everything that blocks multi-device use or a public release.

### M1. Bulk Undo can permanently lose the library
- **Why:** 3,000 deleted records took over a minute to restore; closing the tab 0.4–1.5 s into the undo left 55–169 of 3,000. Two quick deletes then Undo restores only the second. A failed write leaves a dead Undo button.
- **Fix:** `doUndo()` restores with one `store.putMany(back)`. Keep `undo` until the write succeeds and show "Restoring…". A second delete inside the window adds to the pending undo ("2 deleted · Undo"). Restore only keys that are still absent. Debounce the `storage.onChanged` reload (about 150 ms).
- **Files:** `library/library.js`

### M2. Hash-routed pages collapse into one entry and the tab closes unsaved
- **Why:** `/#/projects/alpha` and `/#/projects/beta` get the same key; the second returns "exists" and the tab closes.
- **Fix:** keep the fragment in the key when it starts with `#/` or `#!`; keep dropping plain anchors. Remove `ref` from the tracking list. Never close a tab on "exists" unless the tab's URL normalises to the stored record's key. Add unit and e2e tests.
- **Files:** `lib/url-key.js`, `lib/save.js`, `background/service-worker.js`, `test/url-key.test.js`

### M3. The toolbar icon and badge never update
- **Why:** every `setIcon` from the worker fails (verified), so there is no "saved" tick, no visit badge, and the error "✕" never clears. This is the only confirmation a save gives.
- **Fix:** use `/assets/icons/…` (leading slash). Make badge calls independent of `setIcon`. Add an e2e assertion on `getBadgeText`.
- **Files:** `background/icon.js`, `test/e2e/`

### M4. Saving a page that is still loading hangs, then can close the wrong page
- **Why:** the save waited 6+ s with no feedback; after the tab navigated, the old URL was saved and the tab showing a different page was closed.
- **Fix:** `injectImmediately: true`, raced against about 1.5 s, falling back to `tab.title` / `tab.url`. Re-read the tab before closing and close only if its URL still matches. Add `.catch(() => icon.flashError())` on the command listener.
- **Files:** `background/service-worker.js`

### M5. The library is tied to the folder the extension was loaded from
- **Why:** the same code loaded from a second folder gets a new extension ID and shows an empty library. Google sign-in for sync also needs a fixed ID.
- **Fix:** publish through the Chrome Web Store and add the store's public `key` to `manifest.json`. Add an "Updating" section to the README. The owner's current library needs one Export then Import after the ID changes.
- **Files:** `manifest.json`, `README.md`, `tools/release.mjs`

### M6. The data model cannot sync yet
- **Why:** deletes leave no trace (a deleted page comes back from the other device), renames are never merged, every visit bumps `updatedAt` (so "latest wins" would let a visit overwrite a rename), and there is no migration step.
- **Fix:** add `deletedAt` tombstones kept 90 days, `editedAt` for name/category separate from visits, a random `deviceId`, per-device visit counts summed for display, timestamp clamping, and a `migrate()` that takes a backup first. One merge function shared by import and sync.
- **Files:** `lib/records.js`, `lib/store.js`, `lib/visits.js`, `lib/merge.js`, `lib/config.js`, new `lib/sync-merge.js`

### M7. Build cross-device sync (see section 6)
- **Files:** new `background/google.js`, `background/sheets.js`, `background/sync.js`, `lib/sheet-rows.js`; `library/library.js`, `library/library.html`, `manifest.json`

### M8. Public-release pack
- **Why:** a store listing is refused or misleading without these.
- **Fix:**
  - Privacy policy page at a stable URL; store data-use disclosures.
  - README: remove the two false statements ("save without closing it", "click a page's name to open it"); list both install warnings; correct the `downloads` justification.
  - Move `downloads` to `optional_permissions`, requested when weekly backup is turned on (measured: this removes the "Manage your downloads" warning).
  - `tabState` stores every open tab's URL; store it only when it matches a saved page so "unsaved pages are not tracked" becomes true.
  - Add `"incognito": "not_allowed"`, `minimum_chrome_version`, `homepage_url`, a fuller description.
  - Make `manifest.json` the single source of the product name.
  - Strip the `self.__sheaf` test hook from the release zip.
  - Move the extension into its own public repository with a release zip, CI and screenshots.
- **Files:** `manifest.json`, `README.md`, `background/service-worker.js`, `lib/config.js`, `tools/release.mjs`, `lib/store.js`, `background/backup.js`, new `PRIVACY.md`

### M9. The shortcut label is hard-coded
- **Why:** both hints print the literal "Alt+Shift+S". If Chrome leaves the key unassigned, or the user is on a Mac, the interface advertises a key that does nothing or reads wrongly. ChromeOS very likely reserves it (from Google's shortcut list; not reproduced).
- **Fix:** one shared function reading `chrome.commands.getAll()`, rendering ⌥⇧S on Mac, and "Set a shortcut" (opening `chrome://extensions/shortcuts`) when empty.
- **Files:** `popup/popup.html`, `popup/popup.js`, `library/library.html`, `library/library.js`, new `shared/shortcut.js`

---

## 3. Should fix

| # | Title | Fix | Files |
| --- | --- | --- | --- |
| S1 | Edit mode: clicking away neither saves nor exits | Save on blur and when the dropdown changes; Esc cancels. No new buttons. | `library/table.js`, `library/library.js` |
| S2 | CSV edited in Sheets/Excel silently loses categories, visits and dates | Map columns by header name (any case, any order, extra columns ignored, "site" accepted); sniff comma/semicolon/tab; add `https://` to bare domains; ISO dates only; report "Imported 12 · skipped 4"; "No links found in that file" when nothing matched. | `lib/merge.js`, `lib/csv.js`, `library/library.js` |
| S3 | CSV export is lossy and offered first | Add `category_source`, `last_visited_at`, `updated_at` columns; label the menu "Backup file (JSON)" and "Spreadsheet (CSV)". | `lib/csv.js`, `library/library.html` |
| S4 | Weekly backup can skip every week after a cleanup; first backup is 7 days away; success is recorded before the download finishes | Skip at most once; first backup after the first day or 20 saves; wait for the download's `complete` state before rotating; footer text "first backup in 7 days" / "Last backup failed". | `background/backup.js`, `background/service-worker.js`, `library/library.js` |
| S5 | Storage failures are silent or blame the file | Separate messages: "Couldn't save the import", "Couldn't restore — try again", "Couldn't delete". | `library/library.js` |
| S6 | Saving the only tab closes the window; pinned tabs are closed | Open a new tab first when it is the last tab; save pinned tabs without closing them. | `background/service-worker.js` |
| S7 | No way back to newest-first after sorting | Third click on a header clears the sort; show the saved date in the row's hover title. | `library/library.js`, `library/table.js` |
| S8 | A search with no results is a blank table | One plain line: "No saved sites match "…"". Esc clears the search. | `library/library.js`, `library/library.css` |
| S9 | Same page saved from different links becomes duplicates | Extend the tracking list (`srsltid`, `msclkid`, `gbraid`, `wbraid`, `_ga`, `usp`, …); strip `m.`/`mobile.`; map `youtu.be`; drop YouTube `t`/`list`/`index`. Ship with the key migration from M6. | `lib/url-key.js`, `lib/store.js` |
| S10 | Rule bugs in filing | A video page must not file as Blog; PDFs named from the last path segment; cap names at 200 characters on save. | `lib/categorize.js`, `lib/save.js` |
| S11 | Accessibility gaps | `aria-sort` on the sorted header; Import/Export as real buttons with `aria-expanded`; remove the duplicate tab stop per row; complete or drop the tab roles. | `library/library.html`, `library/table.js`, `library/library.js` |
| S12 | Non-English and right-to-left titles | `dir="auto"` on the name cell and popup title; decoded paths in the Link column; accent-insensitive search; locale-aware backup date. | `library/table.js`, `lib/url-key.js`, `lib/query.js`, `library/library.js`, `popup/popup.html` |

---

## 4. Visual fixes

All measured by the visual auditor at 2x in headless Chromium on Linux; Mac rendering was not seen.

| # | Defect | Fix (selectors) | Files |
| --- | --- | --- | --- |
| V1 | Sideways scroll below 1100 px; phone width unusable | Remove `body { min-width: 1100px }`. `@media (max-width:1100px)`: `#topbar, main { padding-inline: 20px }`, `.hint { display: none }`, `.search { flex: 1; width: auto }`. `@media (max-width:720px)`: wrap `#topbar`, stack `#tabrow`, `#tabs { overflow-x: auto }`, `.row` to `44px minmax(0,1fr) auto` with Link under Site. `@media (hover:none)`: show row actions by tap. | `library/library.css`, `library/table.js` |
| V2 | Export menu shifts the top bar 76 px and puts JSON under the pointer | `#export-wrap { position: relative }`; `#export-menu { position: absolute; top: calc(100% + 8px); right: 0; flex-direction: column; padding: 4px; background: var(--color-white); border: 1px solid var(--color-rule-strong); border-radius: 10px; box-shadow: 0 8px 24px rgba(28,27,24,.14) }`; `#export-menu button { height: 32px; padding: 0 10px; border-radius: 6px }`. Close on outside click and Esc. | `library/library.css`, `library/library.js` |
| V3 | Edit mode: native select arrow; text jumps 9 px | `.row input.edit-name, .row select.edit-cat { margin-left: -9px; width: calc(100% + 9px) }`; `.row select.edit-cat { appearance: none; padding-right: 28px; background: … chevron SVG … right 10px center }`; accent focus ring on both. | `library/library.css` |
| V4 | Tabs shift up to 12 px when the active tab changes | Give every `.tab .count` the pill box (`height: 18px; padding: 0 6px; border-radius: 999px; font: 500 11px/14px "DM Mono"`); colour only on `.tab.active .count`; reserve the bold label width with a hidden `::after` on `.tab .label`. | `library/library.css`, `library/library.js` |
| V5 | Pager, header and search scroll away on a 50-row page | `#topbar { position: sticky; top: 0; z-index: 20; background: var(--color-paper) }`; `.row.head { position: sticky; top: 64px; z-index: 5 }`; `#table { overflow: clip }`; second range + arrows in `#settings`. | `library/library.css`, `library/library.html`, `library/library.js` |
| V6 | Toolbar icons: done badge clipped, 16 px blurry, idle/store icon has no vermilion | Regenerate: 16 px on whole pixels; done badge fully inside the canvas with a 1 px sheet ring; light keyline for dark toolbars; new `brand-16/32/48/128` with the vermilion cell and padding for manifest `icons`. | `assets/icons/*.png`, `tools/`, `manifest.json` |
| V7 | "Link" and "Visits" headers render in DM Mono | `.head .hcell { font: 500 12px/16px "Instrument Sans", system-ui, sans-serif }` | `library/library.css` |
| V8 | Pager arrows are 5 px wide and 2.23:1 when disabled | `.pager button { width: 28px; height: 28px; border-radius: 6px; display: grid; place-items: center; font-size: 18px }` with a hover background. | `library/library.css` |
| V9 | Link nudges 0.75 px on hover; ↗ clipped on long URLs | `.c-link { display: flex; align-items: center; gap: 6px }`; `.c-link a { min-width: 0 }`; `.c-link::after { content: "↗"; visibility: hidden }`; `.c-link:has(a:hover)::after { visibility: visible }`. Delete `.c-link a:hover::after` and `.c-link-wrap`. | `library/library.css` |
| V10 | Table top-left corner is square when a tab other than All is active | `#table { border-radius: 8px }`; `main:has(.tab.active:first-child) #table { border-top-left-radius: 0 }` | `library/library.css` |
| V11 | Active tab and header row are different tones at the join | `.tab.active { background: var(--color-header) }` | `library/library.css` |
| V12 | Search box has no accent focus ring | `.search:focus-within { border-color: var(--color-accent); box-shadow: 0 0 0 1px var(--color-accent) }` | `library/library.css` |
| V13 | Focus rings clipped on tabs, boxy on links | `.tab:focus-visible { outline-offset: -2px }`; `.c-link a:focus-visible, .toplink:focus-visible, #notice button:focus-visible, .bulk button:focus-visible { border-radius: 4px; outline-offset: 3px }` | `library/library.css` |
| V14 | Checkbox border 2.04:1; 16 px hit area | `.cb { border-color: #8A857A; position: relative }`; `.cb::before { content: ""; position: absolute; inset: -10px }` | `library/library.css` |
| V15 | Category blinks out on hover even when the pill does not cover it | Hide only `.c-visits` on hover/focus-within; hide `.c-cat` only under `@media (max-width: 1320px)`. | `library/library.css` |
| V16 | "Deleted · Undo" reads as one word; row lifts 1 px (derived) | `#tabright { height: 32px }`; underline `#notice button, #ai-prompt button`; replace " · " with a spaced separator span. | `library/library.css`, `library/library.js` |
| V17 | AI prompt sentence crowds the tab row (collision below ~1250 px is by arithmetic) | Move `#ai-prompt` into the `#settings` footer, or shorten to "Smarter sorting available · Turn on". | `library/library.html`, `library/library.css` |
| V18 | "Weekly backup: on" reads as a caption | `#settings { margin-top: 16px; display: flex; gap: 8px; font: 400 12px/16px "Instrument Sans", system-ui, sans-serif }`; underline `#backup-toggle`; `role="switch"`. | `library/library.css`, `library/library.js` |
| V19 | Popup has no wordmark; unsaveable message in mono with a straight apostrophe | Header with the 16 px logo and `.wordmark { font: 400 20px/24px "Instrument Serif" }`; `#meta.plain` in Instrument Sans; remove `body { border-radius }`. | `popup/popup.html`, `popup/popup.css`, `popup/popup.js` |
| V20 | Category separator cramped ("Portfolio·Designer") | Two spans with `.c-cat .sub::before { content: "·"; margin: 0 6px; color: var(--color-ink-4) }` | `library/table.js`, `library/library.css` |
| V21 | Top-bar shortcut is plain text; Import/Export have 18 px targets | Render the shortcut as `<kbd>` keycaps (shared `.kbd`); `.toplink { height: 32px; padding: 0 10px; border-radius: 8px }` with a hover background. | `library/library.html`, `library/library.css` |
| V22 | Beige hairline between selected rows; no hover on a selected row | `.row.selected { border-bottom-color: #EBCDC5 }`; `.row.body.selected:hover { background: #F2D5CE }` | `library/library.css` |
| V23 | Empty library shows a vermilion "0" pill and "0 of 0" | Hide `#range` and `.pager` when the total is 0; plain style for a zero count. | `library/library.js`, `library/library.css` |

---

## 5. Later

- Dark mode token set.
- Import Chrome's `bookmarks.html`.
- Popup: "Last saved · Reopen · Remove"; show the category on a saved page.
- Full localisation; multilingual filing rules.
- Compact JSON export and a higher import cap (current cap is reached near 38,000 pages).
- Separate storage keys for settings and backup bookkeeping (rare overwrite race).
- Route all library writes through the service worker's queue.
- Designed mobile web page (after the Sheet has been lived with).
- Sign-in for Edge and Brave.
- Make the site name itself a link.

---

## 6. Sync decision

### Recommended: Google Sheet as the visible store, local-first, with the second designer's safety rules

Each computer keeps working from its own local copy exactly as today. One optional button, "Connect Google", creates one spreadsheet named after the product in the user's own Google Drive and keeps it in step. The Sheet is the backup, the new-MacBook restore source, and the phone view.

Taken from design A (Sheets-first):
- One scope only, `drive.file` (non-sensitive: the extension can touch only the file it created).
- One OAuth client, shipped in the manifest; strangers never see Google Cloud.
- Rows identified by the normalised link, never by row number, so the user can sort and filter freely.
- One cheap Drive version check per cycle, so most cycles make no Sheets calls.

Taken from design B (hidden Drive file), as safety rules:
- **A row missing from the Sheet is never a delete.** Deletes travel only through tombstones written by the extension. Design A's "delete a row = delete everywhere" is dropped for v1.
- An empty or missing Sheet means "upload mine", never "delete everything".
- An automatic local backup file before the first merge on each device.
- `editedAt` separate from visits; timestamps clamped; pause and ask if a merge would remove more than half the library.
- Tombstones kept 90 days.

My own resolution where they disagreed:
- **Visit counts:** A adds them using a local snapshot; B takes the higher number and accepts under-counting. I recommend per-device counts in a hidden column, summed for display: exact, and no snapshot needed.
- **Hand edits to Name/Category in the Sheet:** accepted when the hidden stamp is unchanged but the value differs; stamped when first seen.

### Why not the hidden Drive file + phone web page

- The owner asked for a Sheet and for the phone to work. Design B gives the phone nothing until a separate web app is built.
- That web app rests on the least certain claim in either design: whether a second OAuth client can see files the extension created.
- A browser-only page gets one-hour Google tokens with no silent renewal.
- The data is invisible to the user; a Sheet they can open builds trust and is a restore source they can see.
- B's real objection to a Sheet (users sorting, editing, deleting rows) is answered by link-based identity and the "missing row is not a delete" rule.

What B gets right and I kept as a caveat: a spreadsheet on a phone is not "visually perfect". It is a working phone view on day one, and a designed mobile page stays on the Later list.

### What the user sees

- **First computer:** a quiet line "Only on this computer · Connect Google". One click, Google's own consent sheet, then "Synced just now · Open sheet". Saving stays instant; the Sheet catches up in about a minute.
- **Phone:** open the Google Sheets app with the same account. Name frozen on the left, link tappable, category filter built in. A link pasted into a new row is adopted on the next sync.
- **New MacBook:** install, click Connect Google, "Bringing back 1,204 pages…". Two clicks.
- **Offline or Google down:** everything works locally; the line reads "Offline · will sync later".

### What public users see

No account needed to use the product. Sync is opt-in through the same one button. Their Sheet lives in their own Drive; the owner never receives or can read anything. In Edge and Brave v1 should say "Sync works in Google Chrome for now" rather than fail.

### What the owner must do (one time)

1. Decide the final product name.
2. Register a Chrome Web Store developer account (one-time fee, reported US$5) and upload a draft to get the permanent ID and public key.
3. Create one free Google Cloud project; enable the Sheets and Drive APIs; no billing account.
4. Configure the consent screen with the single `drive.file` scope; create a "Chrome Extension" OAuth client with the store ID.
5. Publish a homepage and privacy policy.
6. Switch the Google app to "In production" and submit brand verification before sharing publicly.

### Build order

0. **Spike first (half a day, throwaway):** prove the unverified claims below with the owner's account on two Chrome profiles. Stop and redesign if the first two fail.
1. Data model (M6) with migration and tests.
2. `lib/sheet-rows.js` and `lib/sync-merge.js`, pure and fully tested.
3. `background/google.js`, `background/sheets.js` against a fake fetch.
4. `background/sync.js` in the existing serial queue, alarm-driven.
5. Library UI: one status line with Connect / Open sheet / Sync now / Disconnect.
6. Sheet presentation: frozen header, category dropdown, paper/ink header colours.
7. Two-profile e2e against a fake Google.
8. Docs, privacy policy, owner setup, store listing.

### Claims that must be checked before building

Nobody ran a single Google API call; all of this is from documentation or memory.

1. A `drive.file`-only token can call every Sheets method needed (`spreadsheets.batchUpdate`, `values.batchGet`) on a sheet the extension created. Docs confirm only create, `values.get`, `values.batchUpdate`.
2. The same extension client on a second computer can find that sheet through Drive `files.list` with `appProperties`.
3. Whether a second OAuth client (a future phone web page) can see the file. The designers disagree on the likely answer.
4. `getAuthToken` in Edge and Brave, and in a Chrome profile not signed in to Chrome.
5. Whether the Web Store accepts an upload whose manifest contains `key`.
6. Whether requesting the Google host permission as optional keeps the install prompt unchanged (measured only as a required permission: adds a third warning).
7. Whether Google accepts a `github.io` address for brand verification, and that verification is free.
8. Sheets quota of 300 requests/min shared by every user of the project, and the reported 2026–27 Workspace API paid tiers.
9. Drive quota model: the designers cite two different pages (12,000 queries/min vs quota units with planned charges).
10. Sheet cell limit: 10 million or 20 million. Does not change the design.
11. Whether a link written through the API is tappable in the Sheets phone app.
12. Whether regular Chrome on Android/iOS runs extensions. All reports say no; only an experimental Android build does.

---

## 7. Decisions only the owner can make

1. **Is a Google Sheet an acceptable phone view for the first version?** Recommended: yes. Look at a 200-row sample Sheet on your phone before the build starts; a designed mobile page can follow.
2. **Will you become the named publisher?** (Web Store account, one Google Cloud project, a homepage and privacy policy, final name.) Recommended: yes — there is no other way for strangers to get one-click install or sync. Choose the name first.
3. **May the empty library show one line of plain text, and may the library open once after install?** Recommended: yes. One line ("Press ⌥⇧S on any page to save it here"), no card, gone after the first save.
4. **Keep the designer category list for the public release?** Recommended: keep it for v1, say "built for designers" in the listing, and fix only the wrong rules.
5. **Keep visit counting on at install, with Chrome's "Read your browsing history" warning?** Recommended: keep it (Visits is one of your four columns) and explain it in one sentence; remove the downloads warning by making weekly backup opt-in.
