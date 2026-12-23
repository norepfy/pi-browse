# pi-browse

[简体中文](README.zh.md)

Let [Pi](https://pi.dev/) work directly in your signed-in Chrome browser. It can continue filling a form you already have open or open new tabs in the background to look things up. Closing Pi does not close your browser tabs.

Just tell Pi what you want to do, for example:

- "Summarize the SQLite article currently open in Chrome."
- "Find expense report #184, change the department to Operations, leave every other field alone, and don't submit yet."
- "I just clicked submit and nothing happened. Check the page message and network requests without clicking again."

## One-time setup

Requires Linux, macOS, or Windows, Node.js 22.19+, Chrome 120+, and Pi.

> **Read before installing:** Once enabled, other processes running as the same OS user can read and write ordinary tabs in this Chrome profile without per-action prompts. Page contents and form values may be sent to your model provider and stored in the session. Use only in trusted environments.

**1. Install the Pi extension in your terminal.**

```sh
pi install git:github.com/norepfy/pi-browse
```

**2. Run `/reload` in Pi, then run `/pi-browse-setup`.**

This prepares the native files and prints the Chrome extension directory. If it reports "Chrome 已连接" (Chrome connected), you're already done.

**3. Open `chrome://extensions` in Chrome.**

Enable **Developer mode** (top right), click **Load unpacked**, and select the directory printed in step 2 (default: `~/.local/share/pi-browse/chrome/` on Linux/macOS, or `%LOCALAPPDATA%\pi-browse\chrome\` on Windows—not the project directory).

**4. Return to Pi and check the footer.** It shows `💡 Chrome` when connected and `🔌 Chrome` when disconnected, updating automatically on reconnect. If it stays disconnected, run `/pi-browse-setup` to diagnose.

## Usage tips

- Keep Developer mode enabled and turn on Pi Browse in **only one** Chrome profile. Chrome may display a debugging banner while taking screenshots or inspecting a page.
- Before uploading a file, place it in `~/.local/share/pi-browse/uploads/` (`%LOCALAPPDATA%\pi-browse\uploads\` on Windows) and give Pi the filename. Only regular files up to 700 KiB are supported (no symlinks).
- If you click submit and see no receipt, inspect the page first—do not submit again. Stop and handle CAPTCHAs or rate limits manually.

## Update & uninstall

Find the `pi-browse` install directory with `pi list`. Run the `node` commands below from that directory.

**Update:** Run `pi update git:github.com/norepfy/pi-browse`, then run `/reload` or restart Pi. An interactive session automatically syncs the installed extension on its first Chrome connection (it skips reloading if versions match and retries later if the browser is busy). Older projects do not downgrade a newer version.

If the update is reported as unconfirmed, check versions with `node native/install.mjs --status`. After verifying permissions and active browser tasks, you can run `node native/install.mjs` and `node native/install.mjs --reload` manually.

**Uninstall:** First remove Pi Browse in `chrome://extensions`, then run:

```sh
node native/install.mjs --uninstall
pi remove git:github.com/norepfy/pi-browse
```

Uninstalling keeps files in `uploads/`.

## Custom Chrome data directory

On Windows, the Chrome native-messaging registry entry is shared across all profiles for the same OS user. Fresh installs only support the default directory; use a separate Windows user for isolation. The installer will not overwrite an entry pointing elsewhere.

On Linux/macOS, to use a non-default Chrome data directory, set the same `PI_BROWSE_USER_DATA_DIR` (pointing to Chrome's `--user-data-dir`, not the `Default` subfolder) when installing and running Pi. To change the default `~/.local/share/pi-browse`, also set `PI_BROWSE_DIR` to an absolute path alongside `PI_BROWSE_USER_DATA_DIR`.
