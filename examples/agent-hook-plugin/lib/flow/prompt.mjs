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
    const state = await readHookState(host.id, ctx.stateKey, ctx.cfg);
    const counterpart = host.facts?.peer === "counterpart";
    const peerId = ctx.peer?.peerId || "";
    const promptHash = stableHash(counterpart ? `${peerId}\0${prompt}` : prompt);
    const now = Date.now();
    const duplicate = read.eventId
      ? state.promptEventId === read.eventId && (!counterpart || state.promptPeer === peerId)
      : state.promptHash === promptHash && now - Number(state.promptAt || 0) < DUPLICATE_PROMPT_MS;
    const { compaction } = read;
    const compacted = compaction !== undefined && compaction !== state.profileCompaction;
    if (duplicate && !state.profileStale && !compacted) return "";

    const parts = [];
    const firstPrompt = host.facts?.profileAt === "firstPrompt";
    let profileInjected = Boolean(state.profileInjected);
    // A host without a compaction event names its latest compaction here.
    let profileStale = Boolean(state.profileStale) || compacted;
    const profiledPeers = new Set(compacted ? [] : state.profiledPeers || []);
    const profiles = async () => {
      const blocks = [];
      if (profileStale || (firstPrompt && !profileInjected)) {
        const profile = await profileBlock(ctx);
        if (profile) {
          blocks.push(profile);
          profileInjected = true;
          profileStale = false;
        }
      }
      if (counterpart && peerId && !profiledPeers.has(peerId)) {
        const profile = await profileBlock(ctx, { peerOnly: true, userOnly: false });
        if (profile) {
          blocks.push(profile);
          profiledPeers.add(peerId);
        }
      }
      return blocks;
    };
    const recall = async () => {
      if (state.promptHash === promptHash && state.recallBlock) return state.recallBlock;
      const details = await recallDetailsForPrompt(ctx.fetchJSON, ctx.cfg, prompt, ctx.cwd, ctx.log, {
        sessionId: ctx.sessionId,
        peer: ctx.peer,
        strictPeerScope: counterpart || host.facts?.strictPeerScope,
        runCompressor: await host.compress?.(ctx.cfg, ctx.log, ctx),
      }).catch((error) => {
        logError("recall", error);
        return { block: "", stage: "error" };
      });
      ctx.outcome.recall = { ...details, block: undefined, latencyMs: Date.now() - now };
      // mengxy-patch 刀5: "OpenViking recall: N memories" next to the injection.
      // Opt-out via OPENVIKING_TOAST=0; a failed recall shows its error instead.
      const block = details.block || null;
      if (ctx.cfg.toast && block) {
        recallToast = details.error || `OpenViking recall: ${recalledCount(details, block)} memories`;
      }
      return block;
    };
    const [profileBlocks, archive, recallBlock] = await Promise.all([
      profiles(),
      state.archivePending
        ? archiveBlock(ctx, Math.floor((Number(ctx.cfg.sessionStartMaxBytes) || 0) / 2), true).catch(() => "")
        : "",
      recall(),
    ]);
    parts.push(...profileBlocks);
    if (archive) parts.push(contextBlock("session-start", archive));
    if (recallBlock) parts.push(recallBlock);

    const delivered = deliverPointer(ctx, state);
    if (delivered.pointer) parts.push(delivered.pointer);
    if (read.note && isCaptureEnabled(ctx.cfg)) await appendNote(stateFile, read.note, now);

    await writeHookState(host.id, ctx.stateKey, {
      ...delivered.state,
      promptHash,
      promptEventId: read.eventId || "",
      promptAt: now,
      ...(counterpart ? { promptPeer: peerId, profiledPeers: [...profiledPeers] } : {}),
      recallBlock,
      profileStale,
      archivePending: undefined,
      ...(compaction !== undefined ? { profileCompaction: compaction } : {}),
      ...(firstPrompt ? { profileInjected } : {}),
    }, ctx.cfg);
    return parts.join("\n\n");
  }, { hookStateDir: ctx.cfg.hookStateDir });
  return context ? { context, ...(recallToast ? { toast: recallToast } : {}) } : {};
}
