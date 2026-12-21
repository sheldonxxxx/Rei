# rei-link

Rei Link for Linux lends a Linux machine to the agents of your [Rei](https://github.com/sheldonxxxx/Rei) server: folders they can work in (inside a bubblewrap sandbox), local MCP servers, and, on a machine with a desktop, your Chrome through the Rei extension. It is made for machines without a screen, such as a home server, and runs as a systemd user service. The machine opens the connection, so it needs no open port.

## Requirements

- Linux with systemd, and Node.js 26 or newer
- bubblewrap (`bwrap`) to lend folders
- A Rei server that speaks protocol 2 or newer

## Set up

```sh
npm i -g rei-link
rei-link login https://rei.example.com   # shows a code; approve it in Rei under Settings → Devices
rei-link install-service                 # runs now and at every boot
rei-link folders add ~/src/project
rei-link status
```

`rei-link doctor` finds problems and says how to fix them. `rei-link stop` closes the link at once; `rei-link start` opens it again. Nothing is lent until you add it on this machine: Rei can see what is lent, but cannot change it.

See [Device link](https://github.com/sheldonxxxx/Rei/blob/main/docs/device-link.md#rei-link-for-linux) for every command and what the sandbox allows.
