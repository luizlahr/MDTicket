---
name: board
description: Start the MDTicket kanban board for this project in the background and give its URL. Use to open, start or run the MDTicket board.
---

# Start the MDTicket board

1. Use `mdticket` if `mdticket help` runs; otherwise use `node "${CLAUDE_PLUGIN_ROOT}/dist/mdticket.js"` in its place.
2. Find `.issues/config.yaml` at the project root. If it is missing, point the user to `/mdticket:setup` and stop.
3. From the project root, start `mdticket serve` with the Bash tool's `run_in_background`. It listens on port 4317. Pass `--port <n>` when the user names a port. If it exits with `EADDRINUSE`, another project holds that port: start it again with `--port 0` to take a free one.
4. Its first output line is the board URL. Give it to the user. One project runs one board, so when a board is already serving this project the command prints that board's URL and exits 0; give the user the URL as usual.
5. Tell the user the board starts agent runs only while this process is alive, so stopping it or ending this session pauses the automation. Tickets that enter agent columns in the meantime start the next time the board runs.
