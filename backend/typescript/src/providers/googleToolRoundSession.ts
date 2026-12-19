/** ADR 0975/1002: host-private, per-loop GenerateContent history. No tool authority. */
import { createHash } from 'node:crypto';
import { isProxy } from 'node:util/types';
import type { AiCallMessage } from '../executor/types.js';
import type { ChatMessage } from './dispatch.js';
import { canonicalize } from './llmCacheKey.js';

export type GoogleNativeValue = null | boolean | number | string | GoogleNativeValue[] | { [key: string]: GoogleNativeValue };
export interface GoogleNativeContent { role: 'user' | 'model'; parts: GoogleNativeValue[] }
export interface ToolRoundObserver {
  acceptModel(): void;
  discardModel(): void;
  append(delta: ToolRoundSemanticDelta): void;
  dispose(): void;
}
/** These tags are private builder observations, never fields on AiCallMessage. */
export type ToolRoundSemanticDelta =
  | { sequence: number; kind: 'model-representation' }
  | { sequence: number; kind: 'tool-result-representation'; callId: string; result: string }
  | { sequence: number; kind: 'host-directive'; message: AiCallMessage };

const CONTENT_BYTES = 1024 * 1024;
const EPOCH_BYTES = 4 * CONTENT_BYTES;
export class GoogleNativeContinuationError extends Error {
  readonly code = 'provider_unavailable';
  constructor() { super('google_native_continuation_invalid'); this.name = 'GoogleNativeContinuationError'; }
}
function invalid(): never { throw new GoogleNativeContinuationError(); }


/** Count escaped JSON UTF-8 bytes incrementally, without allocating an escaped string. */
function jsonStringBytes(text: string, add: (bytes: number) => void): void {
  add(2);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 34 || c === 92 || c === 8 || c === 9 || c === 10 || c === 12 || c === 13) add(2);
    else if (c < 32) add(6);
    else if (c < 128) add(1);
    else if (c < 2048) add(2);
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) { add(4); i++; }
    else if (c >= 0xd800 && c <= 0xdfff) add(6);
    else add(3);
  }
}
/** Two passes: own data descriptors/plain prototypes + byte/node/depth preflight,
 * THEN clone. No array methods/species/getters/toJSON run. This bounds the private
 * retained copy, not HTTP parsing or the JS engine's own-key enumeration work. */
function boundedClone(value: unknown, maxBytes: number): GoogleNativeValue {
  let bytes = 0;
  let nodes = 0;
  const ancestors = new Set<object>();
  const add = (n: number): void => { bytes += n; if (bytes > maxBytes) invalid(); };
  const preflight = (v: unknown, depth: number): void => {
    if (++nodes > 10_000 || depth > 32) invalid();
    if (v === null || typeof v === 'boolean') { add(5); return; }
    if (typeof v === 'number') { if (!Number.isFinite(v)) invalid(); add(24); return; }
    if (typeof v === 'string') { jsonStringBytes(v, add); return; }
    if (typeof v !== 'object' || isProxy(v) || ancestors.has(v)) invalid();
    const array = Array.isArray(v);
    const proto: unknown = Object.getPrototypeOf(v);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) invalid();
    ancestors.add(v);
    if (array) {
      const length = Object.getOwnPropertyDescriptor(v, 'length');
      if (!length || !('value' in length) || typeof length.value !== 'number' || length.value > 10_000) invalid();
      add(2 + length.value);
      const own = Reflect.ownKeys(v);
      if (own.length !== length.value + 1) invalid(); // no holes, symbols, named or hidden extras
      for (let i = 0; i < length.value; i++) {
        const descriptor = Object.getOwnPropertyDescriptor(v, String(i));
        if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) invalid();
        preflight(descriptor.value, depth + 1);
      }
    } else {
      // Count enumerable members before allocating our descriptor/key worklist.
      let count = 0;
      for (const key in v) { if (Object.prototype.hasOwnProperty.call(v, key) && ++count > 10_000) invalid(); }
      const keys = Reflect.ownKeys(v);
      if (keys.length !== count) invalid(); // symbols/non-enumerable fields are not plain JSON
      add(2 + keys.length);
      for (const key of keys) {
        if (typeof key !== 'string') invalid();
        const descriptor = Object.getOwnPropertyDescriptor(v, key);
        if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) invalid();
        jsonStringBytes(key, add); add(1); preflight(descriptor.value, depth + 1);
      }
    }
    ancestors.delete(v);
  };
  preflight(value, 0);
  const clone = (v: unknown): GoogleNativeValue => {
    if (v === null || typeof v === 'string' || typeof v === 'boolean' || typeof v === 'number') return v;
    if (typeof v !== 'object') invalid();
    if (Array.isArray(v)) {
      const result: GoogleNativeValue[] = [];
      const length = Object.getOwnPropertyDescriptor(v, 'length');
      if (!length || !('value' in length) || typeof length.value !== 'number') invalid();
      for (let i = 0; i < length.value; i++) {
        const d = Object.getOwnPropertyDescriptor(v, String(i)); if (!d || !('value' in d)) invalid();
        result.push(clone(d.value));
      }
      return result;
    }
    const result: { [key: string]: GoogleNativeValue } = Object.create(null);
    for (const key of Object.keys(v)) {
      const d = Object.getOwnPropertyDescriptor(v, key); if (!d || !('value' in d)) invalid();
      result[key] = clone(d.value);
    }
    return result;
  };
  return clone(value);
}

function object(v: GoogleNativeValue | undefined): v is { [key: string]: GoogleNativeValue } {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function messageText(content: AiCallMessage['content']): string {
  return typeof content === 'string' ? content : content.filter((p) => p.type === 'text').map((p) => p.text).join('');
}
interface NativeCall { hostId: string; name: string; id?: string; result?: string }

export function googleHostToolCallId(name: string, ordinal: number): string { return `gemini-${name}-${ordinal}`; }

export class GoogleToolRoundSession implements ToolRoundObserver {
  private history: GoogleNativeContent[] | undefined;
  private staged: GoogleNativeContent | undefined;
  private stagedCalls: NativeCall[] = [];
  private calls: NativeCall[] = [];
  private sequence = 0;
  private binding: string | undefined;
  private disposed = false;
  /** Once a legacy replay is selected, no opaque state is ever created again. */
  private legacy = false;

  assertActive(): void { if (this.disposed) invalid(); }
  pinLegacy(): void { this.legacy = true; this.history = undefined; this.staged = undefined; this.calls = []; this.stagedCalls = []; }
  prepare(messages: readonly ChatMessage[], binding: string): readonly GoogleNativeContent[] {
    if (this.disposed || this.legacy) invalid();
    if (this.binding !== undefined && this.binding !== binding) { this.dispose(); invalid(); }
    this.binding = binding;
    this.flushResults();
    if (!this.history) {
      boundedClone(messages, EPOCH_BYTES);
      const initial = messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: typeof m.content === 'string' ? m.content : m.content.filter((p) => p.type === 'text').map((p) => p.text).join('') }] }));
      this.history = this.contentsCopy(initial);
    }
    return this.contentsCopy(this.history);
  }
  /** Dispatcher captures raw candidate before public projection can discard IDs/signatures. */
  capture(content: unknown): void {
    if (this.disposed || this.legacy || this.staged || this.calls.length) invalid();
    const clone = boundedClone(content, CONTENT_BYTES);
    if (!object(clone) || (clone.role !== undefined && clone.role !== 'model') || !Array.isArray(clone.parts) || clone.parts.length > 128 || Object.keys(clone).some((key) => key !== 'role' && key !== 'parts')) invalid();
    // GenerateContent Content.role is optional; the candidate is a model turn.
    // Every part remains exact, including unknown signed part fields.
    const calls: NativeCall[] = [];
    const ids = new Set<string>();
    for (const part of clone.parts) {
      if (!object(part)) invalid();
      if (part.functionCall !== undefined) {
        const fc = part.functionCall;
        if (!object(fc) || typeof fc.name !== 'string' || !fc.name || (fc.id !== undefined && (typeof fc.id !== 'string' || !fc.id))) invalid();
        if (fc.args !== undefined && !object(fc.args)) invalid();
        const hostId = googleHostToolCallId(fc.name, calls.length);
        if (typeof fc.id === 'string') { if (ids.has(fc.id)) invalid(); ids.add(fc.id); }
        calls.push({ hostId, name: fc.name, ...(typeof fc.id === 'string' ? { id: fc.id } : {}) });
      }
    }
    const staged: GoogleNativeContent = { role: 'model', parts: clone.parts };
    if (!this.history) invalid();
    this.contentsCopy([...this.history, staged]); // combined epoch before retention
    this.staged = staged; this.stagedCalls = calls;
  }
  acceptModel(): void {
    if (this.legacy) return;
    if (this.disposed || !this.history || !this.staged) invalid();
    this.contentsCopy([...this.history, this.staged]);
    this.history.push(this.staged); this.calls = this.stagedCalls;
    this.staged = undefined; this.stagedCalls = [];
  }
  discardModel(): void { this.staged = undefined; this.stagedCalls = []; }
  append(delta: ToolRoundSemanticDelta): void {
    if (this.disposed || delta.sequence !== this.sequence++) invalid();
    if (this.legacy) return;
    if (delta.kind === 'model-representation') return;
    if (delta.kind === 'tool-result-representation') {
      const call = this.calls.find((c) => c.hostId === delta.callId);
      if (!call || call.result !== undefined) invalid();
      // Bound before retaining a result; never parse it as trusted JSON or fence twice.
      boundedClone(delta.result, CONTENT_BYTES);
      const pending = this.calls.map((c) => c === call ? { ...c, result: delta.result } : c);
      boundedClone({ history: this.history, pending }, EPOCH_BYTES); // all pending outcomes count toward the epoch too
      call.result = delta.result; return;
    }
    this.flushResults();
    boundedClone(delta.message, CONTENT_BYTES);
    if (!this.history || delta.message.role === 'system') invalid(); // before messageText can concatenate parts
    const directive: GoogleNativeContent = { role: delta.message.role === 'assistant' ? 'model' : 'user', parts: [{ text: messageText(delta.message.content) }] };
    boundedClone(directive, CONTENT_BYTES);
    this.contentsCopy([...this.history, directive]); // preflight candidate epoch BEFORE retention
    this.history.push(directive);
  }
  private flushResults(): void {
    if (!this.calls.length) return;
    if (!this.history || this.calls.some((c) => c.result === undefined)) invalid();
    const parts: GoogleNativeValue[] = [];
    for (const c of this.calls) parts.push({ functionResponse: { name: c.name, ...(c.id !== undefined ? { id: c.id } : {}), response: { result: c.result ?? '' } } });
    const response: GoogleNativeContent = { role: 'user', parts };
    this.contentsCopy([...this.history, response]);
    this.history.push(response); this.calls = [];
  }
  private contentsCopy(value: unknown): GoogleNativeContent[] {
    const clone = boundedClone(value, EPOCH_BYTES);
    if (!Array.isArray(clone)) invalid();
    return clone.map((c) => {
      if (!object(c) || (c.role !== 'model' && c.role !== 'user') || !Array.isArray(c.parts) || c.parts.length > 128) invalid();
      return { role: c.role, parts: c.parts };
    });
  }
  dispose(): void { this.disposed = true; this.history = undefined; this.staged = undefined; this.calls = []; this.stagedCalls = []; this.binding = undefined; }
}
export function googleNativeContentsDigest(contents: readonly GoogleNativeContent[]): string {
  return createHash('sha256').update(canonicalize(contents)).digest('hex');
}
