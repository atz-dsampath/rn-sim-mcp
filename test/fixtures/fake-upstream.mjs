// Stand-in upstream for tests: echo answers with this process's pid, crash exits the way a dead upstream does.
import { serveStdio } from '../../src/jsonrpc.mjs';

serveStdio({
  name: 'fake-upstream',
  version: '0.0.0',
  listTools: async () => [{ name: 'echo' }, { name: 'crash' }],
  callTool: async (name) => (name === 'crash' ? process.exit(1) : { content: [{ type: 'text', text: String(process.pid) }] }),
});
