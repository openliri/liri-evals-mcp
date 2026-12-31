import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  EVALS_MCP_TOOL_NAMES,
  executeEvalsMcpTool,
  getEvalsMcpToolDefinitions,
} from '@openliri/evals-mcp/server';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'evals-mcp-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'evals'), { recursive: true });
  return dir;
}

function text(result: { content: unknown }): string {
  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  return first && typeof first === 'object' && 'text' in first
    ? String((first as { text?: unknown }).text ?? '')
    : '';
}

describe('evals-mcp', () => {
  it('exposes evals tool contracts', () => {
    const defs = getEvalsMcpToolDefinitions();
    expect(defs.map((def) => def.name)).toEqual([...EVALS_MCP_TOOL_NAMES]);
    for (const def of defs) {
      expect(def.description?.length ?? 0).toBeLessThanOrEqual(800);
      expect(def.inputSchema.type).toBe('object');
    }
  });

  it('lists/validates suites, summarizes reports, plans ablation and rejects escape', async () => {
    const dir = workspace();
    writeFileSync(
      join(dir, 'evals', 'demo.json'),
      JSON.stringify({
        name: 'demo',
        cases: [
          { id: 'c1', prompt: 'hello' },
          { id: 'c2', input: 'world' },
        ],
      })
    );
    writeFileSync(
      join(dir, 'evals', 'report.json'),
      JSON.stringify({
        total: 2,
        cases: [
          { id: 'c1', status: 'pass' },
          { id: 'c2', status: 'fail' },
        ],
        apiKey: 'secret',
      })
    );

    const list = await executeEvalsMcpTool('eval_list_suites', {}, { workspaceRoot: dir });
    expect(JSON.parse(text(list)).data.suites[0]).toMatchObject({
      path: 'evals/demo.json',
      caseCount: 2,
      valid: true,
    });

    const validate = await executeEvalsMcpTool(
      'eval_validate_suite',
      { path: 'evals/demo.json' },
      { workspaceRoot: dir }
    );
    expect(JSON.parse(text(validate)).data.valid).toBe(true);

    const report = await executeEvalsMcpTool(
      'eval_report',
      { path: 'evals/report.json' },
      { workspaceRoot: dir }
    );
    expect(JSON.parse(text(report)).data.summary).toMatchObject({
      total: 2,
      passed: 1,
      failed: 1,
    });
    expect(text(report)).not.toContain('secret');

    const plan = await executeEvalsMcpTool(
      'eval_ablation_plan',
      { path: 'evals/demo.json', variants: ['baseline', 'full'] },
      { workspaceRoot: dir }
    );
    expect(JSON.parse(text(plan)).data.matrix).toHaveLength(2);

    const escaped = await executeEvalsMcpTool(
      'eval_validate_suite',
      { path: '../escape.json' },
      { workspaceRoot: dir }
    );
    expect(escaped.isError).toBe(true);
    expect(JSON.parse(text(escaped)).failureKind).toBe('workspace_escape');
  });
});
