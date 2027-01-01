<p align="center">
  <a href="https://github.com/norepfy/pi-buff"><img src="assets/pi-browse.svg" width="96" height="96" alt="pi-browse"></a>
</p>

<h1 align="center">pi-browse</h1>

<p align="center">
  <a href="README.zh.md">简体中文</a> · <a href="https://github.com/norepfy/pi-buff">pi-buff</a>
</p>

Let [Pi](https://pi.dev/) work directly inside your signed-in Chrome—continue open forms or open background tabs, without closing your browser when Pi exits.

Ask in plain language:

- "Summarize the SQLite article currently open in Chrome."
- "Find expense report #184, change the department to Operations, leave every other field alone, and don't submit yet."
- "I just clicked submit and nothing happened. Check the page message and network requests without clicking again."

## One-time setup

Requires Linux, macOS, or Windows, Node.js 22.19+, Chrome 120+, and Pi.

> **Before installing:** Once enabled, other processes running as the same OS user can read and write ordinary tabs in this Chrome profile without per-action prompts. Page contents and form values may be sent to your model provider and stored in the session. Use only in trusted environments.

1. Install the Pi extension:

   ```sh
   pi install npm:pi-buff-browse
   ```

   Or from Git: `pi install git:github.com/norepfy/pi-browse`. Use one source (`pibuff` uses Git); before switching, run `pi remove <old-source>` in its original scope.

2. Run `/reload` in Pi, then `/setup-browse`. It prepares native files and prints the Chrome extension directory. If it reports "Chrome 已连接" (Chrome connected), you are done.

3. Open `chrome://extensions`, enable **Developer mode** (top right), click **Load unpacked**, and select the directory from step 2 (default: `~/.local/share/pi-browse/chrome/` on Linux/macOS, `%LOCALAPPDATA%\pi-browse\chrome\` on Windows—not the project directory).

4. Check the Pi footer: `💡 Chrome` means connected, `🔌 Chrome` means disconnected (updates automatically on reconnect). If it stays disconnected, run `/setup-browse` to diagnose.

## Good to know

- Keep Developer mode enabled and turn on Pi Browse in **only one** Chrome profile. Chrome may show a debugging banner during screenshots or inspection.
- Browse compares the full URL currently open or loading, including the query string and fragment. A redirect can change the URL. Ask for a separate tab when you need a clean copy.
- Work tabs stay open unless you ask Pi to close one. You can name an existing tab by title or URL. If several match, specify which one. Browse rechecks the inspected page and refuses to close it if it detects a possible draft or embedded page.
- If you take over a tab Browse is using (activating, highlighting, moving, detaching, pinning, grouping, or splitting it), Browse immediately stops operating on its existing handle and retires background ownership. Re-inspect it through `tabs` and `see` if you want Pi to continue working on it as a regular tab.
- Browse won't reload a discarded tab or a failed page. You can wake the original tab in Chrome or ask for a new one. Stopping a slow load doesn't prevent you from continuing a usable draft.
- Background request failures appear in `net` without locking the tab. Check the outcome before repeating an action on the same control; nearby request failures are evidence, not proof of what happened. Visible verification controls are reported without blocking unrelated actions. Main-document HTTP 403/429 responses still stop edits.
- Put files to upload in `~/.local/share/pi-browse/uploads/` (`%LOCALAPPDATA%\pi-browse\uploads\` on Windows) and give Pi the filename. Regular files only, up to 700 KiB (no symlinks).
- No receipt after submit? Inspect the page first instead of clicking again. Handle CAPTCHAs and rate limits manually.

## Optional Platform grants reader

Browsing works without Codex. For automatic API balance checks, enable [pi-codex](https://github.com/norepfy/pi-codex) in the same Pi session and opt in with `/codex credits` → `Connect Chrome`. Browse uses a private inactive tab, verifies the selected organization before opening billing, and reads only the rendered grants table. It never switches organizations or requests login. The temporary tab may briefly appear in the tab strip. Browse closes it after the check, including on failure, only if it still belongs to Browse. If the tab comes to the foreground, Browse leaves it to you. The same check can start over once in a new background tab, verifying the organization again without switching away from your page. An unexpected background navigation or failed close alone never triggers a replacement. If ownership is uncertain, the current extension worker waits for that tab to close or come to the foreground before starting another check.

**Extension contract:** On `pi.events` channel `openai:platform-grants:v2`, the entire payload is an `offer` callback. Providers synchronously call `offer(read)` without doing any work. After dispatch, the caller may invoke exactly one uniquely offered, session-bound reader once: `read(expectedOrg, signal: AbortSignal) → Promise<{org: string, tables: string[][][]}>`. Aborting the signal withdraws this request. When the last caller leaves, the reader stops before any further navigation or replacement and cleans up only its own temporary tab. The organization and table travel only on that call, never on the bus. No account, credentials, URL, script or tab handle is needed. Readers can reject with an error whose `code` is `offline`, `profiles`, `sign-in` or `organization`; callers should not display raw errors. This is not a model tool or a security boundary between installed extensions.

<details>
<summary>Update & uninstall</summary>

Find the `pi-browse` install directory with `pi list` and run the `node` commands below from there.

**Update:** Run `pi update npm:pi-buff-browse` (or `pi update git:github.com/norepfy/pi-browse` for Git), then `/reload` or restart Pi. An interactive session syncs the installed extension automatically on its first Chrome connection (skips reload if versions match; retries later if busy). Older projects do not downgrade a newer version.

If an update is unconfirmed, inspect versions with `node native/install.mjs --status`. After verifying permissions and active browser tasks, run `node native/install.mjs` and `node native/install.mjs --reload` manually.

**Uninstall:** Remove Pi Browse in `chrome://extensions` first, then run:

```sh
node native/install.mjs --uninstall
pi remove npm:pi-buff-browse
```

For Git installs, replace the second line with `pi remove git:github.com/norepfy/pi-browse`. Files in `uploads/` are kept.

</details>

<details>
<summary>Custom Chrome data directory</summary>

- **Windows:** The Chrome native-messaging registry entry is shared across all profiles for the same OS user. Fresh installs support only the default directory; use a separate Windows user for isolation. The installer will not overwrite an entry pointing elsewhere.
- **Linux/macOS:** Set the same `PI_BROWSE_USER_DATA_DIR` (pointing to Chrome's `--user-data-dir`, not the `Default` subfolder) when installing and running Pi. To move `~/.local/share/pi-browse`, also set `PI_BROWSE_DIR` to an absolute path alongside `PI_BROWSE_USER_DATA_DIR`.

</details>
