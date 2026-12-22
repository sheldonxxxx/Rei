# Trace requests share their parts

Status: accepted (2026-12-22).

The Trace records every model request as it was sent. A request repeats the whole history, and each one was stored as its own file, so a chat's trace grew with the square of its length. On one installation 8,242 requests took 16.85 GB while every conversation together took 325 MB; most of it was the same pictures again. The same requests, keeping each message once, take about 400 MB.

## Decisions

- **A request is stored by parts.** It is cut around each top-level value and each history item (`input`, `messages` or `contents`). A part is a content-addressed file that every request holding it shares. The blob is a list of parts under the ref the whole bytes would have, so what reads a ref does not change and gets back exactly what was recorded.
- **Lists are shared too.** About one part in 32 closes a group that is stored once, so a request does not name a thousand parts again. The cut depends on the part itself, so it stays put when the history loses its oldest items.
- **Deleting is mark and sweep.** Deleting a blob removes its list; `collect` then removes the parts no list names. Writes and collection run without yielding, so neither sees the other half done. A collection also runs at start, for what a crash left.
- **Old requests are changed once, in the background.** A request changes only when its parts give back the recorded bytes; others stay whole.

## Considered and not done

- **Rebuilding requests from the transcript.** It stores almost nothing, but the request is not the transcript: the home window, mid-run prompt updates, audio input and the provider's own shape are applied on the way out. A rebuild would have to repeat all of that as it was at the time, and a Pi upgrade could change the result.
- **Removing pictures, or expiring old requests.** Both lose what the Trace is for and only slow the growth.
- **A count of users per part in SQLite.** It makes the blob folder depend on the database staying in step with it. Reading the lists is quick enough.

## Consequences

- Trace storage grows with what a chat says rather than with its square. Sending the history to the model again on every call is unchanged.
- A release from before this cannot open a request stored by parts: after a rollback those steps show no request. Nothing is lost, and moving forward shows them again.
