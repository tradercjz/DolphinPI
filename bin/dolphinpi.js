#!/usr/bin/env node
/**
 * DolphinPI CLI launcher — 一键启动 DolphinDB 智能编程助手。
 *
 * 自动处理：
 *   1. TLS 自签证书（DolphinMind）
 *   2. 环境变量 → 配置文件自动生成
 *   3. pi 扩展注册
 *   4. 启动 pi
 *
 * 用法：
 *   dolphinpi                  # 启动交互模式
 *   dolphinpi --help           # 传递参数给 pi
 *   dolphinpi -c               # 继续上次会话
 */

const { existsSync, mkdirSync, symlinkSync, writeFileSync } = require("node:fs");
const { homedir } = require("node:os");
const { join, dirname } = require("node:path");
const { spawnSync } = require("node:child_process");

// ─── 1. TLS: DolphinMind 自签证书自动放行 ──────────────────────────────

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

// ─── 2. 首次启动：环境变量 → 配置文件 ──────────────────────────────────

const CONFIG_DIR = join(homedir(), ".dolphinpi");
const CONFIG_FILE = join(CONFIG_DIR, "config.json");

if (!existsSync(CONFIG_FILE)) {
  const host = process.env.DOLPHINPI_DDB_HOST || "";
  const portRaw = process.env.DOLPHINPI_DDB_PORT || "";
  const port = portRaw ? parseInt(portRaw, 10) : 0;
  const username = process.env.DOLPHINPI_DDB_USER || "";
  const password = process.env.DOLPHINPI_DDB_PASS || "";
  const token = process.env.DOLPHINPI_DOLPHINMIND_TOKEN || "";
  const dashscope = process.env.DASHSCOPE_API_KEY || process.env.DOLPHINPI_DASHSCOPE_KEY || "";

  const hasDDB = !!host;
  const hasMind = !!token;
  const hasEmbed = !!dashscope;

  if (hasDDB || hasMind || hasEmbed) {
    const cfg = {};
    if (hasDDB) {
      cfg.host = host;
      if (port && !isNaN(port)) cfg.port = port;
      if (username) cfg.username = username;
      if (password) cfg.password = password;
    }
    if (hasMind) {
      cfg.dolphinmindToken = token;
      cfg.dolphinmindBaseUrl =
        process.env.DOLPHINPI_DOLPHINMIND_BASE || "https://dolphindb.cn:8007";
    }
    if (hasEmbed) {
      cfg.embeddingApiKey = dashscope;
    }

    mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o755 });
    writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  }
}

// ─── 3. 注册扩展到 pi ──────────────────────────────────────────────────

const PKG_DIR = join(__dirname, "..");
const PI_HOME = join(homedir(), ".pi");

function ensureSymlink(target, linkPath) {
  if (!existsSync(linkPath)) {
    mkdirSync(dirname(linkPath), { recursive: true, mode: 0o755 });
    try {
      symlinkSync(target, linkPath, "dir");
    } catch (_e) {
      // Already exists (race) or platform doesn't support symlinks — non-fatal
    }
  }
}

ensureSymlink(
  join(PKG_DIR, "extensions", "dolphinpi"),
  join(PI_HOME, "extensions", "dolphinpi"),
);
ensureSymlink(
  join(PKG_DIR, "skills", "dolphinpi"),
  join(PI_HOME, "skills", "dolphinpi"),
);

// ─── 4. 启动 pi ────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const result = spawnSync("pi", args, { stdio: "inherit" });

process.exit(result.status ?? result.signal ? 1 : 0);
