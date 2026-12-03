#!/usr/bin/env node
import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };
import { collect } from "./collect.ts";
import { type Config, ConfigError, checkDate, defaultConfigPath, loadConfig } from "./config.ts";
import { statuslineRecord } from "./statusline.ts";
import { createWebServer } from "./web/server.ts";

const USAGE = `kanten ${pkg.version}

Usage:
  kanten collect [options]   Read new agent logs and write the daily data
  kanten serve [options]     Serve the screen that shows the daily data
  kanten statusline-record [options] [-- <command> [args...]]
                             Keep the plan's usage limits from Claude Code's status line input,
                             then run <command> with the same input and print what it prints
  kanten --help              Show this help
  kanten --version           Show the version

Options for collect:
  --config <path>      Config file (default: ${defaultConfigPath()})
  --since <YYYY-MM-DD> Skip events before this local date (overrides "since" in the config)
  --rebuild            Write every daily file again from the events kept (no log is read twice)

Options for serve:
  --config <path>      Config file (default: ${defaultConfigPath()})
  --host <address>     Address to listen on (overrides "web.host"; default 127.0.0.1)
  --port <number>      Port to listen on (overrides "web.port"; default 8787)

Options for statusline-record:
  --config <path>      Config file (default: ${defaultConfigPath()})

Exit codes: 0 done, 1 a source failed (the rest is still written), 2 bad arguments or config.
See docs/research.md for the design and docs/data.md for the output.
`;

function fail(msg: string): never {
  process.stderr.write(`kanten: ${msg}\n`);
  process.exit(2);
}

async function runCollect(args: string[]): Promise<number> {
  let values: { config?: string | undefined; since?: string | undefined; rebuild?: boolean | undefined };
  try {
    ({ values } = parseArgs({
      args,
      options: { config: { type: "string" }, since: { type: "string" }, rebuild: { type: "boolean" } },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    fail(`${(err as Error).message}\n\n${USAGE}`);
  }

  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig(values.config);
    if (values.since !== undefined) {
      checkDate(values.since, "--since");
      config = { ...config, since: values.since };
    }
  } catch (err) {
    if (err instanceof ConfigError) fail(err.message);
    throw err;
  }

  const result = await collect(config, {
    rebuild: values.rebuild === true,
    warn: (msg) => process.stderr.write(`kanten: warning: ${msg}\n`),
  });
  const range = result.days.length === 0 ? "" : ` (${result.days[0]} to ${result.days.at(-1)})`;
  process.stdout.write(
    `read ${result.filesRead} files, ${result.newEvents} new events; wrote ${result.days.length} daily files${range} to ${config.dataDir}\n`,
  );
  for (const e of result.errors) process.stderr.write(`kanten: error: ${e}\n`);
  return result.ok ? 0 : 1;
}

function readConfig(path: string | undefined): Config {
  try {
    return loadConfig(path);
  } catch (err) {
    if (err instanceof ConfigError) fail(err.message);
    throw err;
  }
}

async function runServe(args: string[]): Promise<number> {
  let values: { config?: string | undefined; host?: string | undefined; port?: string | undefined };
  try {
    ({ values } = parseArgs({
      args,
      options: { config: { type: "string" }, host: { type: "string" }, port: { type: "string" } },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    fail(`${(err as Error).message}\n\n${USAGE}`);
  }
  const config = readConfig(values.config);
  const host = values.host ?? config.web.host;
  if (host === "") fail("--host: must not be empty");
  let port = config.web.port;
  if (values.port !== undefined) {
    port = Number(values.port);
    if (!/^\d+$/.test(values.port) || port > 65535)
      fail(`--port: expected a number from 0 to 65535, got ${values.port}`);
  }

  const server = createWebServer({
    dataDir: config.dataDir,
    timezone: config.timezone,
    initiatives: config.initiatives,
    kpi: { lateNightHours: config.web.lateNightHours, lowDayInterventions: config.web.lowDayInterventions },
    cost: config.pricing.enabled,
  });
  return await new Promise<number>((resolve) => {
    server.once("error", (err) => {
      process.stderr.write(`kanten: cannot listen on ${host}:${port}: ${err.message}\n`);
      resolve(1);
    });
    server.listen(port, host, () => {
      const addr = server.address();
      const shown = typeof addr === "object" && addr !== null ? addr.port : port;
      const urlHost = host.includes(":") ? `[${host}]` : host;
      process.stdout.write(`serving ${config.dataDir} on http://${urlHost}:${shown}/\n`);
    });
    const stop = () => server.close(() => resolve(0));
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

async function runStatuslineRecord(args: string[]): Promise<number> {
  let values: { config?: string | undefined };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args,
      options: { config: { type: "string" } },
      strict: true,
      allowPositionals: true,
    }));
  } catch (err) {
    fail(`${(err as Error).message}\n\n${USAGE}`);
  }
  const warn = (msg: string) => process.stderr.write(`kanten: warning: ${msg}\n`);
  // A broken config must not blank the status line: the command still runs, only the reading is lost.
  let dataDir: string | null = null;
  try {
    dataDir = loadConfig(values.config).dataDir;
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    warn(err.message);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return await statuslineRecord({ input: Buffer.concat(chunks), dataDir, command: positionals, warn });
}

const [first, ...rest] = process.argv.slice(2);

if (first === undefined || first === "--help" || first === "-h") {
  process.stdout.write(USAGE);
} else if (first === "--version" || first === "-v") {
  process.stdout.write(`${pkg.version}\n`);
} else if (first === "collect") {
  process.exitCode = await runCollect(rest);
} else if (first === "serve") {
  process.exitCode = await runServe(rest);
} else if (first === "statusline-record") {
  process.exitCode = await runStatuslineRecord(rest);
} else {
  process.stderr.write(`kanten: unknown argument: ${first}\n\n${USAGE}`);
  process.exitCode = 2;
}
