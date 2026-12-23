# The sandbox runs in a pod, with a guard

Status: accepted (2026-12-23). Amends [ADR 0025](0025-sandbox-traffic-reaches-egress-without-proxy-settings.md).

Testing the whole stack showed two ways to lose the sandbox until somebody restarted it by hand:

- **The network helper stayed dead.** `exec-shim` ran in `exec`'s namespaces and died with it. Docker then tried to start it again once, while `exec` was down, got "cannot join network namespace of a non running container", and gave up. A quick restart or a crash of `exec` was fast enough to hide this; `docker stop rei-exec-1`, a few seconds, `docker start rei-exec-1` was not.
- **One command could use up the sandbox.** All commands share `exec`'s limit of 512 processes. A fork bomb filled it and outlived its command, so every other chat's commands failed with "Resource temporarily unavailable", while the container still showed as healthy.

## Decisions

- **`exec-pod` owns the namespaces.** A small container that nothing needs to restart holds the network and process namespaces, and `exec` and `exec-shim` both join them. Either can stop, crash or be recreated without the other. On `exec-net` it answers to the name `exec`, so the control plane's address for the sandbox stays the same. Its first process is `docker-init`, which collects the processes that commands leave behind.
- **A guard ends the command that takes too much.** It runs in `exec-pod`, outside `exec`'s process limit, so it works when `exec` has nothing left. Each command is a session (pi-env starts it in one of its own), which is how the guard counts one command's processes and threads. Over 512, it ends that command. When the sandbox as a whole is nearly full, it ends the largest command, or every command when none stands out. It stops all of a command's processes before it kills them, because a stopped process keeps its place and cannot start another; killing at once would make room for the rest to go on.
- **`exec`'s own limit goes from 512 to 1,024.** One command may still have the 512 it could have before, and as many are left for the others.
- **The guard has one capability.** It is root with only `KILL`, `no-new-privileges` and a read-only root. It reads `/proc/<pid>/status`, which every process may read, and signals only the agent's uid. The agent cannot signal it, and it listens to nothing.
- **Background processes stay.** A process that a finished command left running, such as a development server, is left alone within the limits. Agents rely on that.
- **Healthy means that a command can run.** `exec`'s health check starts a process, besides connecting to sshd.

## Alternatives not chosen

- **Something that restarts the helper.** Only a program with Docker's socket could, and no container of Rei's has it. `./rei start` does bring the helper back, but a person has to know.
- **`ulimit -u` for commands.** The kernel counts it per uid across the whole host, so an unrelated user with uid 1000 would use up the sandbox's share.
- **A cgroup for each command.** It is the precise tool, but `exec` has no capabilities and its cgroup is read-only. Giving that up is worse than the problem.
- **Ending everything a command started when it ends.** Simple, but it would end development servers too, and it does nothing about a command that is still running.
- **The guard inside `exec`.** It would count against the limit it guards, and the agent could end it.

## Consequences

- One more container, `exec-pod`, from the `rei-exec-shim` image; it uses about 25 MB of memory. The first `./rei start` or `rei upgrade` with it recreates `exec` and `exec-shim`, so commands running at that moment are cut off.
- A command that detaches every process it starts into a session of its own cannot be told apart. If it fills the sandbox, everybody's commands end, and the sandbox is usable again within about a second.
- Between two looks (a quarter of a second) a runaway command can fill the sandbox, and a command started at that moment can fail.
