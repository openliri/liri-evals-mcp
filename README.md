# liri-evals-mcp

Host-neutral Evals MCP Server — suite listing/validation, report summaries and ablation planning.

## Tools

- `eval_list_suites` — list JSON eval suites under workspace `evals/`
- `eval_validate_suite` — validate suite shape (name/cases/unique ids/prompts)
- `eval_report` — normalize report summary (total/passed/failed/score; strips secrets/base64)
- `eval_ablation_plan` — deterministic run matrix metadata (no model/shell execution)
- `eval_run_suite` — controlled run: executes workspace-relative `.ts/.js/.mjs` runner with suite path; disabled unless `EVALS_MCP_ALLOW_RUN=true`; writes artifact under `evals/runs/`

Hosts own baselines, model credentials, approvals and actual execution; files are workspace-scoped.

## Run

```bash
bun install --frozen-lockfile
bun run typecheck
bun test
bun run smoke

# stdio
bun run packages/evals-mcp/src/server.ts

# Streamable HTTP (default 127.0.0.1:3337/mcp)
MCP_HTTP_AUTH_TOKEN=dev-token \
EVALS_MCP_WORKSPACE_ROOT=/path/to/workspace \
  bun run packages/evals-mcp/src/httpServer.ts
```

Contracts: `openliri/liri-mcp-contracts/contracts/evals-mcp.json` (`kind: evals`).
