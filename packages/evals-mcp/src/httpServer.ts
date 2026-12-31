/** evals-mcp Streamable HTTP 入口（B3）。 */
import {
  startMcpHttpServer,
  type HttpMcpServerHandle,
  type HttpMcpServerOptions,
} from '@openliri/mcp-http';
import { createEvalsMcpServer } from './server';

export interface EvalsMcpHttpServerOptions
  extends Omit<HttpMcpServerOptions, 'createServer' | 'name'> {
  workspaceRoot?: string;
}

function parsePort(raw: string | undefined): number | undefined {
  if (!raw?.trim()) return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

export async function startEvalsHttpMcpServer(
  options: EvalsMcpHttpServerOptions = {}
): Promise<HttpMcpServerHandle> {
  const port =
    options.port ??
    parsePort(process.env['EVALS_MCP_HTTP_PORT']) ??
    parsePort(process.env['MCP_HTTP_PORT']) ??
    3337;
  return startMcpHttpServer({
    ...options,
    name: 'evals-mcp',
    host: options.host ?? process.env['MCP_HTTP_HOST']?.trim() ?? '127.0.0.1',
    port,
    path: options.path ?? process.env['EVALS_MCP_HTTP_PATH']?.trim() ?? '/mcp',
    createServer: () => createEvalsMcpServer({ workspaceRoot: options.workspaceRoot }),
  });
}

if (import.meta.main) {
  startEvalsHttpMcpServer()
    .then((handle) => {
      // eslint-disable-next-line no-console
      console.log(`[evals-mcp] HTTP MCP listening at ${handle.url}`);
    })
    .catch((error) => {
      // eslint-disable-next-line no-console
      console.error('[evals-mcp] failed to start HTTP server:', error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
}
