Fixes: #256

- A flow now gets a moment to finish cleanly when avioos stops it: it is asked to end first, and is only killed if it is still there ten seconds later, so programs it started are not left running
- Stopping or restarting avioos on a Mac no longer cuts off work after five seconds
