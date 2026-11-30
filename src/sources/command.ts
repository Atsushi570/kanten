import { execFile } from "node:child_process";

/** Runs a command and gives its standard output. Tests pass a fake one with made-up output. */
export type RunCommand = (command: string, args: string[]) => Promise<string>;

/** Runs without a shell. A non-zero exit fails with the first lines of the standard error. */
export const runCommand: RunCommand = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(command, args, { maxBuffer: 256 * 1024 * 1024, timeout: 5 * 60_000 }, (err, stdout, stderr) => {
      if (err) {
        const detail = stderr.trim().split("\n").slice(0, 3).join(" / ") || err.message;
        reject(new Error(`${command} ${args[0] ?? ""} failed: ${detail}`));
      } else {
        resolve(stdout);
      }
    });
  });
