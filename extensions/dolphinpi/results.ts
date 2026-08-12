/**
 * Result offloading: keep large DolphinDB results out of the LLM context.
 *
 * Small results are returned inline. Large results are written to
 * `<cwd>/.dolphinpi/results/` and only a summary (shape, column types,
 * head rows, file path) goes into the context.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const MAX_INLINE_BYTES = 8 * 1024;
const HEAD_ROWS = 5;

export interface ResultSummary {
  /** Text to put into the LLM context. */
  text: string;
  /** Absolute path of the artifact file when the result was offloaded. */
  offloaded?: string;
}

type ColumnArray = unknown[] | ArrayBufferView;

function isArrayLike(v: unknown): v is ColumnArray {
  return Array.isArray(v) || ArrayBuffer.isView(v);
}

function columnLength(v: ColumnArray): number {
  return (v as { length: number }).length;
}

function columnIndex(v: ColumnArray, i: number): unknown {
  return (v as unknown[])[i];
}

function toPlainArray(v: ColumnArray): unknown[] {
  return Array.from(v as unknown as ArrayLike<unknown>);
}

function isColumnTable(v: unknown): v is Record<string, ColumnArray> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const keys = Object.keys(v);
  if (keys.length === 0) return false;
  let length: number | null = null;
  for (const key of keys) {
    const col = (v as Record<string, unknown>)[key];
    if (!isArrayLike(col)) return false;
    if (length === null) length = columnLength(col);
    else if (columnLength(col) !== length) return false;
  }
  return true;
}

function isRowTable(v: unknown): v is Array<Record<string, unknown>> {
  if (!Array.isArray(v) || v.length === 0) return false;
  for (const row of v) {
    if (typeof row !== "object" || row === null || Array.isArray(row)) return false;
  }
  return true;
}

function describeScalarType(v: unknown): string {
  if (v === null || v === undefined) return "VOID";
  if (v instanceof Date) return "DATETIME";
  const t = typeof v;
  if (t === "number") return Number.isInteger(v) ? "INT/LONG" : "DOUBLE";
  if (t === "bigint") return "LONG";
  if (t === "boolean") return "BOOL";
  if (t === "string") return "STRING/SYMBOL";
  return t.toUpperCase();
}

function describeColumnType(col: ColumnArray): string {
  for (let i = 0; i < columnLength(col); i++) {
    const v = columnIndex(col, i);
    if (v === null || v === undefined) continue;
    if (v instanceof Date) return "DATETIME";
    const t = typeof v;
    if (t === "number") return Number.isInteger(v) ? "INT/LONG" : "DOUBLE";
    if (t === "bigint") return "LONG";
    if (t === "boolean") return "BOOL";
    if (t === "string") return "STRING/SYMBOL";
    return t.toUpperCase();
  }
  return "VOID";
}

function formatCellValue(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string") return v;
  return String(v);
}

function renderTablePreview(
  table: Record<string, ColumnArray>,
  maxRows: number,
): { markdown: string; rowCount: number } {
  const cols = Object.keys(table);
  const rowCount = cols.length > 0 ? columnLength(table[cols[0]]) : 0;
  const n = Math.min(rowCount, maxRows);

  const header = `| ${cols.join(" | ")} |`;
  const sep = `| ${cols.map(() => "---").join(" | ")} |`;
  const rows: string[] = [];
  for (let i = 0; i < n; i++) {
    rows.push(`| ${cols.map((c) => formatCellValue(columnIndex(table[c], i))).join(" | ")} |`);
  }
  return { markdown: [header, sep, ...rows].join("\n"), rowCount };
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v, (_key, value) =>
      ArrayBuffer.isView(value) ? Array.from(value as unknown as ArrayLike<unknown>) : value,
    );
  } catch {
    return String(v);
  }
}

function writeArtifact(json: string, cwd: string): string {
  const dir = path.join(cwd, ".dolphinpi", "results");
  mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(dir, `result-${ts}-${Math.floor(Math.random() * 1e6)}.json`);
  writeFileSync(file, json, "utf-8");
  return file;
}

/**
 * Summarize a DolphinDB execution result for the LLM context,
 * offloading oversized payloads to an artifact file.
 */
export function summarizeResult(result: unknown, cwd: string): ResultSummary {
  if (result === undefined || result === null) {
    return { text: "(执行成功，无返回值)" };
  }
  if (typeof result === "string") {
    if (result.length <= MAX_INLINE_BYTES) return { text: result };
    const file = writeArtifact(JSON.stringify(result), cwd);
    return {
      text: `结果为长文本（${result.length} 字符），已写入 ${file}\n预览（前 1000 字符）:\n${result.slice(0, 1000)}`,
      offloaded: file,
    };
  }

  if (isRowTable(result)) {
    const cols = Object.keys(result[0]);
    const rowCount = result.length;

    const header = `| ${cols.join(" | ")} |`;
    const sep = `| ${cols.map(() => "---").join(" | ")} |`;
    const previewRows = result.slice(0, HEAD_ROWS).map(
      (row) => `| ${cols.map((c) => formatCellValue(row[c])).join(" | ")} |`,
    );
    const markdown = [header, sep, ...previewRows].join("\n");

    const schema = cols
      .map((c) => {
        for (const row of result.slice(0, 100)) {
          if (row[c] !== null && row[c] !== undefined) return `${c}: ${describeScalarType(row[c])}`;
        }
        return `${c}: VOID`;
      })
      .join(", ");

    const json = safeStringify(result);
    if (json.length <= MAX_INLINE_BYTES && rowCount <= HEAD_ROWS) {
      return { text: `${markdown}\n\n(${rowCount} 行 × ${cols.length} 列)` };
    }

    const file = writeArtifact(json, cwd);
    return {
      text: [
        `查询结果共 ${rowCount} 行 × ${cols.length} 列，完整数据已写入 ${file}`,
        `列结构: ${schema}`,
        ``,
        `前 ${Math.min(rowCount, HEAD_ROWS)} 行预览:`,
        markdown,
        ``,
        `后续处理请直接引用该文件，不要要求重新输出完整数据。`,
      ].join("\n"),
      offloaded: file,
    };
  }

  if (isColumnTable(result)) {
    const cols = Object.keys(result);
    const { markdown, rowCount } = renderTablePreview(result, HEAD_ROWS);
    const schema = cols.map((c) => `${c}: ${describeColumnType(result[c])}`).join(", ");

    const json = safeStringify(
      Object.fromEntries(cols.map((c) => [c, toPlainArray(result[c])])),
    );
    if (json.length <= MAX_INLINE_BYTES && rowCount <= HEAD_ROWS) {
      return { text: `${markdown}\n\n(${rowCount} 行 × ${cols.length} 列)` };
    }

    const file = writeArtifact(json, cwd);
    return {
      text: [
        `查询结果共 ${rowCount} 行 × ${cols.length} 列，完整数据已写入 ${file}`,
        `列结构: ${schema}`,
        ``,
        `前 ${Math.min(rowCount, HEAD_ROWS)} 行预览:`,
        markdown,
        ``,
        `后续处理请直接引用该文件，不要要求重新输出完整数据。`,
      ].join("\n"),
      offloaded: file,
    };
  }

  const json = safeStringify(result);
  if (json.length <= MAX_INLINE_BYTES) {
    return { text: json };
  }
  const file = writeArtifact(json, cwd);
  return {
    text: `结果过大（${json.length} 字节），已写入 ${file}\n预览（前 1000 字符）:\n${json.slice(0, 1000)}`,
    offloaded: file,
  };
}
