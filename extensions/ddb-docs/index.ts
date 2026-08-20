/**
 * ddb-docs — pi extension: local PageIndex-style tree index over the
 * DolphinDB docs corpus (/home/jzchen/documentation, ~2800 md pages).
 *
 * No vector DB, no chunking, no LLM cost on the service side — the agent
 * reasons over the trees:
 *
 *   docs_catalog  →  docs_search / docs_list (定位)
 *   docs_outline  →  docs_read(lines)        (按章节行号精读)
 *
 * Backend: /home/jzchen/ddb-docs (Python). Each tool call spawns
 * `ddb-docs/.venv/bin/python -m ddb_docs.cli tool <name> <json>` and
 * returns the same JSON envelope (success + next_steps) the MCP server
 * emits, so behavior is identical across Codex/MCP and pi.
 *
 * Sibling of `dolphindb_search` (DolphinMind RAG): prefer the local
 * `docs_*` tools for exact API/error-code lookups (offline, line-exact
 * citations); use DolphinMind RAG for natural-language concept questions.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";

const pExecFile = promisify(execFile);

const DDB_DOCS_HOME =
  process.env.DDB_DOCS_HOME || "/home/jzchen/ddb-docs";
const PY = path.join(DDB_DOCS_HOME, ".venv", "bin", "python");

async function callTool(
  name: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  let stdout: string;
  try {
    const res = await pExecFile(
      PY,
      ["-m", "ddb_docs.cli", "tool", name, JSON.stringify(params ?? {})],
      {
        cwd: DDB_DOCS_HOME,
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
        signal,
      },
    );
    stdout = res.stdout;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (signal?.aborted) return JSON.stringify({ success: false, error: "cancelled" });
    return JSON.stringify({
      success: false,
      error: `ddb-docs 后端调用失败: ${msg.split("\n")[0]}`,
      next_steps: {
        summary: "检查 /home/jzchen/ddb-docs 是否已 build（./bin/ddb-docs build）",
        options: ["运行 ./bin/ddb-docs build 后重试", "改用 dolphindb_search (DolphinMind)"],
      },
    });
  }
  return stdout.trim() || JSON.stringify({ success: false, error: "empty response" });
}

function text(envelope: string) {
  return { content: [{ type: "text" as const, text: envelope }] };
}

export default function ddbDocs(pi: ExtensionAPI) {
  // ── docs_catalog ────────────────────────────────────────────────────
  pi.registerTool({
    name: "docs_catalog",
    label: "DDB Docs Catalog",
    description:
      "浏览本地 DolphinDB 文档库的顶层板块（目录树第一层）：18 个板块，各带中文描述和文件数（funcs=函数参考 1700+ 篇、stream=流计算、error_codes=错误码 等）。回答任何 DolphinDB 文档问题前先用它确定板块。",
    promptSnippet: "浏览本地 DolphinDB 文档目录树（PageIndex 式树索引，无向量库）",
    promptGuidelines: [
      "查 DolphinDB 函数 API/报错原因时，优先用本地 docs_* 工具（离线、带行号出处）；概念性问题也可用 dolphindb_search。",
      "工作流：docs_catalog → docs_search/docs_list 定位 → docs_outline 看章节树 → docs_read 按行号只读需要的章节。",
    ],
    parameters: Type.Object({}),
    async execute(_id, _params, signal) {
      return text(await callTool("doc_catalog", {}, signal));
    },
  });

  // ── docs_search ─────────────────────────────────────────────────────
  pi.registerTool({
    name: "docs_search",
    label: "DDB Docs Search",
    description:
      "在本地 DolphinDB 文档库中按关键词精确跳转：函数名（appendEvent、cast!）、错误码（S00005）、确切术语。返回按相关度排序的文件清单和命中片段。比逐层浏览目录快，适合已知确切名称的查找。",
    promptSnippet: "本地文档关键词精确跳转（函数名/错误码/术语）",
    promptGuidelines: [
      "已知函数名或错误码时直接 docs_search，不要从 docs_catalog 逐层浏览。",
      "docs_search 命中后：docs_outline 看章节树，再 docs_read 精读；回答中引用 doc_path 作为出处。",
    ],
    parameters: Type.Object({
      query: Type.String({
        description: "函数名、错误码或关键词，支持空格分隔多词，例如 'appendEvent' 或 '流计算 引擎'",
      }),
      section: Type.Optional(
        Type.String({ description: "限定板块，如 'funcs'、'stream'、'error_codes'" }),
      ),
      limit: Type.Optional(Type.Number({ minimum: 1, maximum: 50, description: "返回数量，默认 10" })),
    }),
    async execute(_id, params, signal) {
      return text(await callTool("search_docs", params, signal));
    },
  });

  // ── docs_list ───────────────────────────────────────────────────────
  pi.registerTool({
    name: "docs_list",
    label: "DDB Docs List",
    description:
      "逐层浏览文档库目录：返回该目录下的子目录（含文件数）和直接文件清单（path+标题+行数），带翻页。path 用 docs_catalog/docs_list 返回的相对路径，空串=顶层。",
    promptSnippet: "逐层浏览文档目录（板块 → 子目录 → 文件清单）",
    parameters: Type.Object({
      path: Type.Optional(
        Type.String({ description: "目录相对路径，如 'funcs'、'funcs/a'、'stream'；缺省为顶层" }),
      ),
      recursive: Type.Optional(
        Type.Boolean({ description: "true 时递归列出目录下所有文件（返回更大，慎用）" }),
      ),
      limit: Type.Optional(Type.Number({ minimum: 1, maximum: 500, description: "每页文件数，默认 50" })),
      offset: Type.Optional(Type.Number({ minimum: 0, description: "翻页偏移，默认 0" })),
    }),
    async execute(_id, params, signal) {
      return text(await callTool("list_files", params, signal));
    },
  });

  // ── docs_outline ────────────────────────────────────────────────────
  pi.registerTool({
    name: "docs_outline",
    label: "DDB Docs Outline",
    description:
      "查看单个文档的章节树（PageIndex 树索引）：每个节点带 node_id、标题和行号范围 [start-end]。读长文档前先看它，再用 docs_read 只读需要的节点行号范围。",
    promptSnippet: "查看文档章节树（带行号范围，用于精读定位）",
    parameters: Type.Object({
      doc_path: Type.String({ description: "文档相对路径，如 funcs/a/appendEvent.md（来自 docs_search/docs_list）" }),
    }),
    async execute(_id, params, signal) {
      return text(await callTool("get_outline", params, signal));
    },
  });

  // ── docs_read ───────────────────────────────────────────────────────
  pi.registerTool({
    name: "docs_read",
    label: "DDB Docs Read",
    description:
      "读取本地 DolphinDB 文档内容。lines 支持行号范围语法：'10'、'5,20-30'、'1-3,7,9-12'（行号来自 docs_outline）。长文档务必先 docs_outline 再按章节行号读取，不要整篇读。",
    promptSnippet: "按行号范围读取文档章节（PageIndex 式精确读取）",
    promptGuidelines: [
      "docs_read 返回的是文档原文：基于它回答并注明 doc_path 出处；不要凭记忆编造 API。",
    ],
    parameters: Type.Object({
      doc_path: Type.String({ description: "文档相对路径" }),
      lines: Type.Optional(
        Type.String({ description: "行号范围，如 '18-82' 或 '3-6,40-55'；缺省读全文（仅限短文档）" }),
      ),
    }),
    async execute(_id, params, signal) {
      return text(await callTool("read_doc", params, signal));
    },
  });
}
