import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const fixture = process.env.TEST_GIF;
if (!fixture) {
  throw new Error('Set TEST_GIF to a valid GIF fixture path.');
}

const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'gif-compressor-mcp-'));
const outputPath = path.join(temporaryDirectory, 'compressed.gif');
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.resolve('dist/index.js')],
  stderr: 'pipe',
});
const client = new Client({ name: 'gif-compressor-integration-test', version: '0.1.0' });

try {
  await client.connect(transport);

  const tools = await client.listTools();
  assert.deepEqual(
    tools.tools.map((tool) => tool.name).sort(),
    ['batch_compress_gifs', 'compress_gif', 'inspect_gif']
  );

  const inspection = await client.callTool({
    name: 'inspect_gif',
    arguments: { input_path: fixture },
  });
  assert.equal(inspection.isError, undefined);
  assert.ok(inspection.structuredContent.size_bytes > 0);

  const compression = await client.callTool({
    name: 'compress_gif',
    arguments: {
      input_path: fixture,
      output_path: outputPath,
      preset: 'balanced',
    },
  });
  assert.equal(compression.isError, undefined);
  assert.equal(compression.structuredContent.output_path, outputPath);
  assert.ok(compression.structuredContent.compressed_bytes > 0);

  console.log('MCP integration test passed.');
} finally {
  await client.close();
  await rm(temporaryDirectory, { recursive: true, force: true });
}
