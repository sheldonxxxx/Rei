// Every module Rei Link is built with, in the order `rei-link help` and `rei-link doctor` show them.
import { browserModule } from "./browser-module.ts";
import { foldersModule } from "./folders.ts";
import { mcpModule } from "./mcp-module.ts";
import type { Module } from "./module.ts";

export const MODULES: Module[] = [foldersModule, mcpModule, browserModule];
