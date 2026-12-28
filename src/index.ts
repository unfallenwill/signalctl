#!/usr/bin/env node
import { writeStderr } from './output.js';
import { runCli, toEnvelope } from './run.js';

// Errors outside a command's own promise chain still leave one envelope, never a stack trace.
process.on('uncaughtException', (e) => {
  writeStderr(toEnvelope(e));
  process.exit(1);
});
process.on('unhandledRejection', (e) => {
  writeStderr(toEnvelope(e));
  process.exit(1);
});

runCli(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    writeStderr(toEnvelope(e));
    process.exitCode = 1;
  }
);
