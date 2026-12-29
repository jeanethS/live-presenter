import type { AsrProvider, AsrProviderState, AsrProviderStatus } from "../asr/asr-provider.js";
import type { AudioRole } from "../audio/streams.js";
import type {
  ActiveStateSyncEvent,
  Manifest,
  ManualOverrideEvent,
  StateTransitionEvent,
  TranscriptUpdateEvent,
  Whitelist
} from "@live-presenter/contracts";
import { ActiveStateSyncTracker, type ActiveStateSyncResult } from "../state/active-state-sync.js";
import { matchLexicalDecision, normalizeTranscript } from "./lexical.js";
import { createPolarityFilter, type PolarityAssessment } from "./polarity.js";
import {
  buildRouterProviderContext,
  parseRouterProviderDecision,
  type RouterProvider,
  type RouterProviderContext
} from "./router-provider.js";

export const DEFAULT_TRANSITION_COOLDOWN_MS = 1_200;
export const DEFAULT_UNDO_BLACKLIST_MS = 9_000;
export const DEFAULT_SEMANTIC_TIMEOUT_MS = 2_500;
/** How long an UNDO blocks its node while waiting for the HUD to report what it reverted. */
export const UNDO_CONFIRMATION_MS = 1_000;

export type RouterLane = "lexical" | "semantic";

export interface RouterEngineOptions {
  readonly now?: () => number;
  readonly cooldownMs?: number;
  readonly undoBlacklistMs?: number;
  readonly semanticTimeoutMs?: number;
}

export type RouterCandidate =
  | {
      readonly action: "GOTO_NODE";
      readonly target_id: string;
      readonly phrase?: string;
      readonly confidence?: number;
      readonly source: "voice_trigger" | "node_trigger" | "semantic";
    }
  | {
      readonly action: "REVEAL_STEP";
      readonly target_id: string;
      readonly step_index: number;
      readonly phrase?: string;
      readonly confidence?: number;
      readonly source: "voice_trigger" | "step_trigger" | "semantic";
    };

export type RouterResult =
  | { readonly kind: "HOLD"; readonly lane: RouterLane; readonly reason: string }
  | { readonly kind: "UNKNOWN"; readonly lane: "semantic"; readonly reason?: string }
  | {
      readonly kind: "UNDO";
      readonly lane: "lexical";
      readonly phrase: string;
      readonly reverted_node_id?: string;
    }
  | { readonly kind: "PRELOAD"; readonly lane: RouterLane; readonly candidate: RouterCandidate };

export interface RouterSessionState {
  readonly activeNodeId?: string;
  readonly activeStepIndex: number;
  readonly pinned: boolean;
  readonly activeQaId?: string;
  readonly undoNodeId?: string;
  readonly cooldownUntilMs: number;
  readonly asrState: AsrProviderState;
  readonly safeHold: boolean;
  readonly safeHoldReason?: string;
}

export type ManualOverrideResult =
  | { readonly accepted: true; readonly action: "PIN_NODE"; readonly target_id: string }
  | {
      readonly accepted: true;
      readonly action: "FORCE_GOTO";
      readonly event: Extract<StateTransitionEvent, { type: "GOTO_NODE" }>;
    }
  | { readonly accepted: true; readonly action: "DISMISS_QA" }
  | {
      readonly accepted: true;
      readonly action: "UNDO_LAST_TRANSITION";
      readonly reverted_node_id?: string;
    }
  | { readonly accepted: false; readonly reason: "NOT_WHITELISTED" };

export interface RouterEvaluateOptions {
  readonly atMs?: number;
  readonly segmentId?: string;
  readonly isFinal?: boolean;
  readonly role?: AudioRole;
}

interface SegmentLexicalState {
  lastNormalizedText: string;
  finalized: boolean;
  hasTriggered: boolean;
  undoEmitted: boolean;
  activeCandidateKey: string | undefined;
}

const MAX_TRACKED_SEGMENTS = 64;

class RouterProviderTimeoutError extends Error {
  constructor() {
    super("RouterProvider timed out");
    this.name = "RouterProviderTimeoutError";
  }
}

/**
 * Lane B stability controller (R-RT-02…R-RT-11, D-01/D-02):
 * - accepts authoritative active state from Lane A (`ACTIVE_STATE_SYNC`)
 * - runs the lexical lane and optional semantic `RouterProvider`
 * - applies cooldown, UNDO blacklist, pin suppression, whitelist gate and
 *   fail-safe `HOLD` on provider errors/timeouts
 * - returns PRELOAD candidates only; confirmation remains in Lane A HUD
 */
export class RouterEngine {
  private readonly tracker: ActiveStateSyncTracker;
  private readonly now: () => number;
  private readonly cooldownMs: number;
  private readonly undoBlacklistMs: number;
  private readonly semanticTimeoutMs: number;
  private readonly blacklistUntilByNode = new Map<string, number>();
  private readonly segmentStates = new Map<string, SegmentLexicalState>();

  private activeNodeId: string | undefined;
  private activeStepIndex = 0;
  private pinned = false;
  private activeQaId: string | undefined;
  private undoNodeId: string | undefined;
  /** UNDO already sent to the HUD whose result is not known yet. */
  private pendingUndo: { readonly nodeId: string; readonly untilMs: number } | undefined;
  private readonly assessPolarity: (transcript: string) => PolarityAssessment;
  private cooldownUntilMs = 0;
  private asrState: AsrProviderState = "listening";
  private safeHold = false;
  private safeHoldReason: string | undefined;

  constructor(
    private readonly manifest: Manifest,
    private readonly whitelist: Whitelist,
    options: RouterEngineOptions = {}
  ) {
    this.now = options.now ?? Date.now;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_TRANSITION_COOLDOWN_MS;
    this.undoBlacklistMs = options.undoBlacklistMs ?? DEFAULT_UNDO_BLACKLIST_MS;
    this.semanticTimeoutMs = options.semanticTimeoutMs ?? DEFAULT_SEMANTIC_TIMEOUT_MS;
    if (!Number.isFinite(this.cooldownMs) || this.cooldownMs < 0) {
      throw new RangeError("cooldownMs must be a non-negative finite number");
    }
    if (!Number.isFinite(this.undoBlacklistMs) || this.undoBlacklistMs < 0) {
      throw new RangeError("undoBlacklistMs must be a non-negative finite number");
    }
    if (!Number.isFinite(this.semanticTimeoutMs) || this.semanticTimeoutMs <= 0) {
      throw new RangeError("semanticTimeoutMs must be a positive finite number");
    }
    this.assessPolarity = createPolarityFilter(manifest);
    this.tracker = new ActiveStateSyncTracker(whitelist);
  }

  getState(): RouterSessionState {
    return {
      ...(this.activeNodeId === undefined ? {} : { activeNodeId: this.activeNodeId }),
      activeStepIndex: this.activeStepIndex,
      pinned: this.pinned,
      ...(this.activeQaId === undefined ? {} : { activeQaId: this.activeQaId }),
      ...(this.undoNodeId === undefined ? {} : { undoNodeId: this.undoNodeId }),
      cooldownUntilMs: this.cooldownUntilMs,
      asrState: this.asrState,
      safeHold: this.safeHold,
      ...(this.safeHoldReason === undefined ? {} : { safeHoldReason: this.safeHoldReason })
    };
  }

  /**
   * R-AU-07 / R-RT-10: enters safe-hold mode when the ASR provider reports
   * `degraded`, suppressing automatic candidates while keeping UNDO and manual
   * controls active. Recovery occurs only when the provider returns to
   * `listening`, preserving existing cooldown, UNDO blacklist and pin state.
   */
  handleAsrStatus(status: AsrProviderStatus): void {
    this.asrState = status.state;
    if (status.state === "degraded") {
      this.safeHold = true;
      this.safeHoldReason = status.reason ?? "ASR_DEGRADED";
      return;
    }
    if (status.state === "listening") {
      this.safeHold = false;
      this.safeHoldReason = undefined;
    }
  }

  bindAsrProvider(provider: Pick<AsrProvider, "onStatus">): () => void {
    return provider.onStatus((status) => {
      this.handleAsrStatus(status);
    });
  }

  isInSafeHold(): boolean {
    return this.safeHold;
  }

  /**
   * Manual override controls remain active even while ASR is degraded or
   * router is in safe-hold (R-AU-07, R-CI-03).
   */
  applyManualOverride(
    event: ManualOverrideEvent,
    atMs: number = this.now(),
    transitionMs = 450
  ): ManualOverrideResult {
    if (event.type === "PIN_NODE") {
      if (!this.whitelist.hasNode(event.target_id)) {
        return { accepted: false, reason: "NOT_WHITELISTED" };
      }
      this.pinned = true;
      return { accepted: true, action: "PIN_NODE", target_id: event.target_id };
    }
    if (event.type === "FORCE_GOTO") {
      if (!this.whitelist.hasNode(event.target_id)) {
        return { accepted: false, reason: "NOT_WHITELISTED" };
      }
      return {
        accepted: true,
        action: "FORCE_GOTO",
        event: {
          type: "GOTO_NODE",
          target_id: event.target_id,
          transition_ms: Math.max(0, transitionMs)
        }
      };
    }
    if (event.type === "DISMISS_QA") {
      this.activeQaId = undefined;
      return { accepted: true, action: "DISMISS_QA" };
    }
    const targetNode = event.target_id ?? this.activeNodeId;
    if (event.target_id !== undefined && !this.whitelist.hasNode(event.target_id)) {
      return { accepted: false, reason: "NOT_WHITELISTED" };
    }
    if (targetNode !== undefined && this.whitelist.hasNode(targetNode)) {
      this.expectUndo(targetNode, atMs);
    }
    return {
      accepted: true,
      action: "UNDO_LAST_TRANSITION",
      ...(targetNode === undefined ? {} : { reverted_node_id: targetNode })
    };
  }

  applyActiveStateSync(event: ActiveStateSyncEvent, atMs: number = this.now()): ActiveStateSyncResult {
    const result = this.tracker.apply(event);
    if (!result.accepted) {
      return result;
    }
    const hadState = this.activeNodeId !== undefined;
    const stateChanged =
      hadState &&
      (this.activeNodeId !== event.active_node_id || this.activeStepIndex !== event.active_step_index);
    if (stateChanged) {
      this.cooldownUntilMs = Math.max(this.cooldownUntilMs, atMs + this.cooldownMs);
    }
    this.activeNodeId = event.active_node_id;
    this.activeStepIndex = event.active_step_index;
    this.pinned = event.pinned;
    this.activeQaId = event.active_qa_id;
    this.undoNodeId = event.undo_node_id;
    this.settleUndo(event, atMs);
    return result;
  }

  noteTransitionCompleted(atMs: number = this.now()): void {
    this.cooldownUntilMs = Math.max(this.cooldownUntilMs, atMs + this.cooldownMs);
  }

  blacklistNode(nodeId: string, atMs: number = this.now()): void {
    const existing = this.blacklistUntilByNode.get(nodeId) ?? 0;
    this.blacklistUntilByNode.set(nodeId, Math.max(existing, atMs + this.undoBlacklistMs));
  }

  isInCooldown(atMs: number = this.now()): boolean {
    return atMs < this.cooldownUntilMs;
  }

  isBlacklisted(nodeId: string, atMs: number = this.now()): boolean {
    if (this.pendingUndo?.nodeId === nodeId && atMs < this.pendingUndo.untilMs) {
      return true;
    }
    const until = this.blacklistUntilByNode.get(nodeId);
    if (until === undefined) {
      return false;
    }
    if (until <= atMs) {
      this.blacklistUntilByNode.delete(nodeId);
      return false;
    }
    return true;
  }

  evaluateTranscript(
    frame: TranscriptUpdateEvent,
    options: Pick<RouterEvaluateOptions, "atMs" | "role"> = {}
  ): RouterResult {
    return this.evaluateLexical(frame.text, {
      ...(options.atMs === undefined ? {} : { atMs: options.atMs }),
      ...(options.role === undefined ? {} : { role: options.role }),
      segmentId: frame.segment_id,
      isFinal: frame.is_final
    });
  }

  evaluateLexical(transcript: string, options: RouterEvaluateOptions = {}): RouterResult {
    if (options.role !== undefined && options.role !== "mic_presenter") {
      throw new Error(
        `Role isolation violation: ${options.role} cannot drive presenter nodes or steps (R-AU-01/R-AU-02)`
      );
    }
    const atMs = options.atMs ?? this.now();
    const segmentId = options.segmentId;
    const isFinal = options.isFinal;
    let segment: SegmentLexicalState | undefined;

    if (segmentId !== undefined) {
      segment = this.segmentStates.get(segmentId);
      if (segment?.finalized === true && isFinal === false) {
        return { kind: "HOLD", lane: "lexical", reason: "FINALIZED_SEGMENT" };
      }
      const normalized = normalizeTranscript(transcript);
      if (segment !== undefined && isFinal === false && normalized === segment.lastNormalizedText) {
        return { kind: "HOLD", lane: "lexical", reason: "DUPLICATE_PARTIAL" };
      }
      if (segment === undefined) {
        segment = this.createSegmentState(segmentId, normalized);
      } else {
        segment.lastNormalizedText = normalized;
      }
      if (isFinal === true) {
        segment.finalized = true;
      }
    }

    const decision = matchLexicalDecision(
      this.manifest,
      this.whitelist,
      transcript,
      this.activeNodeId,
      this.activeStepIndex
    );

    if (decision.kind === "HOLD") {
      if (segment?.activeCandidateKey !== undefined) {
        segment.activeCandidateKey = undefined;
        return { kind: "HOLD", lane: "lexical", reason: "PARTIAL_RETRACTED" };
      }
      return { kind: "HOLD", lane: "lexical", reason: "NO_MATCH" };
    }
    if (decision.kind === "UNDO") {
      if (isFinal === false) {
        return { kind: "HOLD", lane: "lexical", reason: "PARTIAL_UNDO_DEFERRED" };
      }
      if (segment?.undoEmitted === true) {
        return { kind: "HOLD", lane: "lexical", reason: "SEGMENT_ALREADY_TRIGGERED" };
      }
      if (segment !== undefined) {
        segment.undoEmitted = true;
        segment.hasTriggered = true;
        segment.activeCandidateKey = undefined;
      }
      const revertedNodeId = this.activeNodeId;
      if (revertedNodeId !== undefined) {
        this.expectUndo(revertedNodeId, atMs);
      }
      return {
        kind: "UNDO",
        lane: "lexical",
        phrase: decision.phrase,
        ...(revertedNodeId === undefined ? {} : { reverted_node_id: revertedNodeId })
      };
    }

    if (segment?.hasTriggered === true) {
      return { kind: "HOLD", lane: "lexical", reason: "SEGMENT_ALREADY_TRIGGERED" };
    }

    if (this.safeHold) {
      return { kind: "HOLD", lane: "lexical", reason: "ASR_SAFE_HOLD" };
    }

    if (this.pinned) {
      return { kind: "HOLD", lane: "lexical", reason: "PINNED" };
    }

    if (decision.candidate.action === "GOTO_NODE") {
      const targetId = decision.candidate.target_id;
      if (!this.whitelist.hasNode(targetId)) {
        return { kind: "HOLD", lane: "lexical", reason: "NOT_WHITELISTED" };
      }
      const suppression = this.suppressionReason(targetId, atMs);
      if (suppression !== undefined) {
        return { kind: "HOLD", lane: "lexical", reason: suppression };
      }
      if (segment !== undefined) {
        segment.hasTriggered = true;
        segment.activeCandidateKey = `GOTO_NODE:${targetId}`;
      }
      return {
        kind: "PRELOAD",
        lane: "lexical",
        candidate: {
          action: "GOTO_NODE",
          target_id: targetId,
          phrase: decision.candidate.phrase,
          source: decision.candidate.source
        }
      };
    }

    const targetId = decision.candidate.target_id;
    const stepIndex = decision.candidate.step_index;
    if (!this.whitelist.hasNode(targetId) || !this.whitelist.hasStep(targetId, stepIndex)) {
      return { kind: "HOLD", lane: "lexical", reason: "NOT_WHITELISTED" };
    }
    const suppression = this.suppressionReason(targetId, atMs);
    if (suppression !== undefined) {
      return { kind: "HOLD", lane: "lexical", reason: suppression };
    }
    if (segment !== undefined) {
      segment.hasTriggered = true;
      segment.activeCandidateKey = `REVEAL_STEP:${targetId}:${stepIndex}`;
    }
    return {
      kind: "PRELOAD",
      lane: "lexical",
      candidate: {
        action: "REVEAL_STEP",
        target_id: targetId,
        step_index: stepIndex,
        phrase: decision.candidate.phrase,
        source: decision.candidate.source
      }
    };
  }

  async evaluateSemantic(
    provider: RouterProvider,
    transcriptSentences: readonly string[],
    options: RouterEvaluateOptions = {}
  ): Promise<RouterResult> {
    if (options.role !== undefined && options.role !== "mic_presenter") {
      throw new Error(
        `Role isolation violation: ${options.role} cannot drive presenter nodes or steps (R-AU-01/R-AU-02)`
      );
    }
    const atMs = options.atMs ?? this.now();
    if (this.safeHold) {
      return { kind: "HOLD", lane: "semantic", reason: "ASR_SAFE_HOLD" };
    }
    if (this.pinned) {
      return { kind: "HOLD", lane: "semantic", reason: "PINNED" };
    }
    if (this.isInCooldown(atMs)) {
      return { kind: "HOLD", lane: "semantic", reason: "COOLDOWN" };
    }
    const sentences = transcriptSentences.filter((sentence) => sentence.trim().length > 0);
    const polarity = this.assessPolarity(sentences.at(-1) ?? "");
    if (polarity.hold) {
      return { kind: "HOLD", lane: "semantic", reason: "NEGATED_OR_DEFERRED" };
    }
    // Earlier negated sentences would still tempt an over-eager model (`R-RT-06`).
    const context = this.buildSemanticContext(
      sentences.filter((sentence) => !this.assessPolarity(sentence).hold)
    );
    if (context.transcriptWindow.length === 0) {
      return { kind: "HOLD", lane: "semantic", reason: "NO_TRANSCRIPT" };
    }

    let rawDecision: unknown;
    const controller = new AbortController();
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeoutError = new RouterProviderTimeoutError();
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        controller.abort();
        reject(timeoutError);
      }, this.semanticTimeoutMs);
    });

    try {
      const providerPromise = provider.decide(context, { signal: controller.signal });
      rawDecision = await Promise.race([providerPromise, timeoutPromise]);
    } catch (error) {
      return {
        kind: "HOLD",
        lane: "semantic",
        reason: error === timeoutError ? "PROVIDER_TIMEOUT" : "PROVIDER_ERROR"
      };
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
    }

    const decision = parseRouterProviderDecision(rawDecision);
    if (decision === null) {
      return { kind: "HOLD", lane: "semantic", reason: "INVALID_PROVIDER_DECISION" };
    }
    if (decision.decision === "HOLD") {
      return { kind: "HOLD", lane: "semantic", reason: decision.reason ?? "HOLD" };
    }
    if (decision.decision === "UNKNOWN") {
      return {
        kind: "UNKNOWN",
        lane: "semantic",
        ...(decision.reason === undefined ? {} : { reason: decision.reason })
      };
    }

    if (decision.decision === "ADVANCE_NODE") {
      const targetId = decision.target_id;
      if (!this.whitelist.hasNode(targetId)) {
        return { kind: "HOLD", lane: "semantic", reason: "NOT_WHITELISTED" };
      }
      if (polarity.negatedNodeIds.has(targetId)) {
        return { kind: "HOLD", lane: "semantic", reason: "NEGATED_TARGET" };
      }
      const suppression = this.suppressionReason(targetId, atMs);
      if (suppression !== undefined) {
        return { kind: "HOLD", lane: "semantic", reason: suppression };
      }
      return {
        kind: "PRELOAD",
        lane: "semantic",
        candidate: {
          action: "GOTO_NODE",
          target_id: targetId,
          confidence: decision.confidence,
          source: "semantic"
        }
      };
    }

    const targetNodeId = decision.target_id ?? this.activeNodeId;
    if (targetNodeId === undefined) {
      return { kind: "HOLD", lane: "semantic", reason: "NO_ACTIVE_NODE" };
    }
    if (this.activeNodeId === undefined || targetNodeId !== this.activeNodeId) {
      return { kind: "HOLD", lane: "semantic", reason: "NOT_ACTIVE_NODE" };
    }
    if (!this.whitelist.hasNode(targetNodeId) || !this.whitelist.hasStep(targetNodeId, decision.step_index)) {
      return { kind: "HOLD", lane: "semantic", reason: "NOT_WHITELISTED" };
    }
    const suppression = this.suppressionReason(targetNodeId, atMs);
    if (suppression !== undefined) {
      return { kind: "HOLD", lane: "semantic", reason: suppression };
    }
    return {
      kind: "PRELOAD",
      lane: "semantic",
      candidate: {
        action: "REVEAL_STEP",
        target_id: targetNodeId,
        step_index: decision.step_index,
        confidence: decision.confidence,
        source: "semantic"
      }
    };
  }

  buildSemanticContext(transcriptSentences: readonly string[]): RouterProviderContext {
    return buildRouterProviderContext(this.manifest, {
      transcriptSentences,
      ...(this.activeNodeId === undefined ? {} : { activeNodeId: this.activeNodeId }),
      activeStepIndex: this.activeStepIndex
    });
  }

  /**
   * The HUD owns the undo history, so only its next state says whether the undo
   * left the node or just a step or card inside it. Until then the node is
   * blocked briefly, because the usual case is leaving it.
   */
  private expectUndo(nodeId: string, atMs: number): void {
    this.pendingUndo = { nodeId, untilMs: atMs + UNDO_CONFIRMATION_MS };
  }

  /** Applies the `R-RT-07` block only when an undo changed the active node, as the HUD does. */
  private settleUndo(event: ActiveStateSyncEvent, atMs: number): void {
    const pending = this.pendingUndo;
    this.pendingUndo = undefined;
    const revertedNodeId =
      event.undo_node_id ??
      (pending !== undefined && atMs < pending.untilMs ? pending.nodeId : undefined);
    if (revertedNodeId !== undefined && revertedNodeId !== event.active_node_id) {
      this.blacklistNode(revertedNodeId, atMs);
    }
  }

  private createSegmentState(segmentId: string, normalizedText: string): SegmentLexicalState {
    if (this.segmentStates.size >= MAX_TRACKED_SEGMENTS) {
      const oldestKey = this.segmentStates.keys().next().value;
      if (oldestKey !== undefined) {
        this.segmentStates.delete(oldestKey);
      }
    }
    const state: SegmentLexicalState = {
      lastNormalizedText: normalizedText,
      finalized: false,
      hasTriggered: false,
      undoEmitted: false,
      activeCandidateKey: undefined
    };
    this.segmentStates.set(segmentId, state);
    return state;
  }

  private suppressionReason(targetNodeId: string, atMs: number): string | undefined {
    if (this.isBlacklisted(targetNodeId, atMs)) {
      return "UNDO_BLACKLIST";
    }
    if (this.isInCooldown(atMs)) {
      return "COOLDOWN";
    }
    return undefined;
  }
}
