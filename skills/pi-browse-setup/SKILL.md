---
name: pi-browse-setup
description: Set up or check the connection between Pi and Chrome for pi-browse. Use when the user asks to configure, connect, install, or troubleshoot pi-browse (e.g. "配置 pi-browse", "怎么配置 pi-browse"), or says the Chrome extension has been loaded.
---

# Pi Browse setup

Pi talks to Chrome through the Pi Browse extension. Calling the `browse` tool prepares the local files on first use; when Chrome is not connected, the error message contains the unpacked extension folder and the steps to load it.

1. Call `browse` with `{"op":"tabs","match":"pi-browse-connection-check"}`. That keyword will not match real tabs, so no tab titles are read.
2. If the reply says Chrome is not connected, give the user the extension folder from the reply and these steps: open `chrome://extensions`, keep Developer mode on, click Load unpacked, and select that folder. Do not guess the path; use the one in the reply.
3. When the user says the extension is loaded (or asks to check the connection), call `browse` with `{"op":"tabs","match":"pi-browse-connection-check"}` again. An empty or no-match result confirms the connection. If it still reports Chrome not connected, check `chrome://extensions` for errors and that `chrome://version` → Profile Path is under the user data directory shown in the reply.
