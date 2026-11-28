import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { DatabaseRequestFn } from './database-tls.ts';

const admissionFeed = new AsyncLocalStorage<string>();
const commitAdmission = new AsyncLocalStorage<() => void>();
const commitOutcomeUnknown = new AsyncLocalStorage<() => void>();
/** Observe an ambiguous commit before its ordinary operation lookup. */
export function withCommitOutcomeObserver<R>(observe: () => void, action: () => R): R {
  return commitOutcomeUnknown.run(observe, action);
}
// 대기열이 끝난 시점에 요청의 변경 가능한 승인 조건을 다시 확인합니다.
export function withCommitAdmission<R>(check: () => void, action: () => R): R {
  return commitAdmission.run(check, action);
}
/** Bind every application/runtime/fixture commit in this request to its admitted database. */
export function withAdmissionFeed<R>(feedId: string, action: () => R): R {
  identifier(feedId,'feedId');
  const current=admissionFeed.getStore();if(current!==undefined&&current!==feedId)throw new FeedAdmissionError();
  return admissionFeed.run(feedId,action);
}
export class FeedAdmissionError extends Error {
  constructor() { super('Database feed changed before this transaction could admit a mutation. Earlier request effects may still be unresolved.'); this.name='FeedAdmissionError'; }
}

export interface Snapshot<T> { revision: number; value: T }
export interface CommitInput<T> {
  id: string;
  expectedRevision: number;
  commandId: string;
  fingerprint: string;
  value: T;
  events: readonly unknown[];
  outbox: readonly unknown[];
  notAfter?: number;
  /** Refuses the write unless one other aggregate is at this revision; an absent aggregate counts as revision 0. Not part of the content digest. */
  requires?: { id: string; revision: number };
}
export type CommitResult<T> =
  | { status: 'committed' | 'replayed'; revision: number; value: T }
  | { status: 'conflict'; revision: number; reason: 'revision' | 'idempotency' | 'requires' | 'deadline' };
export type ReconcileResult<T> = CommitResult<T> | { status: 'unknown' };
export interface StoredEventBatch {
  cursor: number;
  aggregateId: string;
  revision: number;
  commandId: string;
  events: readonly unknown[];
}
export interface EventPage { events: StoredEventBatch[]; cursor: number }
export interface FeedPosition { feedId: string; cursor: number }
export interface ReadState<T> extends FeedPosition { snapshot: Snapshot<T> | null }
export interface CatchupPage extends EventPage { feedId: string }
export type OperationIdentity = Pick<CommitInput<unknown>, 'id' | 'commandId' | 'fingerprint'>;
export interface Store<T> {
  onWrite?(listener:(id?:string,value?:T)=>void):()=>void;
  load(id: string): Promise<Snapshot<T> | null>;
  readEvents(after: number, limit?: number): Promise<EventPage>;
  readState(id?: string): Promise<ReadState<T>>;
  readCatchup(after: number, feedId?: string, limit?: number): Promise<CatchupPage>;
  commit(input: CommitInput<T>): Promise<CommitResult<T>>;
  reconcile(input: CommitInput<T>): Promise<ReconcileResult<T>>;
  lookupOperation(identity: OperationIdentity): Promise<ReconcileResult<T>>;
}
export interface AuditRecord {
  cursor: number;
  aggregateId: string;
  commandId: string;
  fingerprint: string;
  contentDigest: string;
  expectedRevision: number;
  revision: number;
  recordedAt: string;
}
export interface Operation<T> extends AuditRecord {
  value: T;
  events: readonly unknown[];
  outbox: readonly unknown[];
}

/** Complete operation history for every aggregate in one storage database. */
export interface PortableJournal<T> {
  schemaVersion: 2;
  head: number;
  operations: Operation<T>[];
}
export interface JournalRestoreResult {
  status: 'restored' | 'reconciled';
  head: number;
  checksum: string;
}
export class RestoreOutcomeUnknownError extends Error {
  readonly restoreId: string;
  readonly checksum: string;
  readonly head: number;
  constructor(restoreId: string, checksum: string, head: number, cause?: unknown) {
    super('Restore outcome is unknown; inspect this restore identity before deciding any next action.', { cause });
    this.name = 'RestoreOutcomeUnknownError';
    this.restoreId = restoreId; this.checksum = checksum; this.head = head;
  }
}

export class CommitOutcomeUnknownError extends Error {
  readonly id: string;
  readonly commandId: string;
  readonly fingerprint: string;
  constructor(input: Pick<CommitInput<unknown>, 'id' | 'commandId' | 'fingerprint'>, cause?: unknown) {
    super('Commit outcome is unknown; reconcile this operation before deciding any next action.', { cause });
    this.name = 'CommitOutcomeUnknownError';
    this.id = input.id;
    this.commandId = input.commandId;
    this.fingerprint = input.fingerprint;
  }
}

/** A complete, validated ERR statement result proves the transaction was rejected. */
export class StorageQueryError extends Error {
  constructor(message: string) { super(message); this.name = 'StorageQueryError'; }
}
/** A definite rejected transaction; caller may retry deliberately after reading state. */
export class StorageContentionError extends StorageQueryError {
  readonly retryable = true;
  constructor(message: string) { super(message); this.name = 'StorageContentionError'; }
}
/** A cursor from another/reset database must not silently skip future changes. */
export class EventCursorError extends RangeError {
  readonly after: number;
  readonly head: number;
  constructor(after: number, head: number) {
    super('Event cursor or feed identity no longer matches this database; obtain a fresh snapshot and cursor.');
    this.name = 'EventCursorError'; this.after = after; this.head = head;
  }
}
export class StorageProtocolError extends Error {
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = 'StorageProtocolError'; }
}

/**
 * SurrealDB 4 SurrealKV makes a commit visible to other transactions only
 * once it is synced to disk, so a racing duplicate that definitely rolled
 * back can briefly read the winner\x27s newer revision while the winner\x27s
 * operation record is still unreadable. Measured on SurrealDB 4.0.1 with
 * 80 racing duplicate rounds on the development machine: that divergence
 * lasted at most 4.4 ms. Poll identity for more than 100x that margin
 * after a proven rollback; latency on the conflict path is acceptable,
 * retransmission is not.
 */
export const CONFLICT_VISIBILITY_ATTEMPTS = 20;
const CONFLICT_VISIBILITY_DELAY_MS = 25;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function revision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function identifier(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${name} must be nonempty`);
}

function eventBounds(after: number, limit: number): void {
  if (!revision(after)) throw new TypeError('after must be a nonnegative safe integer');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new TypeError('limit must be an integer from 1 through 1000');
}
function eventPage(result: unknown, after: number, limit: number): EventPage {
  if (!object(result) || !revision(result.head) || !Array.isArray(result.events) || result.events.length > limit) {
    throw new StorageProtocolError('Invalid event page');
  }
  if (after > result.head) throw new EventCursorError(after, result.head);
  let cursor = after;
  const events: StoredEventBatch[] = [];
  for (const entry of result.events) {
    if (!object(entry) || !revision(entry.cursor) || entry.cursor <= cursor || entry.cursor > result.head ||
      !revision(entry.revision) || entry.revision === 0 || typeof entry.aggregateId !== 'string' || !entry.aggregateId ||
      typeof entry.commandId !== 'string' || !entry.commandId || !Array.isArray(entry.events)) {
      throw new StorageProtocolError('Invalid or unordered stored event batch');
    }
    cursor = entry.cursor;
    events.push({ cursor, aggregateId: entry.aggregateId, commandId: entry.commandId, revision: entry.revision, events: copy(entry.events) });
  }
  return { events, cursor };
}

/** JSON-only canonicalization prevents lossy values and caller mutation after submission. */
function canonical(value: unknown, seen = new Set<object>()): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (typeof value !== 'object' || value === null) throw new TypeError('Storage values must be finite JSON data');
  if (seen.has(value)) throw new TypeError('Storage values must not contain cycles');
  seen.add(value);
  let result: string;
  if (Array.isArray(value)) {
    if (Object.keys(value).length !== value.length) throw new TypeError('Sparse or decorated arrays are unsupported');
    result = `[${value.map((entry) => canonical(entry, seen)).join(',')}]`;
  } else {
    if (![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.getOwnPropertySymbols(value).length) {
      throw new TypeError('Storage values must contain plain JSON objects');
    }
    result = `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key], seen)}`).join(',')}}`;
  }
  seen.delete(value);
  return result;
}
/** The storage identity encoding. Keep compatible with all previously committed digests. */
export function canonicalJSON(value: unknown): string { return canonical(value); }
function copy<T>(value: T): T { return JSON.parse(canonical(value)) as T; }
function hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function prepare<T>(input: CommitInput<T>): { input: CommitInput<T>; digest: string; operationKey: string; aggregateKey: string } {
  identifier(input.id, 'id');
  identifier(input.commandId, 'commandId');
  identifier(input.fingerprint, 'fingerprint');
  if (!revision(input.expectedRevision) || input.expectedRevision === Number.MAX_SAFE_INTEGER) throw new TypeError('expectedRevision must allow a safe next revision');
  if (!Array.isArray(input.events) || !Array.isArray(input.outbox)) throw new TypeError('events and outbox must be arrays');
  if (input.notAfter !== undefined && (!Number.isSafeInteger(input.notAfter) || input.notAfter < 0)) throw new TypeError('notAfter must be an epoch millisecond');
  if (input.requires !== undefined && (!object(input.requires) || Object.keys(input.requires).length !== 2 ||
    typeof input.requires.id !== 'string' || input.requires.id.length === 0 || !revision(input.requires.revision))) {
    throw new TypeError('requires must name one aggregate id and a nonnegative revision');
  }
  const encoded = canonical(input);
  const {notAfter:_,requires:__,...content}=input;
  return { input: JSON.parse(encoded), digest: hash(canonical(content)), operationKey: hash(input.commandId), aggregateKey: hash(input.id) };
}
/** Validate the entire history without mutating storage or invoking domain commands. */
export function validateJournal<T = unknown>(value: unknown): PortableJournal<T> {
  const journal: unknown = copy(value);
  if (!object(journal) || Object.keys(journal).sort().join(',') !== 'head,operations,schemaVersion' ||
    journal.schemaVersion !== 2 || !revision(journal.head) || !Array.isArray(journal.operations) ||
    journal.head !== journal.operations.length) {
    throw new TypeError('Invalid journal schema, head or operation count');
  }
  const commands = new Set<string>();
  const revisions = new Map<string, number>();
  for (const [index, operation] of journal.operations.entries()) {
    if (!object(operation) || Object.keys(operation).sort().join(',') !==
      'aggregateId,commandId,contentDigest,cursor,events,expectedRevision,fingerprint,outbox,recordedAt,revision,value' ||
      operation.cursor !== index + 1 || !revision(operation.expectedRevision) || !revision(operation.revision) ||
      operation.revision !== operation.expectedRevision + 1 || !Array.isArray(operation.events) || !Array.isArray(operation.outbox)) {
      throw new TypeError('Invalid journal operation, revision or global cursor');
    }
    identifier(operation.aggregateId, 'aggregateId'); identifier(operation.commandId, 'commandId');
    identifier(operation.fingerprint, 'fingerprint');
    if (typeof operation.recordedAt !== 'string' || !Number.isFinite(Date.parse(operation.recordedAt)) ||
      new Date(operation.recordedAt).toISOString() !== operation.recordedAt) {
      throw new TypeError('Invalid journal operation timestamp');
    }
    if (commands.has(operation.commandId)) throw new TypeError('Duplicate journal command identity');
    if (operation.expectedRevision !== (revisions.get(operation.aggregateId) ?? 0)) {
      throw new TypeError('Broken journal aggregate revision lineage');
    }
    const { digest } = prepare({
      id: operation.aggregateId, commandId: operation.commandId, fingerprint: operation.fingerprint,
      expectedRevision: operation.expectedRevision, value: operation.value, events: operation.events, outbox: operation.outbox,
    });
    if (operation.contentDigest !== digest) throw new TypeError('Journal operation content digest does not match');
    commands.add(operation.commandId); revisions.set(operation.aggregateId, operation.revision);
  }
  return journal as unknown as PortableJournal<T>;
}
/** Identity covers timestamps and complete ordered journal, in addition to per-command digests. */
export function journalChecksum(journal: PortableJournal<unknown>): string { return hash(canonical(journal)); }

function replay<T>(stored: Operation<T>, input: CommitInput<T>, digest: string): CommitResult<T> {
  if (stored.aggregateId !== input.id || stored.commandId !== input.commandId || stored.fingerprint !== input.fingerprint || stored.contentDigest !== digest) {
    return { status: 'conflict', revision: stored.revision, reason: 'idempotency' };
  }
  return { status: 'replayed', revision: stored.revision, value: copy(stored.value) };
}

/** Test-only reference implementation. It provides no process durability or DB evidence. */
export class InMemoryStore<T> implements Store<T> {
  private readonly writeListeners=new Set<(id?:string,value?:T)=>void>();
  onWrite(listener:(id?:string,value?:T)=>void){this.writeListeners.add(listener);return ()=>{this.writeListeners.delete(listener);};}
  private readonly states = new Map<string, Snapshot<T>>();
  private readonly operations = new Map<string, Operation<T>>();
  private cursor = 0;
  private readonly feedId = randomUUID();
  private readonly clock: () => Date;
  constructor(clock: () => Date = () => new Date()) { this.clock = clock; }
  async load(id: string): Promise<Snapshot<T> | null> {
    identifier(id, 'id');
    return copy(this.states.get(id) ?? null);
  }
  currentRevision(id: string): number { return this.states.get(id)?.revision ?? 0; }
  async commit(command: CommitInput<T>): Promise<CommitResult<T>> {
    const { input, digest } = prepare(command);
    commitAdmission.getStore()?.();
    for(const listener of this.writeListeners)listener(input.id,input.value);
    const expectedFeed=admissionFeed.getStore();
    if(expectedFeed!==undefined && expectedFeed!==this.feedId)throw new FeedAdmissionError();
    const existing = this.operations.get(input.commandId);
    if (existing) return replay(existing, input, digest);
    const actual = this.states.get(input.id)?.revision ?? 0;
    if (actual !== input.expectedRevision) return { status: 'conflict', reason: 'revision', revision: actual };
    // Same atomic step as the write, next to the revision check; an absent aggregate counts as revision 0.
    if (input.requires !== undefined && this.currentRevision(input.requires.id) !== input.requires.revision) {
      return { status: 'conflict', reason: 'requires', revision: actual };
    }
    const recordedAt=this.clock();
    if(input.notAfter!==undefined&&recordedAt.getTime()>input.notAfter)return {status:'conflict',reason:'deadline',revision:actual};
    const next = actual + 1;
    if (this.cursor === Number.MAX_SAFE_INTEGER) throw new RangeError('Event cursor exhausted');
    const cursor = this.cursor + 1;
    const operation: Operation<T> = {
      cursor,
      aggregateId: input.id, commandId: input.commandId, fingerprint: input.fingerprint,
      contentDigest: digest, expectedRevision: actual, revision: next,
      recordedAt: recordedAt.toISOString(), value: input.value, events: input.events, outbox: input.outbox,
    };
    // No await or user callback between the two writes: one JS critical section.
    this.operations.set(input.commandId, operation);
    this.states.set(input.id, { revision: next, value: input.value });
    this.cursor = cursor;
    return { status: 'committed', revision: next, value: copy(input.value) };
  }
  async readEvents(after: number, limit = 100): Promise<EventPage> {
    eventBounds(after, limit);
    const events = [...this.operations.values()].filter((entry) => entry.cursor > after).slice(0, limit);
    return eventPage({ head: this.cursor, events }, after, limit);
  }
  async readState(id?: string): Promise<ReadState<T>> {
    if (id !== undefined) identifier(id, 'id');
    return {snapshot: copy(id ? this.states.get(id) ?? null : null), cursor: this.cursor, feedId: this.feedId};
  }
  async readCatchup(after: number, feedId?: string, limit = 100): Promise<CatchupPage> {
    eventBounds(after, limit);
    if (feedId !== undefined && feedId !== this.feedId) throw new EventCursorError(after, this.cursor);
    // Capture the page without yielding to another command.
    const events = [...this.operations.values()].filter(entry => entry.cursor > after).slice(0, limit);
    return {...eventPage({head:this.cursor,events},after,limit),feedId:this.feedId};
  }
  async lookupOperation(identity: OperationIdentity): Promise<ReconcileResult<T>> {
    identifier(identity.id, 'id'); identifier(identity.commandId, 'commandId'); identifier(identity.fingerprint, 'fingerprint');
    const existing = this.operations.get(identity.commandId);
    if (!existing) return { status: 'unknown' };
    if (existing.aggregateId !== identity.id || existing.fingerprint !== identity.fingerprint) return { status: 'conflict', revision: existing.revision, reason: 'idempotency' };
    return { status: 'replayed', revision: existing.revision, value: copy(existing.value) };
  }
  async reconcile(command: CommitInput<T>): Promise<ReconcileResult<T>> {
    const { input, digest } = prepare(command);
    const existing = this.operations.get(input.commandId);
    return existing ? replay(existing, input, digest) : { status: 'unknown' };
  }
  /** Isolated copies of retained audit/event/outbox evidence for unit tests only. */
  inspect(): readonly Operation<T>[] { return copy([...this.operations.values()]); }
}

export interface QueryTransport {
  /** Executes once. Implementations must never automatically retry write queries. */
  query(sql: string, variables: Record<string, unknown>): Promise<unknown[]>;
}
export interface HttpRpcOptions {
  endpoint: string;
  namespace: string;
  database: string;
  /** Caller-owned authorization; never read implicitly from environment or files. */
  authorization?: string;
  timeoutMs?: number;
  /** Caller-provided request function; the default global fetch serves developer endpoints only. */
  fetch?: DatabaseRequestFn;
}

/**
 * SurrealDB 3.3 JSON RPC eagerly interprets record-shaped strings, including
 * nested ordinary data. Encode each JSON variable as a string and decode it in
 * SurrealQL to retain its exact JSON type and content. Values never enter SQL.
 */
function jsonVariableBindings(sql: string, variables: Record<string, unknown>): {
  sql: string; variables: Record<string, string>; statementCount: number;
} {
  const names = Object.keys(variables);
  if (names.some((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) {
    throw new TypeError('Query variable names must be simple SurrealQL identifiers');
  }
  let prefix = '__massion_json_';
  while (names.some((name) => name.startsWith(prefix))) prefix += '_';
  const encoded: Record<string, string> = {};
  const bindings = names.map((name, index) => {
    const wireName = `${prefix}${index}`;
    encoded[wireName] = canonical(variables[name]);
    return `LET $${name} = encoding::json::decode($${wireName});`;
  });
  return { sql: bindings.length ? `${bindings.join('\n')}\n${sql}` : sql, variables: encoded, statementCount: bindings.length };
}

/** Same UTF-8 HTTP envelope for measurement and the one actual transmission. */
function httpRpcQueryBody(sql:string,variables:Record<string,unknown>,id:string) {
  const bound=jsonVariableBindings(sql,variables);
  return {body:JSON.stringify({id,method:'query',params:[bound.sql,bound.variables]}),statementCount:bound.statementCount};
}
const MEASURE_UUID='00000000-0000-4000-8000-000000000000';

/** Structured values travel losslessly in the RPC body, never SQL or URL interpolation. */
export function createHttpRpcTransport(options: HttpRpcOptions): QueryTransport {
  const endpoint = new URL(options.endpoint);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new TypeError('RPC endpoint must be an HTTP(S) URL without credentials, query or fragment');
  }
  if (endpoint.pathname !== '/rpc') throw new TypeError('RPC endpoint must use /rpc');
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname);
  if (endpoint.protocol !== 'https:' && !loopback) throw new TypeError('Non-loopback RPC requires HTTPS');
  identifier(options.namespace, 'namespace'); identifier(options.database, 'database');
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new TypeError('timeoutMs must be positive');
  const request = options.fetch ?? globalThis.fetch;
  const headers = new Headers({ Accept: 'application/json', 'Content-Type': 'application/json', 'Surreal-NS': options.namespace, 'Surreal-DB': options.database });
  if (options.authorization) headers.set('Authorization', options.authorization);
  return {
    async query(sql, variables) {
      const id = randomUUID();
      const bound = httpRpcQueryBody(sql, variables, id);
      const response = await request(endpoint, {
        method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        body: bound.body,
      });
      if (!response.ok) throw new StorageProtocolError(`SurrealDB HTTP status ${response.status}`);
      const envelope: unknown = await response.json();
      if (!object(envelope) || envelope.id !== id || 'error' in envelope || !Array.isArray(envelope.result) || envelope.result.length === 0) {
        throw new StorageProtocolError('Invalid or unsuccessful SurrealDB RPC envelope');
      }
      const statements = envelope.result;
      for (const statement of statements) {
        if (!object(statement) || !['OK', 'ERR'].includes(String(statement.status)) || !Object.hasOwn(statement, 'result')) {
          throw new StorageProtocolError('Invalid SurrealDB statement result');
        }
      }
      // Bindings precede the caller's transaction. A failed binding does not
      // prove later statements were rolled back, so keep its outcome ambiguous.
      if (statements.slice(0, bound.statementCount).some((statement) => statement.status === 'ERR')) {
        throw new StorageProtocolError('JSON-variable binding failed; query outcome is not established');
      }
      const failures = statements.filter((statement) => statement.status === 'ERR');
      if (failures.length) {
        // Structured conflict kind is verified against HTTP RPC 4.0.1. Never
        // classify a timeout or generic error string as retryable contention.
        const conflict = failures.find((statement) => statement.kind === 'Query' &&
          object(statement.details) && statement.details.kind === 'TransactionConflict');
        if (conflict) throw new StorageContentionError(String(conflict.result));
        throw new StorageQueryError(String(failures[0].result));
      }
      if (statements.length <= bound.statementCount || statements.slice(0, bound.statementCount).some((statement) => statement.result !== null)) {
        throw new StorageProtocolError('Invalid JSON-variable binding results');
      }
      return statements.slice(bound.statementCount).map((statement) => statement.result);
    },
  };
}

export const STORAGE_SCHEMA_VERSION = 1;
/** Export checks compatibility without initializing or migrating an offline source. */
export async function assertStorageVersion(transport: QueryTransport): Promise<void> {
  const feed = oneResult(await transport.query('RETURN SELECT storageVersion, schemaVersion FROM ONLY massion_feed:global;', {}));
  if (!object(feed) || feed.schemaVersion !== 2 || Object.hasOwn(feed, 'storageVersion') &&
      (!revision(feed.storageVersion) || feed.storageVersion > STORAGE_SCHEMA_VERSION)) {
    throw new StorageQueryError('Unsupported storage schema version; use a compatible Massion host, never downgrade this database');
  }
}
/** Offline startup only. Each forward step and its marker commit together. Journal format stays at 2. */
export const SCHEMA_QUERY = `
BEGIN TRANSACTION;
RETURN {
DEFINE TABLE IF NOT EXISTS massion_state SCHEMALESS;
DEFINE TABLE IF NOT EXISTS massion_operation SCHEMALESS;
DEFINE TABLE IF NOT EXISTS massion_audit SCHEMALESS;
DEFINE TABLE IF NOT EXISTS massion_event SCHEMALESS;
DEFINE TABLE IF NOT EXISTS massion_outbox SCHEMALESS;
DEFINE TABLE IF NOT EXISTS massion_feed SCHEMALESS;
LET $feed = SELECT * FROM ONLY massion_feed:global;
LET $version = IF $feed.storageVersion = NONE { 0 } ELSE { $feed.storageVersion };
IF !type::is_int($version) OR $version < 0 OR $version > ${STORAGE_SCHEMA_VERSION} {
  THROW 'Unsupported storage schema version; use a compatible Massion host, never downgrade this database';
};
IF $feed = NONE {
  IF array::len(SELECT id FROM massion_operation LIMIT 1) > 0 OR
    array::len(SELECT id FROM massion_state LIMIT 1) > 0 OR
    array::len(SELECT id FROM massion_audit LIMIT 1) > 0 OR
    array::len(SELECT id FROM massion_event LIMIT 1) > 0 OR
    array::len(SELECT id FROM massion_outbox LIMIT 1) > 0 {
    THROW 'Existing operation journal requires an explicit event-cursor migration';
  };
  CREATE massion_feed:global CONTENT { cursor: 0, schemaVersion: 2 };
} ELSE IF $feed.schemaVersion != 2 {
  THROW 'Unsupported storage schema version';
};
IF $version < 1 {
  DEFINE FIELD IF NOT EXISTS cursor ON massion_feed TYPE int ASSERT $value >= 0 AND $value <= 9007199254740991;
  DEFINE FIELD IF NOT EXISTS cursor ON massion_operation TYPE int ASSERT $value > 0 AND $value <= 9007199254740991;
  DEFINE INDEX IF NOT EXISTS operation_cursor ON massion_operation FIELDS cursor UNIQUE;
  DEFINE TABLE IF NOT EXISTS massion_host_settings SCHEMALESS;
  IF $feed.feedId = NONE { UPDATE massion_feed:global SET feedId = $feedId; };
  UPDATE massion_feed:global SET storageVersion = 1;
} ELSE IF $feed.feedId = NONE {
  THROW 'Storage feed identity is not initialized';
};
RETURN true;
};
COMMIT TRANSACTION;
`;
export async function initializeSurrealSchema(transport: QueryTransport, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  let failure: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) {
      await new Promise((resolve) => setTimeout(resolve, CONFLICT_VISIBILITY_DELAY_MS));
      // The backoff can outlast a concurrent shutdown; fence the retry
      // before it reaches the transport, not only before the delay.
      signal?.throwIfAborted();
    }
    try {
      const result = await transport.query(SCHEMA_QUERY, {feedId:randomUUID()});
      if (oneResult(result) !== true) throw new StorageProtocolError('Schema initialization was not confirmed');
      signal?.throwIfAborted();
      return;
    } catch (error) {
      failure = error;
      if (error instanceof Error && error.name === 'AbortError') throw error;
      // SurrealDB 4 sync-delayed commit visibility can reject both concurrent
      // initializers. Contention is a definite rejection with the documented
      // retryable contract, so retry it deliberately and briefly.
      if (!(error instanceof StorageContentionError)) break;
      signal?.throwIfAborted();
    }
  }
  const error = failure;
  if (error instanceof StorageQueryError && !(error instanceof StorageContentionError)) throw error;
  // A lost acknowledgement or concurrent initializer permits readback, never a write retry.
  // A concurrent upgrade can still read as pending until its SurrealDB 4
  // SurrealKV sync completes; re-read only that narrow window.
  let feed: unknown;
  const readFeed = () => transport.query('RETURN SELECT storageVersion, schemaVersion, feedId FROM ONLY massion_feed:global;', {});
  const upgradePending = (value: unknown) => object(value) && value.schemaVersion === 2 &&
    (!Object.hasOwn(value, 'storageVersion') || value.storageVersion === 0);
  try {
    feed = oneResult(await readFeed());
    for (let attempt = 0; attempt < 4 && upgradePending(feed); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      feed = oneResult(await readFeed());
    }
  }
  catch (readbackError) {
    throw new StorageProtocolError(`Schema initialization failed: ${error instanceof Error ? error.message : String(error)}; readback failed: ${readbackError instanceof Error ? readbackError.message : String(readbackError)}. No write retry was made; inspect connectivity and stored state before restarting.`,
      {cause: new AggregateError([error, readbackError], 'Schema initialization and readback failed')});
  }
  if (!object(feed) || feed.storageVersion !== STORAGE_SCHEMA_VERSION || feed.schemaVersion !== 2 || typeof feed.feedId !== 'string' || !feed.feedId) {
    throw new StorageProtocolError('Schema upgrade outcome is unconfirmed; keep the database offline and inspect its stored version before restarting', {cause: error});
  }
  signal?.throwIfAborted();
}

export const LOAD_QUERY = `RETURN SELECT aggregateId, revision, value FROM ONLY type::record('massion_state', $aggregateKey);`;
export const OPERATION_QUERY = `RETURN SELECT cursor, aggregateId, commandId, fingerprint, contentDigest, expectedRevision, revision, recordedAt, value, events, outbox FROM ONLY type::record('massion_operation', $operationKey);`;

export const EVENTS_QUERY = `RETURN {
  LET $feed = SELECT * FROM ONLY massion_feed:global;
  IF $feed = NONE OR $feed.schemaVersion != 2 { THROW 'Storage event feed is not initialized'; };
  LET $events = SELECT cursor, aggregateId, revision, commandId, events FROM massion_operation
    WHERE cursor > $after ORDER BY cursor ASC LIMIT $limit;
  RETURN { head: $feed.cursor, events: $events };
};`;

/** One read transaction binds the selected snapshot to the database-local feed boundary. */
export const READ_STATE_QUERY = `BEGIN TRANSACTION;
LET $feed = SELECT * FROM ONLY massion_feed:global;
IF $feed = NONE OR $feed.schemaVersion != 2 OR $feed.feedId = NONE { THROW 'Storage feed identity is not initialized'; };
LET $state = IF $aggregateKey = '' { NONE } ELSE { SELECT aggregateId, revision, value FROM ONLY type::record('massion_state', $aggregateKey) };
RETURN {feedId:$feed.feedId,cursor:$feed.cursor,state:$state};
COMMIT TRANSACTION;`;

export const CATCHUP_QUERY = `BEGIN TRANSACTION;
LET $feed = SELECT * FROM ONLY massion_feed:global;
IF $feed = NONE OR $feed.schemaVersion != 2 OR $feed.feedId = NONE { THROW 'Storage feed identity is not initialized'; };
LET $events = IF $feedId != '' AND $feedId != $feed.feedId { [] } ELSE {
  SELECT cursor, aggregateId, revision, commandId, events FROM massion_operation WHERE cursor > $after ORDER BY cursor ASC LIMIT $limit
};
RETURN {feedId:$feed.feedId,head:$feed.cursor,events:$events};
COMMIT TRANSACTION;`;

/** Explicit transaction supplies one consistent feed/head and whole-database journal snapshot. */
export const EXPORT_JOURNAL_QUERY = `
BEGIN TRANSACTION;
RETURN {
  LET $feed = SELECT * FROM ONLY massion_feed:global;
  IF $feed = NONE OR $feed.schemaVersion != 2 { THROW 'Storage event feed is not initialized'; };
  LET $operations = SELECT cursor, aggregateId, commandId, fingerprint, contentDigest, expectedRevision,
    revision, recordedAt, value, events, outbox FROM massion_operation ORDER BY cursor ASC;
  RETURN { schemaVersion: 2, head: $feed.cursor, operations: $operations };
};
COMMIT TRANSACTION;
`;

/** Restore identity is read with the same snapshot as the journal used to verify it. */
export const RESTORE_READBACK_QUERY = `
BEGIN TRANSACTION;
RETURN {
  LET $feed = SELECT * FROM ONLY massion_feed:global;
  IF $feed = NONE OR $feed.schemaVersion != 2 { THROW 'Storage event feed is not initialized'; };
  LET $operations = SELECT cursor, aggregateId, commandId, fingerprint, contentDigest, expectedRevision,
    revision, recordedAt, value, events, outbox FROM massion_operation ORDER BY cursor ASC;
  RETURN { restoreId: $feed.restoreId, checksum: $feed.restoredJournalChecksum, restoredHead: $feed.restoredHead,
    journal: { schemaVersion: 2, head: $feed.cursor, operations: $operations } };
};
COMMIT TRANSACTION;
`;

/** Prepared rows are data only. Rebuild projections atomically, holding all historic effects. */
export const RESTORE_JOURNAL_QUERY = `
BEGIN TRANSACTION;
RETURN {
  LET $feed = SELECT * FROM ONLY massion_feed:global;
  IF $feed = NONE OR $feed.schemaVersion != 2 { THROW 'Storage event feed is not initialized'; };
  IF $feed.cursor != 0 OR $feed.restoreId != NONE OR array::len(SELECT id FROM massion_feed) != 1 OR
    array::len(SELECT id FROM massion_operation LIMIT 1) > 0 OR
    array::len(SELECT id FROM massion_state LIMIT 1) > 0 OR
    array::len(SELECT id FROM massion_audit LIMIT 1) > 0 OR
    array::len(SELECT id FROM massion_event LIMIT 1) > 0 OR
    array::len(SELECT id FROM massion_outbox LIMIT 1) > 0 OR
    array::len(SELECT id FROM massion_host_settings LIMIT 1) > 0 {
    THROW 'Journal restore requires a fresh empty initialized database';
  };
  FOR $entry IN $operations {
    LET $row = $entry.operation;
    LET $state = type::record('massion_state', $entry.aggregateKey);
    LET $operation = type::record('massion_operation', $entry.operationKey);
    UPSERT $state CONTENT { aggregateId: $row.aggregateId, revision: $row.revision, value: $row.value };
    CREATE $operation CONTENT {
      cursor: $row.cursor, aggregateId: $row.aggregateId, aggregate: $state, commandId: $row.commandId,
      fingerprint: $row.fingerprint, contentDigest: $row.contentDigest,
      expectedRevision: $row.expectedRevision, revision: $row.revision, recordedAt: $row.recordedAt,
      value: $row.value, events: $row.events, outbox: $row.outbox
    };
    CREATE type::record('massion_audit', $entry.operationKey) CONTENT {
      cursor: $row.cursor, aggregate: $state, operation: $operation, aggregateId: $row.aggregateId,
      commandId: $row.commandId, fingerprint: $row.fingerprint, contentDigest: $row.contentDigest,
      expectedRevision: $row.expectedRevision, revision: $row.revision, recordedAt: $row.recordedAt
    };
    FOR $event IN $entry.eventRows {
      CREATE type::record('massion_event', $event.key) CONTENT {
        cursor: $row.cursor, aggregate: $state, operation: $operation, revision: $row.revision,
        ordinal: $event.ordinal, payload: $event.payload
      };
    };
    FOR $effect IN $entry.outboxRows {
      CREATE type::record('massion_outbox', $effect.key) CONTENT {
        cursor: $row.cursor, aggregate: $state, operation: $operation, revision: $row.revision,
        ordinal: $effect.ordinal, payload: $effect.payload, status: 'restored-held'
      };
    };
  };
  UPDATE massion_feed:global SET cursor = $head, restoreId = $restoreId,
    restoredJournalChecksum = $checksum, restoredHead = $head;
  RETURN { status: 'restored', head: $head, checksum: $checksum, restoreId: $restoreId };
};
COMMIT TRANSACTION;
`;

// Target: SurrealDB 4.x. A single query body is essential for an HTTP transaction.
export const COMMIT_QUERY = `
BEGIN TRANSACTION;
RETURN {
LET $feed = SELECT * FROM ONLY massion_feed:global;
IF $feed = NONE OR $feed.schemaVersion != 2 { THROW 'Storage event feed is not initialized'; };
IF $expectedFeed != '' AND $feed.feedId != $expectedFeed { RETURN {status:'feed-mismatch',feedId:$feed.feedId}; };
LET $state = type::record('massion_state', $aggregateKey);
LET $operation = type::record('massion_operation', $operationKey);
LET $existing = SELECT * FROM ONLY $operation;
IF $existing != NONE {
  IF $existing.aggregateId != $aggregateId OR $existing.commandId != $commandId OR $existing.fingerprint != $fingerprint OR $existing.contentDigest != $contentDigest {
    RETURN { status: 'conflict', revision: $existing.revision, reason: 'idempotency' };
  };
  RETURN { status: 'replayed', revision: $existing.revision, value: $existing.value };
};
LET $current = SELECT * FROM ONLY $state;
LET $actual = IF $current = NONE { 0 } ELSE { $current.revision };
IF $actual != $expectedRevision {
  RETURN { status: 'conflict', revision: $actual, reason: 'revision' };
};
IF $requiresKey != '' {
  LET $requiredState = SELECT * FROM ONLY type::record('massion_state', $requiresKey);
  LET $requiredActual = IF $requiredState = NONE { 0 } ELSE { $requiredState.revision };
  IF $requiredActual != $requiredRevision { RETURN { status: 'conflict', revision: $actual, reason: 'requires' }; };
};
IF $deadlinePassed { RETURN { status: 'conflict', revision: $actual, reason: 'deadline' }; };
LET $next = $actual + 1;
IF $feed.cursor >= 9007199254740991 { THROW 'Event cursor exhausted'; };
LET $cursor = $feed.cursor + 1;
UPDATE massion_feed:global SET cursor = $cursor;
IF $current = NONE {
  CREATE $state CONTENT { aggregateId: $aggregateId, revision: $next, value: $value };
} ELSE {
  UPDATE $state CONTENT { aggregateId: $aggregateId, revision: $next, value: $value };
};
CREATE $operation CONTENT {
  cursor: $cursor,
  aggregateId: $aggregateId, aggregate: $state, commandId: $commandId,
  fingerprint: $fingerprint, contentDigest: $contentDigest,
  expectedRevision: $expectedRevision, revision: $next, recordedAt: $recordedAt,
  value: $value, events: $events, outbox: $outbox
};
CREATE type::record('massion_audit', $operationKey) CONTENT {
  cursor: $cursor,
  aggregate: $state, operation: $operation, aggregateId: $aggregateId,
  commandId: $commandId, fingerprint: $fingerprint, contentDigest: $contentDigest,
  expectedRevision: $expectedRevision, revision: $next, recordedAt: $recordedAt
};
FOR $entry IN $eventRows {
  CREATE type::record('massion_event', $entry.key) CONTENT {
    cursor: $cursor, aggregate: $state, operation: $operation, revision: $next,
    ordinal: $entry.ordinal, payload: $entry.payload
  };
};
FOR $entry IN $outboxRows {
  CREATE type::record('massion_outbox', $entry.key) CONTENT {
    cursor: $cursor, aggregate: $state, operation: $operation, revision: $next,
    ordinal: $entry.ordinal, payload: $entry.payload, status: 'pending'
  };
};
RETURN { status: 'committed', revision: $next, value: $value };
};
COMMIT TRANSACTION;
`;

function oneResult(results: unknown[]): unknown {
  // HTTP RPC 3.3 returns null results for BEGIN/COMMIT around the block.
  if (results.length === 1) return results[0];
  const values = results.filter((value) => value !== null);
  if (values.length !== 1) throw new StorageProtocolError('Expected one transaction RETURN value');
  return values[0];
}
function commitResult<T>(value: unknown): CommitResult<T> {
  if (!object(value) || !revision(value.revision)) throw new StorageProtocolError('Invalid commit result');
  if (value.status === 'conflict' && ['revision', 'idempotency', 'requires', 'deadline'].includes(String(value.reason))) {
    return { status: 'conflict', revision: value.revision, reason: value.reason as 'revision' | 'idempotency' | 'requires' | 'deadline' };
  }
  if (['committed', 'replayed'].includes(String(value.status)) && value.revision > 0 && Object.hasOwn(value, 'value')) {
    return { status: value.status as 'committed' | 'replayed', revision: value.revision, value: copy(value.value) as T };
  }
  throw new StorageProtocolError('Invalid commit result');
}

function journalRestoreVariables<T>(journal:PortableJournal<T>,restoreId:string) {
  const operations=journal.operations.map(operation=>{
    const operationKey=hash(operation.commandId);
    const rows=(values:readonly unknown[])=>values.map((payload,ordinal)=>({key:`${operationKey}_${ordinal}`,ordinal,payload}));
    return {operation,operationKey,aggregateKey:hash(operation.aggregateId),eventRows:rows(operation.events),outboxRows:rows(operation.outbox)};
  });
  return {operations,head:journal.head,checksum:journalChecksum(journal),restoreId};
}
/** Offline byte measurement only; neither a server-capacity probe nor a write. */
export function journalRestoreRpcRequestBytes<T>(value:PortableJournal<T>):number {
  const journal=validateJournal<T>(value);
  return Buffer.byteLength(httpRpcQueryBody(RESTORE_JOURNAL_QUERY,journalRestoreVariables(journal,MEASURE_UUID),MEASURE_UUID).body,'utf8');
}

export class SurrealStore<T> implements Store<T> {
  private readonly writeListeners=new Set<(id?:string,value?:T)=>void>();
  onWrite(listener:(id?:string,value?:T)=>void){this.writeListeners.add(listener);return ()=>{this.writeListeners.delete(listener);};}
  private commitQueue: Promise<void> = Promise.resolve();
  private readonly transport: QueryTransport;
  private readonly clock: () => Date;
  constructor(transport: QueryTransport, clock: () => Date = () => new Date()) { this.transport = transport; this.clock = clock; }
  async load(id: string): Promise<Snapshot<T> | null> {
    identifier(id, 'id');
    const result = oneResult(await this.transport.query(LOAD_QUERY, { aggregateKey: hash(id) }));
    if (result === null) return null;
    if (!object(result) || result.aggregateId !== id || !revision(result.revision) || result.revision === 0 || !Object.hasOwn(result, 'value')) {
      throw new StorageProtocolError('Invalid stored snapshot');
    }
    return { revision: result.revision, value: copy(result.value) as T };
  }
  async readEvents(after: number, limit = 100): Promise<EventPage> {
    eventBounds(after, limit);
    return eventPage(oneResult(await this.transport.query(EVENTS_QUERY, { after, limit })), after, limit);
  }
  async readState(id?: string): Promise<ReadState<T>> {
    if (id !== undefined) identifier(id, 'id');
    const result = oneResult(await this.transport.query(READ_STATE_QUERY,{aggregateKey:id === undefined ? '' : hash(id)}));
    if (!object(result) || typeof result.feedId !== 'string' || !result.feedId || !revision(result.cursor)) throw new StorageProtocolError('Invalid read boundary');
    const state = result.state;
    if (state !== null && (!object(state) || state.aggregateId !== id || !revision(state.revision) || state.revision === 0 || !Object.hasOwn(state,'value'))) throw new StorageProtocolError('Invalid read snapshot');
    return {feedId:result.feedId,cursor:result.cursor,snapshot:state === null ? null : {revision:(state as Record<string,unknown>).revision as number,value:copy((state as Record<string,unknown>).value) as T}};
  }
  async readCatchup(after: number, feedId?: string, limit = 100): Promise<CatchupPage> {
    eventBounds(after,limit);if (feedId !== undefined) identifier(feedId,'feedId');
    const result = oneResult(await this.transport.query(CATCHUP_QUERY,{after,limit,feedId:feedId ?? ''}));
    if (!object(result) || typeof result.feedId !== 'string' || !result.feedId || !revision(result.head)) throw new StorageProtocolError('Invalid catch-up identity');
    if (feedId !== undefined && result.feedId !== feedId) throw new EventCursorError(after,result.head);
    return {...eventPage(result,after,limit),feedId:result.feedId};
  }
  async exportJournal(): Promise<PortableJournal<T>> {
    const result = oneResult(await this.transport.query(EXPORT_JOURNAL_QUERY, {}));
    try { return validateJournal<T>(result); }
    catch (cause) { throw new StorageProtocolError(`Invalid stored journal: ${cause instanceof Error ? cause.message : String(cause)}`); }
  }
  async restoreJournal(value: PortableJournal<T>): Promise<JournalRestoreResult> {
    for(const listener of this.writeListeners)listener();
    // Validate and isolate every byte before queueing or touching the database.
    const journal = validateJournal<T>(value);
    const result = this.commitQueue.then(async()=>{try{return await this.restoreOnce(journal);}finally{for(const listener of this.writeListeners)listener();}});
    this.commitQueue = result.then(() => undefined, () => undefined);
    return result;
  }
  private async restoreOnce(journal: PortableJournal<T>): Promise<JournalRestoreResult> {
    const checksum = journalChecksum(journal);
    const restoreId = randomUUID();
    const variables=journalRestoreVariables(journal,restoreId);
    try {
      const result = oneResult(await this.transport.query(RESTORE_JOURNAL_QUERY, variables));
      if (!object(result) || result.status !== 'restored' || result.head !== journal.head ||
        result.checksum !== checksum || result.restoreId !== restoreId) {
        throw new StorageProtocolError('Invalid journal restore result');
      }
      return { status: 'restored', head: journal.head, checksum };
    } catch (cause) {
      // A proven rejection is final. Otherwise read exactly once, never replay the write.
      if (cause instanceof StorageQueryError) throw cause;
      try {
        const found = oneResult(await this.transport.query(RESTORE_READBACK_QUERY, {}));
        if (object(found) && found.restoreId === restoreId && found.checksum === checksum && found.restoredHead === journal.head) {
          const actual = validateJournal<T>(found.journal);
          const prefix: PortableJournal<T> = { schemaVersion: 2, head: journal.head, operations: actual.operations.slice(0, journal.head) };
          if (actual.head >= journal.head && journalChecksum(prefix) === checksum) {
            return { status: 'reconciled', head: journal.head, checksum };
          }
        }
      } catch (readError) {
        throw new RestoreOutcomeUnknownError(restoreId, checksum, journal.head, new AggregateError([cause, readError]));
      }
      throw new RestoreOutcomeUnknownError(restoreId, checksum, journal.head, cause);
    }
  }
  private async readOperation(commandId: string): Promise<Operation<T> | null> {
    identifier(commandId, 'commandId');
    const found = oneResult(await this.transport.query(OPERATION_QUERY, { operationKey: hash(commandId) }));
    if (found === null) return null;
    if (!object(found) || !revision(found.cursor) || found.cursor === 0 || !revision(found.revision) || found.revision === 0 ||
      !['aggregateId', 'commandId', 'fingerprint', 'contentDigest', 'recordedAt'].every((key) => typeof found[key] === 'string') ||
      !revision(found.expectedRevision) || !Object.hasOwn(found, 'value') || !Array.isArray(found.events) || !Array.isArray(found.outbox)) {
      throw new StorageProtocolError('Invalid stored operation');
    }
    return found as unknown as Operation<T>;
  }
  async lookupOperation(identity: OperationIdentity): Promise<ReconcileResult<T>> {
    identifier(identity.id, 'id'); identifier(identity.fingerprint, 'fingerprint');
    const existing = await this.readOperation(identity.commandId);
    if (!existing) return { status: 'unknown' };
    if (existing.aggregateId !== identity.id || existing.commandId !== identity.commandId || existing.fingerprint !== identity.fingerprint) {
      return { status: 'conflict', revision: existing.revision, reason: 'idempotency' };
    }
    return { status: 'replayed', revision: existing.revision, value: copy(existing.value) };
  }
  async reconcile(command: CommitInput<T>): Promise<ReconcileResult<T>> {
    const { input, digest } = prepare(command);
    const existing = await this.readOperation(input.commandId);
    return existing ? replay(existing, input, digest) : { status: 'unknown' };
  }
  async commit(command: CommitInput<T>): Promise<CommitResult<T>> {
    // Capture/validate before waiting: callers cannot mutate queued submissions.
    const { input } = prepare(command);
    const expectedFeed=admissionFeed.getStore() ?? '',admit=commitAdmission.getStore();
    const result = this.commitQueue.then(async()=>{
      admit?.();
      for(const listener of this.writeListeners)listener(input.id,input.value);
      try{const committed=await this.commitOnce(input,expectedFeed);for(const listener of this.writeListeners)listener(input.id,committed.status==='conflict'?undefined:committed.value);return committed;}
      catch(error){for(const listener of this.writeListeners)listener(input.id);throw error;}
    });
    this.commitQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  /** Shared post-rollback resolution: identity across the whole visibility
   * window first, then the freshest observed revision. Read-only; the
   * caller never sees a revision conflict while an applied operation
   * record may still become readable inside the window. */
  private async resolveAfterRollback(input: CommitInput<T>, cause: StorageQueryError): Promise<CommitResult<T>> {
    let observed = 0;
    for (let attempt = 0; attempt < CONFLICT_VISIBILITY_ATTEMPTS; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, CONFLICT_VISIBILITY_DELAY_MS));
      const known = await this.reconcile(input);
      if (known.status !== 'unknown') return known;
      observed = (await this.load(input.id))?.revision ?? 0;
    }
    if (observed !== input.expectedRevision) return { status: 'conflict', revision: observed, reason: 'revision' };
    throw cause;
  }
  private async commitOnce(command: CommitInput<T>,expectedFeed:string): Promise<CommitResult<T>> {
    const { input, digest, aggregateKey, operationKey } = prepare(command);
    const recordedAt=this.clock();
    // The host checks its clock before sending the query; the database applies the write one query round-trip later.
    const rows = (values: readonly unknown[]) => values.map((payload, ordinal) => ({ key: `${operationKey}_${ordinal}`, ordinal, payload }));
    const variables = {
      expectedFeed,
      aggregateId: input.id, aggregateKey, operationKey, commandId: input.commandId,
      fingerprint: input.fingerprint, contentDigest: digest, expectedRevision: input.expectedRevision,
      value: input.value, events: input.events, outbox: input.outbox,
      eventRows: rows(input.events), outboxRows: rows(input.outbox), recordedAt: recordedAt.toISOString(),deadlinePassed:input.notAfter!==undefined&&recordedAt.getTime()>input.notAfter,
      requiresKey: input.requires !== undefined ? hash(input.requires.id) : '', requiredRevision: input.requires?.revision ?? 0,
    };
    try {
      const result=oneResult(await this.transport.query(COMMIT_QUERY, variables));
      if(object(result)&&result.status==='feed-mismatch')throw new FeedAdmissionError();
      return commitResult<T>(result);
    } catch (cause) {
      if(cause instanceof FeedAdmissionError)throw cause;
      if(!(cause instanceof StorageQueryError))commitOutcomeUnknown.getStore()?.();
      // A timeout, disconnect, malformed response, or proxy error may follow a commit.
      // Read operation identity once; never retransmit COMMIT_QUERY automatically.
      try {
        const known = await this.reconcile(input);
        if (known.status !== 'unknown') return known;
        if (cause instanceof StorageQueryError) {
          // A validated statement error or transaction conflict proves this
          // transaction rolled back, so resolve it across the shared visibility
          // window: identity first, then the freshest observed revision.
          return await this.resolveAfterRollback(input, cause);
        }
      } catch (readError) {
        if (readError === cause && cause instanceof StorageQueryError) throw cause;
        if (cause instanceof StorageQueryError) throw cause;
        throw new CommitOutcomeUnknownError(input, new AggregateError([cause, readError]));
      }
      throw new CommitOutcomeUnknownError(input, cause);
    }
  }
}

/** Host connection settings outside the Mission journal, feed and backup. Never holds secret values. */
export interface HostSettingsRow {revision:number;writeId:string;updatedAt:string;value:unknown}
export interface HostDiscoveryRow {connectionId:string;configHash:string;models:unknown;hasMore:boolean}
type HostSettingsPrecondition = NonNullable<CommitInput<unknown>['requires']> & {store:Store<unknown>};
export interface HostSettingsStore {
  load(scope:string):Promise<HostSettingsRow|null>;
  /** Compare-and-set on revision. Never retried; an exception means the outcome is unknown. */
  save(scope:string,expectedRevision:number,writeId:string,value:unknown,requires?:HostSettingsPrecondition):Promise<{status:'committed';revision:number;updatedAt:string}|{status:'conflict';revision:number}|{status:'requires-conflict'}>;
  loadDiscovery(scope:string):Promise<HostDiscoveryRow[]>;
  saveDiscovery(scope:string,row:HostDiscoveryRow):Promise<void>;
}
const settingsKey=(scope:string)=>hash('settings\0'+scope);
const discoveryKey=(scope:string,connectionId:string)=>hash('discovery\0'+scope+'\0'+connectionId);
export class InMemoryHostSettings implements HostSettingsStore {
  readonly rows=new Map<string,HostSettingsRow&{scope:string}>();readonly discovery=new Map<string,HostDiscoveryRow&{scope:string}>();
  async load(scope:string){const row=this.rows.get(settingsKey(scope));return row?copy({revision:row.revision,writeId:row.writeId,updatedAt:row.updatedAt,value:row.value}):null;}
  async save(scope:string,expectedRevision:number,writeId:string,value:unknown,requires?:HostSettingsPrecondition){
    if(requires&&(!(requires.store instanceof InMemoryStore)||requires.store.currentRevision(requires.id)!==requires.revision))return {status:'requires-conflict' as const};
    const key=settingsKey(scope),actual=this.rows.get(key)?.revision??0;if(actual!==expectedRevision)return {status:'conflict' as const,revision:actual};const updatedAt=new Date().toISOString();this.rows.set(key,copy({scope,revision:actual+1,writeId,updatedAt,value}));return {status:'committed' as const,revision:actual+1,updatedAt};
  }
  async loadDiscovery(scope:string){return copy([...this.discovery.values()].filter(r=>r.scope===scope).map(({scope:_,...row})=>row));}
  async saveDiscovery(scope:string,row:HostDiscoveryRow){this.discovery.set(discoveryKey(scope,row.connectionId),copy({...row,scope}));}
}
export const HOST_SETTINGS_LOAD_QUERY=`RETURN SELECT revision, writeId, updatedAt, settings FROM ONLY type::record('massion_host_settings', $key);`;
export const HOST_SETTINGS_SAVE_QUERY=`
BEGIN TRANSACTION;
RETURN {
LET $row = SELECT revision FROM ONLY type::record('massion_host_settings', $key);
LET $actual = IF $row = NONE { 0 } ELSE { $row.revision };
IF $actual != $expectedRevision { RETURN { status: 'conflict', revision: $actual }; };
IF $requiresKey != '' {
  LET $required = SELECT revision FROM ONLY type::record('massion_state', $requiresKey);
  LET $requiredActual = IF $required = NONE { 0 } ELSE { $required.revision };
  IF $requiredActual != $requiresRevision { RETURN { status: 'requires-conflict' }; };
};
UPSERT type::record('massion_host_settings', $key) CONTENT { kind: 'settings', scope: $scope, revision: $actual + 1, writeId: $writeId, updatedAt: $updatedAt, settings: $settings };
RETURN { status: 'committed', revision: $actual + 1, updatedAt: $updatedAt };
};
COMMIT TRANSACTION;`;
export const HOST_DISCOVERY_LOAD_QUERY=`RETURN SELECT connectionId, configHash, models, hasMore FROM massion_host_settings WHERE kind = 'discovery' AND scope = $scope;`;
export const HOST_DISCOVERY_SAVE_QUERY=`UPSERT type::record('massion_host_settings', $key) CONTENT { kind: 'discovery', scope: $scope, connectionId: $connectionId, configHash: $configHash, models: $models, hasMore: $hasMore };`;
export class SurrealHostSettings implements HostSettingsStore {
  private readonly transport:QueryTransport;private readonly clock:()=>Date;
  constructor(transport:QueryTransport,clock:()=>Date=()=>new Date()){this.transport=transport;this.clock=clock;}
  async load(scope:string){
    const row=oneResult(await this.transport.query(HOST_SETTINGS_LOAD_QUERY,{key:settingsKey(scope)}));if(row===null)return null;
    if(!object(row)||!revision(row.revision)||row.revision===0||typeof row.writeId!=='string'||typeof row.updatedAt!=='string'||!Object.hasOwn(row,'settings'))throw new StorageProtocolError('Invalid stored host settings');
    return {revision:row.revision,writeId:row.writeId,updatedAt:row.updatedAt,value:copy(row.settings)};
  }
  async save(scope:string,expectedRevision:number,writeId:string,value:unknown,requires?:HostSettingsPrecondition){
    const result=oneResult(await this.transport.query(HOST_SETTINGS_SAVE_QUERY,{key:settingsKey(scope),scope,expectedRevision,writeId,updatedAt:this.clock().toISOString(),settings:value,requiresKey:requires?hash(requires.id):'',requiresRevision:requires?.revision??0}));
    if(object(result)&&result.status==='requires-conflict'&&requires)return {status:'requires-conflict' as const};
    if(object(result)&&result.status==='conflict'&&revision(result.revision))return {status:'conflict' as const,revision:result.revision};
    if(object(result)&&result.status==='committed'&&revision(result.revision)&&result.revision===expectedRevision+1&&typeof result.updatedAt==='string')return {status:'committed' as const,revision:result.revision,updatedAt:result.updatedAt};
    throw new StorageProtocolError('Invalid host settings write result');
  }
  async loadDiscovery(scope:string){const rows=oneResult(await this.transport.query(HOST_DISCOVERY_LOAD_QUERY,{scope}));if(!Array.isArray(rows))throw new StorageProtocolError('Invalid stored discovery cache');return copy(rows) as HostDiscoveryRow[];}
  async saveDiscovery(scope:string,row:HostDiscoveryRow){await this.transport.query(HOST_DISCOVERY_SAVE_QUERY,{key:discoveryKey(scope,row.connectionId),scope,...row});}
}
