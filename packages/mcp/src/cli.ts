/** The subcommands of `sealcove-mcp`; without one it is the stdio MCP server (`index.ts`). */
import { initCommand } from "./init.ts";
import { testCommand } from "./sandbox.ts";
import { verifyCommand } from "./verify.ts";

const COMMANDS: Record<string, (args: string[]) => number | Promise<number>> = {
  init: initCommand,
  verify: verifyCommand,
  test: testCommand,
};

export const isSubcommand = (name: string | undefined): name is string => name !== undefined && Object.hasOwn(COMMANDS, name);

/** Runs a subcommand and returns the exit code: 2 when it could not do its job at all. */
export async function runSubcommand(name: string, args: string[]): Promise<number> {
  try {
    return await COMMANDS[name]!(args);
  } catch (e) {
    console.error(`sealcove-mcp ${name}: ${(e as Error).message}`);
    return 2;
  }
}
