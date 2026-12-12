import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pluginDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const hook = join(pluginDir, "scripts", "hook.mjs");
const A = "viking://user/default/memories/events/2026/11/25/a.md";
const B = "viking://user/default/memories/preferences/mengxy/b.md";
const C = "viking://agent/skills/c/SKILL.md";
// Two memories whose URIs share everything up to a space.
const D = "viking://user/default/memories/preferences/mengxy/ov recall 注入机制.md";
const E = "viking://user/default/memories/preferences/mengxy/ov 升级案.md";

// A scratch home and no config files: the hook resolves nothing from this
// machine, and its state lands under the scratch home.
function scratchEnv(dir, extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("OPENVIKING_")));
  return {
    ...env,
    HOME: dir,
    OPENVIKING_CONFIG_FILE: join(dir, "missing-ov.conf"),
    OPENVIKING_CLI_CONFIG_FILE: join(dir, "missing-ovcli.conf"),
    ...extra,
  };
}

// One server answer for the context face, or a server that judges nothing relevant.
function fakeServer(answer) {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      const result = req.url?.startsWith("/api/v1/search/search") ? answer : {};
      res.end(JSON.stringify({ status: "ok", result }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

const item = (uri) => `<memory uri="${uri}" score="0.90" detail="full" />`;

// The fake server answers from this process, so the hook must not block it.
function runHook(input, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hook, "UserPromptSubmit", "claude-code"], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`hook exited with ${code}: ${stderr}`));
      else resolve(stdout);
    });
    child.stdin.end(JSON.stringify(input));
  });
}

async function toastFor(result) {
  const dir = mkdtempSync(join(tmpdir(), "ov-recall-toast-"));
  const { server, port } = await fakeServer(result);
  try {
    const out = await runHook(
      { session_id: "recall-toast-test", hook_event_name: "UserPromptSubmit", cwd: dir,
        prompt: "月儿，仙儿昨天把 ov 升级了，召回条数对不上" },
      scratchEnv(dir, { OPENVIKING_URL: `http://127.0.0.1:${port}` }),
    );
    return JSON.parse(out);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the recall toast counts the memories a server-assembled block cites, not its one content item", async () => {
  // The same memory cited twice is one memory; two that differ only past a space are two.
  const out = await toastFor({ rendered: [item(A), item(D), item(A), item(C), item(E), item(B)].join("\n"), entries: [], digest: "", stats: {} });
  assert.equal(out.systemMessage, "OpenViking recall: 6 memories");
  assert.equal(out.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.match(out.hookSpecificOutput.additionalContext, /viking:\/\/user\/default\/memories\/events\/2026\/11\/25\/a\.md/);
});

test("a digest the server rewrote is counted by the memories its lines name", async () => {
  const out = await toastFor({
    rendered: `- 会话提交超限 来源：${A}\n- 召回按语义搜 来源：${D}\n- 提交超限的旧案 来源：${A}`,
    entries: [], digest: "", stats: { rewrite: "server" },
  });
  assert.equal(out.systemMessage, "OpenViking recall: 2 memories");
});

test("a prompt that recalls nothing gets no toast", async () => {
  const out = await toastFor({ rendered: "irrelevant", entries: [], digest: "", stats: { rewrite: "no_relevant" } });
  assert.equal(out.systemMessage, undefined);
  assert.equal(out.hookSpecificOutput, undefined);
});
