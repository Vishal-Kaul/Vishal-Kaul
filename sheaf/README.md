# Sheaf

Sheaf is a Chrome extension that saves the web pages you want to keep, files each one into a category, and keeps a searchable library of them. Press one shortcut on any tab: the page is saved and the tab closes.

"Sheaf" is a placeholder name and may change.

## What it does

- Press **Option / Alt + Shift + S** on any page (the first key is Option on a Mac, Alt on Windows). Sheaf saves it, files it into a category, and closes the tab.
- Click the toolbar icon to see how the page will be filed, save it with one button, or open your library.
- Your library lists every saved page, 50 per page, newest first. You can search, sort by any column, and filter by category.
- Sheaf counts how many times you come back to a page you saved.

- Optionally, **Connect Google** keeps your library in step with one Google Sheet in your own Drive, as you go: a save, an edit and a delete each reach the sheet a few seconds later. A second computer gets the same library and you can read it on your phone. See "Sync with Google" below.

## Install

1. Download this project as a zip from GitHub (green **Code** button, then **Download ZIP**) and unzip it. Or clone it with git.
2. In Chrome, go to `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked**.
5. Choose the `sheaf` folder from this project.
6. Click the puzzle-piece icon in Chrome's toolbar and pin Sheaf, so the icon stays visible.

Chrome may show a reminder about "developer mode extensions" when it starts. That is expected for extensions loaded this way. Dismiss it.

If you downloaded a release zip (`sheaf-v0.1.0.zip`), unzip it first and choose the unzipped folder in step 5.

## Using it

**The shortcut.** Option / Alt + Shift + S saves the current tab and closes it. Sheaf shows the keys the same way everywhere, so they read right on a Mac and on Windows. To change the keys, go to `chrome://extensions/shortcuts` and set a new shortcut for Sheaf.

**The icon.** Click it to see the page's name and the category it will be filed under, with one button, **Save and close**, and the shortcut keys under it. At the bottom is one line about Google: **Connect Google** if you have not connected, "Synced with Google" if you have. The icon shows when the current page is already saved.

**The library.** Open it from the icon's popup, or right-click the icon and choose **Options**. Click a page's name to open it. Hover a row to copy its link, edit it, or delete it (in a narrow window, click the row instead).

**Categories.** Every page is filed as a main category and a subcategory, for example "Product · Productivity". The main categories are Portfolio, Blog, Product, Service and Other. You can change any page's category in the library; your choice is never overwritten afterwards.

**Visit counting.** Only pages you have saved are counted, and each exact link is counted separately. Pages you have not saved are not tracked.

**Selecting several pages.** Tick the boxes like in Gmail. Shift-click to select a range. Delete them together, and use **Undo** if you change your mind.

**Smarter sorting (optional).** On computers where Chrome has its built-in AI, Sheaf can use it to file pages more accurately. It runs on your computer. If your computer cannot do this, Sheaf quietly uses its simpler built-in rules instead.

## Sync with Google (optional)

Sheaf works without this. Until you press **Connect Google**, the line at the top of the library reads "Your sites are kept on this computer only" and nothing is sent anywhere. The button is at the top of the library and at the bottom of the toolbar popup; both do the same thing.

**What Connect Google does.** Google asks you to sign in and to allow Sheaf to use files it creates. Sheaf then makes one spreadsheet in your Google Drive, called "Sheaf library", and keeps it in step with your library: one row per saved page, with Site, Link, Category, Visits and the date you saved it. The line at the top of the library then reads "Synced with Google" and how long ago, with **Open sheet** and **Disconnect** at the end of it.

**What Sheaf can see.** Only that one sheet. The permission it asks for covers files Sheaf itself created, and nothing else in your Drive: not your other sheets, documents or folders. There is no Sheaf server. Your library goes from your browser to your own Google Drive and nowhere else.

**A second computer.** Install Sheaf there and press **Connect Google** with the same Google account. It finds the sheet, brings your library in, and from then on both computers stay in step. If that computer already had saved pages, the two libraries are joined, and a short line tells you how many pages came in and how many were sent. The first time the sheet changes a library, Sheaf first keeps a copy of that library as it was, and writes a spare copy file if that is on. If pages on that computer were deleted on another one, the line reads "Sync paused · it would remove 2 of 14 sites" and nothing is removed until you press **Go ahead**; press **Disconnect** instead to keep everything as it is.

**On your phone.** Open the Google Sheets app, signed in to the same account, and open "Sheaf library". Tap a link to open it. You can change a name in the Site column or a category (written like "Product · Productivity"; "Product - Productivity" works too, and so does the main category alone), or paste a link into a new row, and your computers pick it up at their next sync. The sheet also has a hidden column and a hidden tab that Sheaf uses to keep computers in step; leave those as they are.

**Deleting.** Delete pages in the library, not in the sheet. A page you delete in the library is removed on your other computers too. A row you delete in the sheet is not treated as a delete: Sheaf puts it back at the next sync, so a slip of the finger on a phone cannot lose a saved page. The first time a sheet would remove any page from a computer, Sheaf stops and asks first. After that it asks only when a sync would remove ten or more pages and more than half of the library at once.

**When it syncs.** As you go: a few seconds after you save, edit or delete, and every 20 minutes while Chrome is open. Nothing waits for a weekly run. Delete a site in the library and its row leaves the sheet a few seconds later. Visit counts from each computer are added together, and when the same page was renamed in two places the later change is kept.

**Offline.** Saving never waits for Google. With no connection the line reads "Not synced yet · will retry", everything keeps working on this computer, and Sheaf catches up by itself when the connection is back. Google's sign-in lasts about an hour and Sheaf renews it quietly; if Google wants you to sign in again, the line reads "Google needs you to sign in again" with a **Reconnect Google** button (the toolbar popup points you to the library for it). Nothing is lost while you wait.

**Disconnect.** Sheaf forgets the Google sign-in on this computer and stops syncing. It asks nothing and deletes nothing: your library stays here, and the sheet stays in your Drive. You can connect again later, or delete the sheet yourself in Drive if you no longer want it. (If you delete the sheet while still connected, Sheaf makes a new one from your library.)

## Export, import and the spare copy

- **Export** (top right of the library) downloads your saved pages as a spare copy (JSON) or a spreadsheet (CSV, opens in Sheets or Excel).
- **Import** reads a Sheaf JSON or CSV file. It also reads a spreadsheet you made or edited yourself, as long as it has a column of links (a "Link" or "URL" heading helps; "Site", "Category" and "Visits" columns are picked up by name). Pages you already have are merged, not duplicated.
- **Spare copy file, once a week.** This is separate from the Google sync, which is live. After the first day (or your 20th saved page), and then once a week, Sheaf writes one file with your whole library (`sheaf-spare-copy-` and the date) into your Downloads folder, in a folder called `Sheaf`. It keeps the latest 4. It is a spare in case something goes wrong, and it works whether or not you connect Google. You can turn it off at the bottom of the library, where it reads "Weekly spare copy in Downloads: on".

To restore: open the library, click **Import**, and choose a spare copy file.

## Permissions, in plain words

Chrome shows a warning when you install: **"Read and change all your data on all websites"**. Two things need it. Sheaf listens for the save keys on every page, so the shortcut works straight after install even when Chrome did not assign it. It also notices when you open a page you saved, so it can count visits. The only thing it reads from a page is the title and description of a page you save. Nothing leaves your computer unless you press **Connect Google**. Until then Sheaf makes no network requests at all; after that it talks only to Google (`accounts.google.com` to sign in, `sheets.googleapis.com` and `www.googleapis.com` for your one sheet).

| Permission | Why |
| --- | --- |
| `storage`, `unlimitedStorage` | Keep your library on this computer, however big it grows |
| `tabs` | Know the address and title of the page you save, close it after saving, and count visits to saved pages |
| `activeTab`, `scripting` | Read the page you are saving (its title and description) to file it |
| Access to all websites | Hear the save keys on any page when Chrome has not assigned the shortcut |
| `alarms` | Write the weekly spare copy file, and sync every 20 minutes once you connect Google |
| `downloads` | Write the spare copy file and exports into your Downloads folder |
| `identity` | Sign in to Google when you press Connect Google, and keep that sign-in fresh afterwards. Not used unless you connect |

## Where your data lives

On this computer, in Chrome's extension storage. Nothing is uploaded unless you connect Google; then a copy also lives in the "Sheaf library" sheet in your own Google Drive. Removing the extension deletes the library on this computer (the sheet, if you have one, stays in your Drive), so use **Export** first if you want to keep it.

## For developers

No build step and no dependencies. Needs Node 22.

- Unit tests: `cd sheaf && node --test`
- Browser tests (need Playwright and Chromium installed): `cd sheaf && npm run e2e`. This includes a check that 20,000 saved pages stay fast, and a check that the release zip loads.
- The sync tests never call Google. They run against an in-memory stand-in for Drive and Sheets (`test/fake-google.js`).
- Release zip: `cd sheaf && node tools/release.mjs` writes `dist/sheaf-v<version>.zip`, without tests or tools.

## Licence

MIT. See `LICENSE`.
