# Chat permissions

Choose **Strict**, **Standard**, or **YOLO** from the composer. Set the starting level for an agent's new chats in **Settings → Permissions**. Standard is the default.

The same three levels and the same table apply to every kind of session: a chat, a worker and a trigger's run. The same level with the same chat state always gets the same decision.

| Action | Strict | Standard | YOLO |
| --- | --- | --- | --- |
| Read Knowledge or Library, work in the sandbox, save a draft | Automatic | Automatic | Automatic |
| Search the web or fetch public pages, including after reading private data | Ask | Automatic | Automatic |
| Open a URL in the browser, including after reading private data | Ask | Automatic | Automatic |
| Use your own browser on a linked device | Ask once per chat | Ask once per chat | Automatic |
| Share device location | Ask once per chat | Ask once per chat | Automatic |
| Read files in a folder a linked device lends | Automatic | Automatic | Automatic |
| Write or edit files there, or run a command in the device's sandbox | Ask | Automatic | Automatic |
| Run a command outside the device's sandbox | Ask | Ask | Automatic |
| Make reversible external edits through a built-in tool | Ask | Automatic | Automatic |
| Type into a website from a chat that has read private data | Ask | Automatic | Automatic |
| Send or publish through a built-in tool that declares a send | Ask | Ask | Automatic |
| Edit memory | Ask after reading outside content | Automatic | Automatic |
| Create, edit, or delete a trigger | Ask once | Automatic | Automatic |
| Run a built-in action classified as irreversible | Ask once | Ask once | Automatic |
| Call a connector | Connector policy | Connector policy | Connector policy |
| Enter a password or verification code | User takeover | User takeover | User takeover |

In Standard, Rei can read a Knowledge brief and a Library file, look up public sources, and save a comparison without stopping for approval. Search queries and page URLs can include details from the chat or the documents it uses.

## Approval scope

A public research card offers **Just this once**, **This destination for this chat**, and **All web for this chat**. A destination grant covers one operation and site or the web search service. An all-web grant covers the dedicated search and fetch tools, including redirects to public sites. On Android, the broader options appear under **More options**. The grant applies only to that chat. Revoke it in **Settings → Permissions**. Fresh copies already stored in Rei are internal reads. [Web reading](web-reading.md) explains local-network access and redirects.

For browser typing, Rei uses the chat's private-data flag. Knowledge and Library reads and connectors that hold private data can set this flag. It describes what the chat has seen. In Strict, a typing card offers **Just this once** or **This site for this chat** for the origin that owns the target field, including an embedded frame. Rei verifies the destination before typing. In Standard, direct typing and batches that include typing run automatically, including batches that also click or select. In Strict, a batch that combines private typing with actions such as clicking or selecting keeps the batch approval rules. Browsers can submit or publish through generic page interactions, so the table's send and irreversible rows apply to built-in effects Rei can identify.

Connector calls start with the connector's **Always Ask**, **Read-only**, **Read and write**, or explicitly confirmed **YOLO** profile. When a connector tool asks, choose **Allow once** or **Allow for this chat**. The chat grant covers that tool on that connector, including later calls with different arguments. This includes sends, deletes and tools marked destructive. It also works for calls from scripts and applies to individual tools in grouped read requests. You can revoke the grant in **Settings → Permissions**. A change to the tool definition or connector authorization requires a fresh approval if the connector profile still asks. Workers and trigger runs use their own chat grants.

Some MCP providers request their own one-time confirmation. Rei uses the original call's authorization to answer it for the same connector, tool, and arguments. **Read-only** runs qualifying reads automatically, **Read and write** also runs ordinary edits automatically, and **YOLO** also covers sends and destructive actions. Calls that require approval use the existing Rei card, and a valid chat grant continues to cover its tool.

Sandbox commands use the agent's [network setting](sandbox-network.md).

## Your browser on a linked device

A Mac that lends its browser (Settings → This Mac) lets the agent open pages in that browser, signed in as you, with `browser_open`'s `on`. The first open on a device in a chat asks, naming the device and its browser: **Just this once** or **For this chat**. YOLO does not ask. Strict still asks for the page as it does in Rei's own browser, unless the device card already approved that very call. A trigger's run follows the same rules: YOLO runs automatically, Standard and Strict ask (also offering **For this trigger** to allow that device on later runs), and Strict still checks each site. A tab you lend with the Rei extension's **Lend this tab to Rei** is taken with `browser_open`'s `on` and no address, under the same card; it can stay on its own site, as a page the agent opened can ([Your browser](device-link.md#your-browser-rei-for-mac)).

Reading a page there (a snapshot, its text, a screenshot) sets the chat's private-data flag, as reading a Library file does. Typing, uploads and the other browser actions then follow the rows above. A file the browser downloads is saved as a Library file in the chat (up to the limit in **Settings → Runtime**, 100 MiB by default) and stays in your Downloads folder too; a larger one stays on the Mac only.

## A folder on a linked device

A chat works in Rei's sandbox until you choose a folder a linked device lends (the folder chip in the composer). Only you choose it; an agent cannot. The folder applies to the whole chat and its branches; a worker starts in its parent's folder, and a trigger's runs work in the folder saved with the trigger. You can change it while the chat is idle.

The file tools and `bash` then run on the device, in its sandbox, and the rows above decide each call. Approvals and **For this chat** grants name the device. Reading a file there, or running a command that can return its contents, sets the chat's private-data flag. A command the device's sandbox blocks (such as `git push` or a global install) can run outside it with `outside_sandbox`: the card reads **Run outside the sandbox on <device>: <command>** and offers **Just this once** or **For this chat**. YOLO does not ask.

While the device is offline those tools fail with "<device> is offline; this chat works in <folder> on <device>". Nothing runs in Rei's sandbox instead, and a trigger's run that needs the folder fails for that reason.

## Workers and triggers

Worker chats start with their parent's level, including YOLO, and cannot choose another. Each worker has its own chat-scoped grants.

A trigger's runs use the level saved with the trigger (**Permissions for its runs** on the Triggers page), and the table above decides each call. A Standard trigger that read private data can still search and fetch public pages without asking, as a Standard chat can. A new trigger defaults to the target agent's level. Standard and YOLO apply trigger changes immediately, including changes to the level for future runs. Strict asks once and shows the chosen level on the card, along with the previous level when editing.

Two things stay specific to triggers:

- **For this trigger.** When a run asks, the card can also offer **For this trigger**. Approving it adds the call to the trigger's allow list, so later runs make it without asking. An allow entry never covers trigger changes, irreversible actions or sign-ins. After the run has read outside content and private data, a send matches only an entry that names its destination. Remove entries on the Triggers page.
- **Nobody is watching.** A direct call that asks leaves the run waiting with its card until you answer. A call made by a script fails at once instead (see below).

## Older levels

Earlier versions had a fourth level, **Relaxed**. Chats, agent defaults and triggers saved as Relaxed now run as Standard, and a client or tool that still sends Relaxed gets Standard. Trigger runs used to follow stricter rules than chats at the same level. A Standard trigger now makes reversible external edits, edits memory after reading outside content, and researches the public web after reading private data without asking. A trigger that was Relaxed now asks for every send after reading outside content and private data. Check the levels on the Triggers page after upgrading.

## Calls inside a script

With [Code mode](code-mode.md), the model can run a script that calls tools. Every call the script makes gets the decision the same call would get directly, from the table above and the chat's grants. The script itself (`codemode`) never asks.

A call that asks gets a card at the end of the chat that says "Asked by a script"; once decided, it moves under the script's row. Approving runs that call once and the script goes on; denying rejects the call in the script with the denial text. The script waits meanwhile, and the wait counts toward its 10-minute deadline. When the deadline passes or the run is stopped first, the card is withdrawn and says "The script that asked for this ended". Grants (just this once, this destination for this chat, all web for this chat) work as they do for a direct call. Calls the script already made are not repeated, also across a restart. Reading the web or a connector in a script taints the chat the same way a direct read does, and the script's output is fenced as outside content.

In a worker chat, the parent chat also shows pending approval cards. In a trigger session, a call that asks is blocked at once with its approval number, and the script fails instead of waiting. Tools only the model may call (surfaces, sessions, triggers, skills, plugins) are not available to scripts at all.
