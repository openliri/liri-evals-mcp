/**
 * evals-mcp stdio server（B3）：host-neutral 的评测套件管理/校验/报告摘要/消融规划工具面。
 *
 * 不调用模型、不持有凭据、不执行任意命令；模型调用、基线与凭据由宿主负责。
 * 所有文件读写限制在宿主 workspace 内；报告中的大字段/base64 被剥离。
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  type CallToolResult,
  type Tool as McpToolDefinition,
} from '@modelcontextprotocol/sdk/types.js';

const MAX_DESCRIPTION_CHARS = 800;
export const EVALS_MCP_TOOL_NAMES = [
  'eval_list_suites',
  'eval_validate_suite',
  'eval_report',
  'eval_ablation_plan',
] as const;

export interface EvalsMcpServerOptions {
  workspaceRoot?: string;
}

const SCHEMAS: Record<string, Record<string, unknown>> = {
  eval_list_suites: {
    type: 'object',
    properties: {
      dir: { type: 'string', description: 'Workspace-relative directory (default evals)' },
    },
  },
  eval_validate_suite: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Suite JSON path relative to workspace' },
    },
    required: ['path'],
  },
  eval_report: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Report JSON path relative to workspace' },
    },
    required: ['path'],
  },
  eval_ablation_plan: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Suite JSON path relative to workspace' },
      variants: {
        type: 'array',
        description: 'Variant labels to plan (default baseline/minimal/full)',
      },
    },
    required: ['path'],
  },
};

export function getEvalsMcpToolDefinitions(): McpToolDefinition[] {
  const specs = [
    {
      name: 'eval_list_suites',
      description:
        'List JSON eval suite files inside the host workspace (default evals/ directory) with basic case counts. Host owns baselines, model credentials and execution.',
      schema: SCHEMAS.eval_list_suites,
    },
    {
      name: 'eval_validate_suite',
      description:
        'Validate an eval suite JSON inside the host workspace: required name/cases fields, unique case ids and non-empty prompts. Workspace escape rejected.',
      schema: SCHEMAS.eval_validate_suite,
    },
    {
      name: 'eval_report',
      description:
        'Read an eval report JSON inside the host workspace and return normalized summary metrics (total/passed/failed/score); strips large/base64 fields, never returns credentials.',
      schema: SCHEMAS.eval_report,
    },
    {
      name: 'eval_ablation_plan',
      description:
        'Build a deterministic ablation plan for an eval suite inside the host workspace: cases, variant labels and run matrix metadata without executing models or shell commands.',
      schema: SCHEMAS.eval_ablation_plan,
    },
  ];
  return specs.map((spec) => ({
    name: spec.name,
    description:
      spec.description.length > MAX_DESCRIPTION_CHARS
        ? `${spec.description.slice(0, MAX_DESCRIPTION_CHARS - 1)}…`
        : spec.description,
    inputSchema: spec.schema as {
      type: 'object';
      properties?: Record<string, object>;
      required?: string[];
    },
  })) as McpToolDefinition[];
}

function okResult(payload: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}
function errorResult(
  tool: string,
  message: string,
  failureKind = 'tool_failure',
  retryable = false
): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({ ok: false, tool, error: message, failureKind, retryable }),
      },
    ],
  };
}

function resolveWorkspacePath(workspaceRoot: string, raw: string): string | null {
  const root = resolve(workspaceRoot);
  const target = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
  const rel = relative(root, target);
  if (rel.startsWith('..') || isAbsolute(rel)) return null;
  return target;
}

function readJsonFile(
  workspaceRoot: string,
  tool: string,
  rawPath: string
): { ok: true; data: Record<string, unknown>; file: string } | { ok: false; result: CallToolResult } {
  const file = resolveWorkspacePath(workspaceRoot, rawPath);
  if (!file) {
    return { ok: false, result: errorResult(tool, `Path escapes workspace root: ${rawPath}`, 'workspace_escape') };
  }
  if (!existsSync(file)) {
    return { ok: false, result: errorResult(tool, `File not found: ${rawPath}`, 'not_found') };
  }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, result: errorResult(tool, 'JSON root must be an object', 'invalid_args') };
    }
    return { ok: true, data: parsed as Record<string, unknown>, file };
  } catch (error) {
    return {
      ok: false,
      result: errorResult(
        tool,
        `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        'invalid_args'
      ),
    };
  }
}

function stripLarge(value: unknown, depth = 0): unknown {
  if (depth > 5) return '[truncated]';
  if (typeof value === 'string') {
    if (/^data:[^;]+;base64,/iu.test(value)) return '<inline binary omitted>';
    return value.length > 2000 ? `${value.slice(0, 2000)}…` : value;
  }
  if (Array.isArray(value)) return value.slice(0, 200).map((item) => stripLarge(item, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (/base64|apiKey|token|secret|password/iu.test(key)) continue;
      out[key] = stripLarge(val, depth + 1);
    }
    return out;
  }
  return value;
}

function validateSuite(data: Record<string, unknown>): string[] {
  const errors: string[] = [];
  if (typeof data['name'] !== 'string' || !data['name'].trim()) errors.push('name must be a non-empty string');
  const cases = data['cases'];
  if (!Array.isArray(cases)) {
    errors.push('cases must be an array');
    return errors;
  }
  const seen = new Set<string>();
  cases.forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`case ${index} must be an object`);
      return;
    }
    const record = item as Record<string, unknown>;
    if (typeof record['id'] !== 'string' || !record['id'].trim()) {
      errors.push(`case ${index} missing id`);
    } else if (seen.has(record['id'])) {
      errors.push(`duplicate case id: ${record['id']}`);
    } else {
      seen.add(record['id']);
    }
    const prompt = record['prompt'] ?? record['input'];
    if (typeof prompt !== 'string' || !prompt.trim()) {
      errors.push(`case ${index} missing prompt/input`);
    }
  });
  return errors;
}

function collectSuiteFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectSuiteFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.json')) out.push(full);
  }
  return out;
}

export async function executeEvalsMcpTool(
  name: string,
  args: Record<string, unknown>,
  options: { workspaceRoot?: string } = {}
): Promise<CallToolResult> {
  const workspaceRoot = resolve(options.workspaceRoot ?? process.cwd());
  if (!(EVALS_MCP_TOOL_NAMES as readonly string[]).includes(name)) {
    return errorResult(name, `Unknown evals tool: ${name}`, 'invalid_tool');
  }
  if (name === 'eval_list_suites') {
    const rawDir = typeof args['dir'] === 'string' && args['dir'].trim() ? args['dir'] : 'evals';
    const dir = resolveWorkspacePath(workspaceRoot, rawDir);
    if (!dir) return errorResult(name, `Path escapes workspace root: ${rawDir}`, 'workspace_escape');
    if (!existsSync(dir)) {
      return okResult({ ok: true, tool: name, backend: 'mcp', data: { dir: rawDir, suites: [] } });
    }
    const suites = collectSuiteFiles(dir).map((file) => {
      const rel = relative(resolve(workspaceRoot), file).replace(/\\/gu, '/');
      let caseCount = 0;
      let valid = false;
      try {
        const data = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
        caseCount = Array.isArray(data['cases']) ? data['cases'].length : 0;
        valid = validateSuite(data).length === 0;
      } catch {
        // 非 JSON 或损坏文件在列表中标记为 invalid
      }
      return { path: rel, caseCount, valid };
    });
    return okResult({ ok: true, tool: name, backend: 'mcp', data: { dir: rawDir, suites } });
  }

  const rawPath = typeof args['path'] === 'string' ? args['path'] : '';
  if (!rawPath.trim()) return errorResult(name, 'path is required', 'invalid_args');

  if (name === 'eval_validate_suite') {
    const read = readJsonFile(workspaceRoot, name, rawPath);
    if (!read.ok) return read.result;
    const errors = validateSuite(read.data);
    return okResult({
      ok: true,
      tool: name,
      backend: 'mcp',
      data: {
        path: rawPath,
        valid: errors.length === 0,
        errors,
        caseCount: Array.isArray(read.data['cases']) ? read.data['cases'].length : 0,
      },
    });
  }

  if (name === 'eval_report') {
    const read = readJsonFile(workspaceRoot, name, rawPath);
    if (!read.ok) return read.result;
    const report = read.data;
    const cases = Array.isArray(report['cases']) ? report['cases'] : [];
    let passed = 0;
    let failed = 0;
    for (const item of cases) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        const status = String(rec['status'] ?? rec['verdict'] ?? '').toLowerCase();
        if (status === 'pass' || status === 'passed' || rec['passed'] === true) passed += 1;
        else if (status === 'fail' || status === 'failed' || rec['passed'] === false) failed += 1;
      }
    }
    return okResult({
      ok: true,
      tool: name,
      backend: 'mcp',
      data: {
        path: rawPath,
        summary: {
          total: typeof report['total'] === 'number' ? report['total'] : cases.length,
          passed: typeof report['passed'] === 'number' ? report['passed'] : passed,
          failed: typeof report['failed'] === 'number' ? report['failed'] : failed,
          score: typeof report['score'] === 'number' ? report['score'] : null,
        },
        report: stripLarge(report),
      },
    });
  }

  // eval_ablation_plan
  const read = readJsonFile(workspaceRoot, name, rawPath);
  if (!read.ok) return read.result;
  const errors = validateSuite(read.data);
  if (errors.length > 0) {
    return errorResult(name, `Invalid suite: ${errors.join('; ')}`, 'invalid_args');
  }
  const variantsRaw = args['variants'];
  const variants =
    Array.isArray(variantsRaw) && variantsRaw.every((v) => typeof v === 'string') && variantsRaw.length > 0
      ? (variantsRaw as string[])
      : ['baseline', 'minimal', 'full'];
  const cases = read.data['cases'] as Array<Record<string, unknown>>;
  return okResult({
    ok: true,
    tool: name,
    backend: 'mcp',
    data: {
      suite: read.data['name'],
      path: rawPath,
      variants,
      cases: cases.map((item) => String(item['id'])),
      matrix: variants.map((variant) => ({ variant, caseCount: cases.length })),
      note: 'Plan only; host executes model/agent variants with its own credentials and approvals.',
    },
  });
}

function readEvalsResource(uri: string): string | null {
  if (uri !== 'evals://capabilities') return null;
  return JSON.stringify(
    {
      tools: [...EVALS_MCP_TOOL_NAMES],
      suiteFormat: '{ name: string, cases: [{ id: string, prompt|input: string, expected?: unknown }] }',
      security: 'workspace_escape rejected; no credentials/model calls; no inline binary',
    },
    null,
    2
  );
}

export function createEvalsMcpServer(options: EvalsMcpServerOptions = {}) {
  const workspaceRoot =
    options.workspaceRoot ??
    process.env['EVALS_MCP_WORKSPACE_ROOT'] ??
    process.cwd();
  const server = new McpServer(
    { name: 'openliri-evals-mcp', version: '0.1.0' },
    {
      capabilities: { tools: {}, resources: {}, prompts: {} },
      instructions:
        'Evals tools for suite listing/validation, report summaries and ablation planning inside host workspace. Host owns model credentials, baselines, approvals and execution.',
    }
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: getEvalsMcpToolDefinitions(),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    executeEvalsMcpTool(
      request.params.name,
      (request.params.arguments ?? {}) as Record<string, unknown>,
      { workspaceRoot }
    )
  );
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: 'evals://capabilities',
        name: 'Evals MCP capabilities and contract',
        description: 'Suite format, tools, workspace path rules and security boundary.',
        mimeType: 'application/json',
      },
    ],
  }));
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const text = readEvalsResource(request.params.uri);
    if (text === null) throw new Error(`Resource not found: ${request.params.uri}`);
    return { contents: [{ uri: request.params.uri, mimeType: 'application/json', text }] };
  });
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [] }));
  return server;
}

export async function startEvalsMcpServer(
  options: EvalsMcpServerOptions = {}
): Promise<McpServer> {
  const server = createEvalsMcpServer(options);
  await server.connect(new StdioServerTransport());
  return server;
}

if (import.meta.main) {
  startEvalsMcpServer().catch((error) => {
    // eslint-disable-next-line no-console
    console.error('[evals-mcp] failed to start:', error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
