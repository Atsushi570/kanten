#!/usr/bin/env node
import pkg from "../package.json" with { type: "json" };

const USAGE = `kanten ${pkg.version}

Usage:
  kanten --help      Show this help
  kanten --version   Show the version

Commands for collecting and showing data are not implemented yet.
See docs/research.md for the design.
`;

const [first] = process.argv.slice(2);

if (first === undefined || first === "--help" || first === "-h") {
  process.stdout.write(USAGE);
} else if (first === "--version" || first === "-v") {
  process.stdout.write(`${pkg.version}\n`);
} else {
  process.stderr.write(`kanten: unknown argument: ${first}\n\n${USAGE}`);
  process.exitCode = 2;
}
