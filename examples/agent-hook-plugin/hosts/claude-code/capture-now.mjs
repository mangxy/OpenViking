/**
 * Run the Stop capture from another hook, on the transcript the payload names.
 *
 * A turn that never ends reaches no Stop hook, so PreCompact and SessionEnd
 * used to commit a session that held nothing from it. The child runs
 * synchronously (no detached worker), so every block it captured is in the
 * session by the time this resolves and the commit that follows archives it.
 *
 * Resolves with the child's parsed stdout, or null when there is no transcript
 * to read or the child could not run.
 */

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const CAPTURE_SCRIPT = fileURLToPath(new URL("../auto-capture.mjs", import.meta.url));

export function captureNow(payload) {
  if (!payload?.session_id || !payload?.transcript_path) return Promise.resolve(null);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CAPTURE_SCRIPT], {
      env: { ...process.env, OPENVIKING_WRITE_PATH_ASYNC: "0" },
      stdio: ["pipe", "pipe", "inherit"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.on("error", () => resolve(null));
    child.on("close", () => {
      try {
        resolve(JSON.parse(stdout.trim().split("\n").pop() || "null"));
      } catch {
        resolve(null);
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}
