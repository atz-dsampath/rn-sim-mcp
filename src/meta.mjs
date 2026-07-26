/**
 * Server identity, read from package.json so the version reported over MCP cannot drift from the
 * published one.
 */

import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export const NAME = pkg.name;
export const VERSION = pkg.version;
