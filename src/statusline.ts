import { spawn } from "node:child_process";
import { claudeCodeLimits, recordClaudeCodeLimits } from "./limits.ts";

export interface StatuslineOptions {
  /** What Claude Code wrote to the status line command's stdin. */
  input: Buffer;
  /** Where to write the reading. Null when the config could not be read: the command still runs. */
  dataDir: string | null;
  /** The status line command that was there before, as a program and its arguments. Empty for none. */
  command: string[];
  now?: Date;
  warn: (msg: string) => void;
}

/**
 * Keep the plan's usage limits from the status line input, then run the earlier status line command with
 * the same input. Its output goes straight to this process's stdout and its exit code is returned, so the
 * status line looks as it did. Nothing but the limits is kept: not the working directory, not the
 * transcript path. A failure to keep them is warned about and does not stop the command.
 */
export async function statuslineRecord(opts: StatuslineOptions): Promise<number> {
  const child = runCommand(opts.command, opts.input, opts.warn);
  if (opts.dataDir !== null) {
    try {
      const windows = claudeCodeLimits(JSON.parse(opts.input.toString("utf8")));
      if (windows !== null) recordClaudeCodeLimits(opts.dataDir, windows, opts.now ?? new Date());
    } catch (err) {
      opts.warn(`could not keep the usage limits: ${(err as Error).message}`);
    }
  }
  return await child;
}

function runCommand(command: string[], input: Buffer, warn: (msg: string) => void): Promise<number> {
  const [program, ...args] = command;
  if (program === undefined) return Promise.resolve(0);
  return new Promise((resolve) => {
    const child = spawn(program, args, { stdio: ["pipe", "inherit", "inherit"] });
    child.once("error", (err) => {
      warn(`could not run ${program}: ${err.message}`);
      resolve(1);
    });
    child.once("close", (code, signal) => resolve(code ?? (signal === null ? 0 : 1)));
    // A command that does not read its stdin closes it early; that is not an error.
    child.stdin.once("error", () => {});
    child.stdin.end(input);
  });
}
