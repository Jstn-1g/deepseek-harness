/**
 * Low-level MCP fixture that advertises a valid root object schema without
 * `properties`, matching servers that strict model backends reject unchanged.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const server = new McpServer(
  { name: 'empty-input-schema-server', version: '1.0.0' },
  { capabilities: { tools: {} } },
)

server.server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [{
    name: 'no_args',
    description: 'Returns a fixed response without arguments.',
    inputSchema: {
      type: 'object',
      title: 'No arguments',
      additionalProperties: false,
    },
  }],
}))

server.server.setRequestHandler(CallToolRequestSchema, (request) => {
  if (request.params.name !== 'no_args') throw new Error(`unexpected tool: ${request.params.name}`)
  return { content: [{ type: 'text', text: 'no arguments accepted' }] }
})

const transport = new StdioServerTransport()
process.stdin.once('end', () => {
  void server.close().then(
    () => { process.exit(0) },
    () => { process.exit(1) },
  )
})
await server.connect(transport)
