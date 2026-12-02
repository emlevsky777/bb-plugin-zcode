import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { Snapshot } from './native.ts';
import type { BbSkill } from './bb-skills.ts';

// Stored with bb's own native session, never in HOME/configuration. Prepared
// is provably unsent; dispatched stays uncertain until a native fact resolves it.
export class SessionKnowledge {
  private state: { block: string; commandId: string | null; commandPhase?: 'prepared' | 'dispatched' | 'accepted' | null; clientRequestId?: string | undefined; acceptanceReported?: boolean; recoveryContinued?: boolean; delivered: boolean; everDelivered: boolean; skills: BbSkill[]; frozen: boolean; compacts: string[]; needsReconcile: boolean };
  private file: string | undefined;
  constructor(file?: string) {
    this.file = file;
    this.state = file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { block: '', commandId: null, delivered: false, everDelivered: false, skills: [], frozen: false, compacts: [], needsReconcile: false };
  }
  get delivered() { return this.state.delivered; }
  get started() { return this.state.frozen; }
  get skills() { return this.state.skills; }
  get needsReconcile() { return this.state.needsReconcile; }
  // BB retries have a new request ID and no retry-of field on this wire.
  // A native acceptance cannot establish what an incoming hidden input means.
  checkInput(clientRequestId: string, hidden: boolean) {
    if (!this.state.everDelivered || !this.state.clientRequestId || this.state.acceptanceReported || this.state.recoveryContinued) return;
    if (clientRequestId === this.state.clientRequestId) throw Error('This BB request was already accepted by ZCode; no input sent again');
    if (hidden)
      throw Error('ZCode accepted the first input but its acceptance was not reported to BB. This hidden input has no retry correlation; no input sent. Check the retained native history before starting a new BB thread.');
  }
  reported(clientRequestId: string) {
    if (this.state.clientRequestId === clientRequestId && !this.state.acceptanceReported) { this.state.acceptanceReported = true; this.save(); }
  }
  continued(clientRequestId: string) {
    if (this.state.everDelivered && this.state.clientRequestId && this.state.clientRequestId !== clientRequestId && !this.state.recoveryContinued) {
      this.state.recoveryContinued = true; this.save();
    }
  }
  get firstInput() {
    return this.state.everDelivered ? { phase: 'accepted' as const, id: this.state.commandId } :
      { phase: this.state.commandId ? this.state.commandPhase ?? 'dispatched' : 'unsent' as const, id: this.state.commandId };
  }
  dispatching(id: string) {
    if (this.state.commandId === id && !this.state.delivered) { this.state.commandPhase = 'dispatched'; this.save(); }
  }
  accepted(id: string) {
    if (this.state.commandId === id && !this.state.delivered) {
      this.state.commandPhase = 'accepted'; this.state.delivered = true; this.state.everDelivered = true; this.save();
    }
  }
  inherit(messages: unknown[], block: string, skills: BbSkill[]) {
    if (this.state.frozen) return;
    const retained = !block || activeNativeMessages(messages).some(message => {
      const parts = (message as { parts?: { type?: string; text?: string; ignored?: boolean }[] }).parts;
      return parts?.filter(part => part.type === 'text' && !part.ignored).map(part => part.text ?? '').join('').includes(block);
    });
    if (retained) {
      this.state = { block, skills, commandId: null, delivered: true, everDelivered: true, frozen: true, compacts: [], needsReconcile: false };
      this.save();
    }
  }
  observe(snapshot: Snapshot) {
    let changed = false;
    if (this.state.commandId && !this.state.delivered && snapshot.rows.window.some(r => r.kind === 'turnHeader' && r.sourceCommandId === this.state.commandId)) {
      this.state.commandPhase = 'accepted'; this.state.delivered = true; this.state.everDelivered = true; changed = true;
    }
    for (const row of snapshot.rows.window) {
      if (row.kind !== 'timelineMarker') continue;
      const marker = row.marker as Record<string, unknown> | undefined;
      if (marker?.type !== 'compact' || marker.status !== 'success') continue;
      const key = `${row.turnId}:${row.rowId}`;
      if (this.state.compacts.includes(key)) continue;
      this.state.compacts.push(key); changed = true;
      if (this.state.frozen && this.state.block) this.state.needsReconcile = true;
    }
    if (changed) this.save();
  }
  reconcile(messages: unknown[]) {
    const retained = activeNativeMessages(messages).some(m => {
      const parts = (m as { parts?: { type?: string; text?: string; ignored?: boolean }[] }).parts;
      return parts?.filter(p => p.type === 'text' && !p.ignored).map(p => p.text ?? '').join('').includes(this.state.block);
    });
    if (!retained) { this.state.commandId = null; this.state.delivered = false; }
    this.state.needsReconcile = false; this.save();
    return retained;
  }
  prepare(id: string, block: string, text: string, skills: BbSkill[] = [], clientRequestId?: string) {
    if (this.state.delivered) return text;
    if (this.state.commandId) return text; // Never repeat an uncertain prefix.
    if (this.state.frozen) { block = this.state.block; skills = this.state.skills; }
    this.state = { ...this.state, block, commandId: id, commandPhase: 'prepared', ...(this.state.everDelivered ? {} : { clientRequestId, acceptanceReported: false, recoveryContinued: false }), delivered: false, skills, frozen: true }; this.save();
    return block ? block + '\n\n' + text : text;
  }
  rejected(id: string) {
    if (this.state.commandId === id && !this.state.delivered) { this.state.commandId = null; this.state.commandPhase = null; if (!this.state.everDelivered) this.state.frozen = false; this.save(); }
  }
  private save() {
    if (!this.file) return;
    const temp = this.file + '.' + randomUUID() + '.tmp';
    writeFileSync(temp, JSON.stringify(this.state), { encoding: 'utf8', mode: 0o600 }); renameSync(temp, this.file);
  }
}

// Reviewed CLI .16.9/.17.0 and Desktop 3.17.2 hydration: keep explicitly
// named leading messages before the latest boundary, then reinsert the optional
// preserved segment without any boundary's leading IDs. Disk history alone
// is not active model context. Leading selection itself has no visibility filter.
export function activeNativeMessages(input: unknown[]): unknown[] {
  const messages = input as { info: { id: string; role?: string; semantics?: { providerVisibility?: string }; error?: unknown; tokens?: Record<string, unknown> }; parts: { type: string; compactBoundary?: { preservedSegment?: { headMessageId: string; tailMessageId: string; anchorMessageId: string } }; metadata?: { compactLeadingMessageIds?: unknown }; timelineStatus?: string }[] }[];
  const leadingIds = (message: typeof messages[number]): string[] => {
    const ids = message.parts.find(p => p.type === 'compaction' && p.compactBoundary)?.metadata?.compactLeadingMessageIds;
    return Array.isArray(ids) && ids.every(id => typeof id === 'string') ? ids : [];
  };
  let boundary = -1;
  for (let i = 0; i < messages.length; i++) if (messages[i]!.parts.some(p => p.type === 'compaction' && (p.compactBoundary || !p.timelineStatus))) boundary = i;
  if (boundary < 0) return messages;
  const leading = new Set(leadingIds(messages[boundary]!));
  const active = [...messages.slice(0, boundary).filter(m => leading.has(m.info.id)), ...messages.slice(boundary)];
  const segment = messages[boundary]!.parts.find(p => p.type === 'compaction' && p.compactBoundary)?.compactBoundary?.preservedSegment;
  if (!segment) return active;
  const head = messages.findIndex(m => m.info.id === segment.headMessageId), tail = messages.findIndex(m => m.info.id === segment.tailMessageId);
  if (head < 0 || tail < head || tail >= boundary) return active;
  const allLeading = new Set(messages.flatMap(leadingIds));
  const preserved = messages.slice(head, tail + 1).filter(m => m.info.semantics?.providerVisibility !== 'hidden' && !m.parts.some(p => p.type === 'compaction') &&
    !(m.info.role === 'assistant' && m.info.error) && ['user', 'assistant'].includes(m.info.role ?? '') && !allLeading.has(m.info.id))
    .map(m => m.info.role !== 'assistant' ? m : { ...m, info: { ...m.info, tokens: { ...m.info.tokens, total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } } });
  const anchor = active.findIndex(m => m.info.id === segment.anchorMessageId), position = anchor >= 0 ? anchor + 1 : active.indexOf(messages[boundary]!) + 1;
  return [...active.slice(0, position), ...preserved, ...active.slice(position)];
}
