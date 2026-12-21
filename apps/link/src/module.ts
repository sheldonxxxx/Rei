// A part of Rei Link that lends something (folders, MCP servers, the browser): its lender, its commands, its doctor
// checks and its usage lines.
import type { Check, Ctx } from "./commands.ts";
import type { Lender, LenderContext } from "./service.ts";

export interface Module {
  lender?: (context: LenderContext) => Lender;
  commands?: Record<string, (ctx: Ctx, argv: string[]) => Promise<void>>;
  checks?: Check[];
  usage?: string;
}
