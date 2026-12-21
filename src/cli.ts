#!/usr/bin/env node

const COMMANDS = ["night", "tick", "case", "report", "replay", "oncall", "demo"] as const;

function usage(): string {
  const lines = ["Usage: retcon <command>", "", "Commands:"];
  for (const name of COMMANDS) {
    lines.push(`  ${name.padEnd(8)}not implemented yet`);
  }
  return lines.join("\n");
}

async function main(argv: string[]): Promise<number> {
  const [command] = argv;
  if (command === undefined || command === "--help" || command === "-h") {
    console.log(usage());
    return 0;
  }
  if (command === "oncall") {
    const { oncallCommand } = await import("./oncall/cli.ts");
    return oncallCommand(argv.slice(1));
  }
  if ((COMMANDS as readonly string[]).includes(command)) {
    console.log(`${command}: not implemented yet`);
    return 0;
  }
  console.error(`Unknown command: ${command}\n\n${usage()}`);
  return 2;
}

process.exitCode = await main(process.argv.slice(2));
