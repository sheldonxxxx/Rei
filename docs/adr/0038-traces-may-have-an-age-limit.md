# Traces may have an age limit, and never decide whether a reply goes out

Status: accepted (2026-12-22).

[ADR 0037](0037-trace-requests-share-their-parts.md) stopped traces from growing with the square of a chat. They still grow for as long as Rei is used, nothing showed their size, and a request that could not be written stopped the model call it belonged to.

## Decisions

- **The trace is best effort.** A request that cannot be stored is logged, its step has no request, and the call goes out. Tool steps and responses already worked this way.
- **An age limit is a choice, and off.** Settings > Storage can keep traces for 7 to 3,650 days. Until it is set nothing is removed by age, so ADR 0037's reason for not expiring requests stands for everyone who does not ask for it. The page asks before a limit that deletes.
- **Only what a call sent and received goes:** the request, the response, a tool's input and output, and its pictures. The step stays with its time, tokens, decision and summary, so Usage and the timeline do not change. Chats are separate and are never touched. Changes to an agent's capabilities stay too: they are small, and explain later steps.
- **Files no step names are removed at start.** A crash between writing a request and linking it left a file nothing could reach or free.
- **Sizes and free space are shown and watched.** Settings > Storage lists what each kind of data takes. A notification says once when less than 5 GB, or a tenth of a smaller disk, is free.

## Consequences

- With a limit, Inspect says that an old step's content is no longer stored. It comes back only from a backup.
- After the limit removes files, freeing their shared parts still reads every list at once, which holds the server for a moment (0.4 seconds with 8,000 requests). It happens once a day at most.
