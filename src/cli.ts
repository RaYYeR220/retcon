#!/usr/bin/env node

const COMMANDS = ["night", "tick", "case", "report", "replay", "oncall", "demo"] as const;

function usage(): string {
  const lines = ["Usage: retcon <command>", "", "Commands:"];
  for (const name of COMMANDS) {
    lines.push(`  ${name.padEnd(8)}not implemented yet`);
  }
  return lines.join("\n");
}

function main(argv: string[]): number {
  const [command] = argv;
  if (command === undefined || command === "--help" || command === "-h") {
    console.log(usage());
    return 0;
  }
  if ((COMMANDS as readonly string[]).includes(command)) {
    console.log(`${command}: not implemented yet`);
    return 0;
  }
  console.error(`Unknown command: ${command}\n\n${usage()}`);
  return 2;
}

process.exitCode = main(process.argv.slice(2));
