import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const require = createRequire(import.meta.url);

async function load(entry) {
  const built = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    external: ["@getpaseo/plugin", "zod"],
  });
  const module = { exports: {} };
  new Function("require", "module", "exports", built.outputFiles[0].text)(require, module, module.exports);
  return module.exports;
}

const marked = (parts) => parts.filter((part) => part.mark).map((part) => part.text);

test("ranked FTS5 search finds CJK words mid-sentence, mixed CJK+Latin text, and metadata without leaking separators", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-cjk-test-"));
  const keys = ["PASEO_HOME", "PASEO_AGENTS_HISTORY_DB", "CLAUDE_CONFIG_DIR", "CODEX_HOME"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  let stopIndexer;
  try {
    process.env.PASEO_HOME = join(root, "paseo");
    process.env.PASEO_AGENTS_HISTORY_DB = join(root, "index", "search.sqlite");
    process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
    process.env.CODEX_HOME = join(root, "codex");

    const agentsDir = join(process.env.PASEO_HOME, "agents", "fixture");
    const projectsDir = join(process.env.PASEO_HOME, "projects");
    const claudeDir = join(process.env.CLAUDE_CONFIG_DIR, "projects", "-fixture");
    await mkdir(agentsDir, { recursive: true });
    await mkdir(projectsDir, { recursive: true });
    await mkdir(claudeDir, { recursive: true });

    await writeFile(
      join(projectsDir, "workspaces.json"),
      JSON.stringify([{ workspaceId: "ws-1", cwd: "/fixture", title: "示例工作区" }]),
    );
    await writeFile(
      join(agentsDir, "cjk.json"),
      JSON.stringify({
        id: "cjk",
        provider: "claude",
        cwd: "/fixture",
        workspaceId: "ws-1",
        title: "排查重试逻辑",
        createdAt: "2026-10-01T00:00:00Z",
        persistence: { sessionId: "cjk" },
      }),
    );
    await writeFile(
      join(agentsDir, "other.json"),
      JSON.stringify({
        id: "other",
        provider: "claude",
        cwd: "/fixture",
        workspaceId: "ws-1",
        title: "无关记录",
        createdAt: "2026-10-01T00:00:00Z",
        persistence: { sessionId: "other" },
      }),
    );
    await writeFile(
      join(claudeDir, "cjk.jsonl"),
      [
        JSON.stringify({ type: "user", message: { role: "user", content: "请检查webhook重试机制，오늘 배포" } }),
        JSON.stringify({ type: "assistant", message: { role: "assistant", content: "了解、日本語テストも確認します" } }),
      ].join("\n") + "\n",
    );
    await writeFile(
      join(claudeDir, "other.jsonl"),
      JSON.stringify({ type: "user", message: { role: "user", content: "重新配置测试环境" } }) + "\n",
    );

    const indexer = await load("server/indexer.ts");
    stopIndexer = indexer.stopIndexer;
    const { rankedSearch } = await load("server/ranked-search.ts");
    const { CJK_SEP } = await load("server/fts-query.ts");

    const handle = indexer.getIndexHandle();
    assert.ok(handle, "built-in sqlite index should open");
    indexer.requestSync("test");
    for (let i = 0; i < 100 && indexer.getIndexStatus().chunks < 3; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    const search = (query) =>
      rankedSearch(
        { agentIds: ["cjk", "other"], query, mode: "ranked", regex: false, caseSensitive: false, perAgentLimit: 3 },
        handle,
        new Map(),
      );

    // 2-character Chinese word in the middle of a sentence; non-adjacent characters must not match.
    const zhHit = search("重试");
    assert.deepEqual(zhHit.matches.map((m) => m.agentId), ["cjk"]);
    assert.equal(zhHit.matches[0].metadataHit, true);
    assert.ok(zhHit.matches[0].metadataFields?.includes("title"));
    const snippet = zhHit.matches[0].snippets[0];
    assert.equal(snippet.match, "重试");
    assert.equal(`${snippet.before}${snippet.match}${snippet.after}`.includes(CJK_SEP), false);
    assert.ok(`${snippet.before}${snippet.match}${snippet.after}`.includes("오늘 배포"), "real Korean spaces are preserved");

    // Latin word sandwiched between Chinese characters with no spaces.
    const latinHit = search("webhook");
    assert.deepEqual(latinHit.matches.map((m) => m.agentId), ["cjk"]);
    assert.equal(latinHit.matches[0].snippets[0].match, "webhook");

    // Multi-word CJK + Latin query in any order.
    const mixedHit = search("重试 webhook");
    assert.deepEqual(mixedHit.matches.map((m) => m.agentId), ["cjk"]);

    // Japanese kanji + katakana and Korean hangul.
    assert.deepEqual(search("テスト").matches.map((m) => m.agentId), ["cjk"]);
    assert.deepEqual(search("배포").matches.map((m) => m.agentId), ["cjk"]);
  } finally {
    await stopIndexer?.();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("highlight and indexedWordPatterns match CJK mid-sentence and Latin sandwiched by CJK", async () => {
  const { segments, indexedWordPatterns } = await load("shared/highlight.ts");
  const ranked = (query) => ({ query, regex: false, caseSensitive: false, ranked: true });

  assert.deepEqual(marked(segments("请检查重试机制", ranked("重试"))), ["重试"]);
  assert.deepEqual(marked(segments("重新配置测试环境", ranked("重试"))), []);
  assert.deepEqual(marked(segments("检查webhook重试", ranked("webhook"))), ["webhook"]);
  assert.deepEqual(marked(segments("检查webhook重试", ranked("重试 webhook"))), ["webhook", "重试"]);
  assert.deepEqual(marked(segments("mywebhook", ranked("webhook"))), []);
  assert.deepEqual(marked(segments("检查重试webhooks", ranked("重试web"))), ["重试webhooks"]);

  const patterns = indexedWordPatterns("重试 webhook");
  assert.equal(patterns.every((re) => re.test("检查webhook重试")), true);
  assert.equal(patterns.every((re) => re.test("重新配置测试 webhook")), false);
});
