# Old pictures leave the request

Status: accepted (2026-12-22).

A model reads the whole chat on every call, and every picture in it went along each time. In one chat a request averaged 26 MB, nearly all of it pictures the model had already seen: slower calls, more tokens, and more work for the server, which serializes each request to trace it.

## Decisions

- **A request carries the newest pictures in full.** Above 24 pictures, or 16 MB of them as sent, the oldest are left out until 12 pictures and 8 MB are left. One line stands in their place and says how to look again.
- **In steps, not one by one.** Leaving out a picture changes the request from that point on, and the provider's prompt cache is lost from there. Taking twelve at a time does that about once every twelve new pictures. In between, each request is the last one plus what is new.
- **The user's latest message keeps all its pictures**, however many a tool adds while the agent works on it. When the next message comes they join the others, behind what tools showed in the meantime.
- **Decided from the chat alone, in order.** A picture that went stays out, and a restart decides the same, so nothing has to be stored.
- **Only the request changes.** The chat, its files and the Trace of earlier calls keep every picture. The Trace of a later call shows the line, because that is what was sent.

## What the agent can no longer see

A picture from far back, unless it opens it again. In a chat with a sandbox the message names the file's path, and a tool can take a new screenshot. The home chat has no tool to open a picture: it can ask the user to send it again, or hand the file to a worker.

## Considered and not done

- **Sending smaller copies of old pictures.** It keeps a glimpse, but the change to the prefix is the same, and providers count a picture's tokens by its size only down to a floor.
- **Dropping pictures when the cache is cold anyway**, after a pause. It would cost nothing, but the choice would depend on the clock, so a restart or a retry could decide differently.
- **A setting.** The numbers are in one place (`IMAGE_WINDOW`), and nobody has asked for others.

## Consequences

Simulated with 1,500 tokens a picture and cached input at a tenth of the price:

| Chat | Sent before | Sent after | Input cost |
| --- | --- | --- | --- |
| 200 calls, each with a 150 KB screenshot | 3.11 GB | 0.61 GB | 31% less |
| 60 calls, each with a 700 KB photo | 1.29 GB | 0.63 GB | 4% less |

Without a prompt cache the first chat reads 44% fewer input tokens. Uncached tokens go up with one, because the cache restarts at each step; the smaller requests make up for it. A chat that never passes 24 pictures or 16 MB is sent exactly as before.
