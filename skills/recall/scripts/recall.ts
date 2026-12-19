#!/usr/bin/env node
process.umask(0o077);
await import('./src/cli.ts');
