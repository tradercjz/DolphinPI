/**
 * DashScope embeddings client (OpenAI-compatible endpoint).
 *
 * Powers DolphinPI's semantic memory: `ddb_retain` embeds the fact, `ddb_recall`
 * (and the before_agent_start auto-recall) embed the query, and DolphinDB runs the
 * cosine similarity server-side (store.ts). Validated against text-embedding-v3 (1024-d).
 *
 * Reads the key from DASHSCOPE_API_KEY (env) or config.embeddingApiKey. When no key
 * is configured, callers fall back to DolphinDB full-text/keyword recall.
 */

import { resolveEmbeddingConfig } from "./config";

export type EmbeddingErrorKind = "no_key" | "network" | "api";

export class EmbeddingError extends Error {
  constructor(
    message: string,
    public readonly kind: EmbeddingErrorKind,
    public readonly statusCode?: number,
  ) {
    super(message);
    this.name = "EmbeddingError";
  }
}

/** Whether a DashScope API key is available (semantic mode) vs keyword fallback. */
export function isEmbeddingConfigured(): boolean {
  return !!resolveEmbeddingConfig().apiKey;
}

interface EmbeddingResponse {
  data?: Array<{ embedding: number[]; index?: number }>;
  code?: string;
  message?: string;
}

/**
 * Embed a batch of texts. Returns vectors in the same order as the inputs.
 * Throws EmbeddingError("no_key") when no API key is configured.
 */
export async function embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
  if (texts.length === 0) return [];

  const cfg = resolveEmbeddingConfig();
  if (!cfg.apiKey) {
    throw new EmbeddingError(
      "DashScope API Key 未配置（设置环境变量 DASHSCOPE_API_KEY 或 config.embeddingApiKey）",
      "no_key",
    );
  }

  let resp: Response;
  try {
    resp = await fetch(`${cfg.baseUrl}/embeddings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: cfg.model,
        input: texts,
        dimensions: cfg.dims,
        encoding_format: "float",
      }),
      signal,
    });
  } catch (err) {
    throw new EmbeddingError(
      `DashScope 网络错误: ${err instanceof Error ? err.message : String(err)}`,
      "network",
    );
  }

  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new EmbeddingError(
      `DashScope 失败 [${resp.status}]: ${text.slice(0, 200)}`,
      resp.status === 401 || resp.status === 403 ? "api" : "network",
      resp.status,
    );
  }

  let body: EmbeddingResponse;
  try {
    body = (await resp.json()) as EmbeddingResponse;
  } catch {
    throw new EmbeddingError("DashScope 响应解析失败", "api");
  }

  if (!body.data || body.data.length === 0) {
    throw new EmbeddingError(`DashScope 响应异常: ${body.message ?? body.code ?? "no data"}`, "api");
  }

  // Preserve input order (the API returns an `index` per item).
  const ordered = [...body.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  return ordered.map((d) => d.embedding);
}

/** Embed a single text. */
export async function embedOne(text: string, signal?: AbortSignal): Promise<number[]> {
  const [vec] = await embed([text], signal);
  return vec;
}
