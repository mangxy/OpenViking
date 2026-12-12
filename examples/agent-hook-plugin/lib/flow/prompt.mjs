/**
 * A user prompt: recall for it, and deliver what an earlier event that could
 * not reach the model left waiting (the profile, the session-history note).
 */

import {
  readHookState,
  recallDetailsForPrompt,
  stableHash,
  withAgentHookLock,
  writeHookState,
} from "../agent-hook-runtime.mjs";
import { isCaptureEnabled } from "../capture-utils.mjs";
import { appendNote } from "./notes.mjs";
import { deliverPointer } from "./pointer.mjs";
import { archiveBlock, contextBlock, profileBlock } from "./start.mjs";

const DUPLICATE_PROMPT_MS = 500;

// mengxy-patch 刀5: the recall toast counts the memories the block cites. A
// server-assembled block is one rendered unit whatever it holds (its
// `contentCount` is 1), so its count is one per <memory> element — what the
// usage footer counts — or for a digest the distinct URIs its lines name, as
// the claude-code host's statusline snapshot does.
const RECALLED_URI = /viking:\/\/[^\s<>"')\]]+/g;

function recalledCount(recall, block) {
  if (recall.stage !== "server_assembled") {
    return (Number(recall.contentCount) || 0) + (Number(recall.hintCount) || 0);
  }
  // The URIs are counted outside the elements, where one with a space in it
  // is cut at the space — the elements are what keep two of those apart.
  return (block.match(/<memory\s/g) || []).length
    || new Set(block.match(RECALLED_URI) || []).size;
}

export async function promptSubmit(ctx) {
  const { host, read, logError } = ctx;
  const prompt = read.prompt || "";
  if (!prompt) return {};
  let recallToast = null;
  const context = await withAgentHookLock(host.id, ctx.stateKey, async (stateFile) => {
    const state = await readHookState(host.id, ctx.stateKey);
    const promptHash = stableHash(prompt);
    const now = Date.now();
    const duplicate = read.eventId
      ? state.promptEventId === read.eventId
      : state.promptHash === promptHash && now - Number(state.promptAt || 0) < DUPLICATE_PROMPT_MS;
    if (duplicate) return "";

    const parts = [];
    const firstPrompt = host.facts?.profileAt === "firstPrompt";
    let profileInjected = Boolean(state.profileInjected);
    // A host without a compaction event names its latest compaction here.
    const { compaction } = read;
    let profileStale = Boolean(state.profileStale)
      || (compaction !== undefined && compaction !== state.profileCompaction);
    if (profileStale || (firstPrompt && !profileInjected)) {
      const profile = await profileBlock(ctx);
      if (profile) {
        parts.push(profile);
        profileInjected = true;
        profileStale = false;
      }
    }

    if (state.archivePending) {
      const max = Number(ctx.cfg.sessionStartMaxBytes) || 0;
      const archive = await archiveBlock(ctx, Math.floor(max / 2), true).catch(() => "");
      if (archive) parts.push(contextBlock("session-start", archive));
    }

    let recallBlock = state.promptHash === promptHash ? state.recallBlock : "";
    if (!recallBlock) {
      const recall = await recallDetailsForPrompt(ctx.fetchJSON, ctx.cfg, prompt, ctx.cwd, ctx.log, {
        sessionId: ctx.sessionId,
        runCompressor: await host.compress?.(ctx.cfg, ctx.log, ctx),
      }).catch((error) => {
        logError("recall", error);
        return { block: "", stage: "error" };
      });
      recallBlock = recall.block || null;
      ctx.outcome.recall = { ...recall, block: undefined, latencyMs: Date.now() - now };
      // mengxy-patch 刀5: "OpenViking recall: N memories" next to the injection.
      // Opt-out via OPENVIKING_TOAST=0; a failed recall shows its error instead.
      if (ctx.cfg.toast && recallBlock) {
        recallToast = recall.error || `OpenViking recall: ${recalledCount(recall, recallBlock)} memories`;
      }
    }
    if (recallBlock) parts.push(recallBlock);

    const delivered = deliverPointer(ctx, state);
    if (delivered.pointer) parts.push(delivered.pointer);
    if (read.note && isCaptureEnabled(ctx.cfg)) await appendNote(stateFile, read.note, now);

    await writeHookState(host.id, ctx.stateKey, {
      ...delivered.state,
      promptHash,
      promptEventId: read.eventId || "",
      promptAt: now,
      recallBlock,
      profileStale,
      archivePending: undefined,
      ...(compaction !== undefined ? { profileCompaction: compaction } : {}),
      ...(firstPrompt ? { profileInjected } : {}),
    });
    return parts.join("\n\n");
  });
  return context ? { context, ...(recallToast ? { toast: recallToast } : {}) } : {};
}
