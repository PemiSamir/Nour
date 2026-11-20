/**
 * Platform-independent coordinator of the NOUR database session (sub-step 5.5.2).
 *
 * It owns every rule of `client.types.ts` about sessions: single initialization, shared Promise,
 * reuse of a ready connection, `failed` and `quarantined` states, `retryNourDatabase()`, idempotent
 * closing, serialization of concurrent calls. The native client only provides the ports: opening an
 * expo-sqlite connection wrapped by Drizzle, and the runner bound to its bundle and SHA-256. The tests
 * provide sql.js ports.
 *
 * It imports no driver.
 *
 * ## States
 *
 * | State         | `open()`                          | `retry()`                                   | Left by                        |
 * |---------------|-----------------------------------|---------------------------------------------|--------------------------------|
 * | `idle`        | starts a session                  | rejects with `NourSessionUsageError`        | `open()`                       |
 * | `pending`     | the pending Promise               | the pending Promise                         | end of the attempt             |
 * | `ready`       | the same Promise                  | the same Promise                            | `close()`: `idle` or quarantine |
 * | `failed`      | the same Promise                  | a new attempt, while retries remain         | `retry()`                      |
 * | `quarantined` | the same Promise                  | the same Promise                            | never, for the process         |
 *
 * `idle` is the initial state, and the state after a confirmed `close()`: the next `open()` creates a
 * new session, with its own retry budget. There is no automatic retry.
 *
 * ## Guarantees
 *
 * - At most one connection exists at a time, and at most one migration run: a new connection is only
 *   opened from `idle`, or from `failed`, whose connection is confirmed closed.
 * - The state changes synchronously when an attempt starts, before any connection is opened, so that
 *   every concurrent call sees the pending attempt.
 * - An attempt never rejects. Its result is `ready`, `failed` (the runner reported `failed` and the
 *   connection was closed without error, or the connection could not be opened), or `quarantined`.
 * - Every `quarantined` result has a motive (`quarantineMotive`): a secondary error, or a primary
 *   `journal-inconsistent` or `foreign-keys-state-uncertain`. A runner outcome that breaks its own
 *   contract becomes a quarantine with a primary `foreign-keys-state-uncertain`, whose `cause` is
 *   that outcome. A `failed` outcome that has a motive is kept as a quarantine, with its own primary
 *   error and lists: `failed` is only kept when nothing justifies a quarantine.
 *
 * ## Scope of the quarantine
 *
 * A quarantine is terminal for the session object, which never leaves that state. The native client
 * creates exactly one session per process, as a module singleton: a quarantine is therefore a
 * quarantine for the process, as the session rules of `client.types.ts` require.
 */
import type {
  NourDatabase,
  NourDatabaseCloseResult,
  NourDatabaseFailed,
  NourDatabaseOpenResult,
  NourDatabaseQuarantined,
  NourDatabaseReady,
} from './client.types';
import type { MigrationOutcome, MigrationSqlExecutor } from './migrations/contracts';
import { MigrationError } from './migrations/errors';

/** One open connection, as provided by the platform port. */
export type NourConnection = {
  /** Synchronous access to this connection, for the runner. */
  readonly executor: MigrationSqlExecutor;
  /** The Drizzle database over this same connection, handed to the app when `ready`. */
  readonly database: NourDatabase;
  /** Closes the connection. Returning without error is the only confirmation of the closure. */
  close(): void;
};

export type NourSessionPorts = {
  /**
   * Opens a NEW connection on every call. May throw: the attempt is then `failed`, which states that
   * no connection is left open. So, before throwing, `connect` must close whatever it already opened:
   * if wrapping the native connection with Drizzle, or any step after the native opening, fails, the
   * partially opened connection is closed first, and only then is the failure thrown.
   */
  readonly connect: () => NourConnection;
  /** The runner, bound to its bundle and SHA-256, on the given connection. Expected never to reject. */
  readonly migrate: (executor: MigrationSqlExecutor) => Promise<MigrationOutcome>;
  /** Number of explicit `retry()` allowed per session after `failed`. A non-negative integer. */
  readonly maxRetries: number;
};

export type NourDatabaseSession = {
  /** `openNourDatabase()`. */
  open(): Promise<NourDatabaseOpenResult>;
  /** `retryNourDatabase()`. */
  retry(): Promise<NourDatabaseOpenResult>;
};

/** `retry()` called while no session exists: nothing has failed, so there is nothing to retry. */
export class NourSessionUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NourSessionUsageError';
  }
}

export type QuarantineMotive = 'secondary-errors' | 'journal-inconsistent' | 'foreign-keys-state-uncertain';

/** Why a failure is a quarantine, or `null` if nothing justifies one. */
export function quarantineMotive(failure: {
  readonly primary: MigrationError;
  readonly rollbackErrors: readonly unknown[];
  readonly fkRestoreErrors: readonly unknown[];
  readonly closeErrors?: readonly unknown[];
}): QuarantineMotive | null {
  if (failure.rollbackErrors.length > 0 || failure.fkRestoreErrors.length > 0 || (failure.closeErrors?.length ?? 0) > 0) {
    return 'secondary-errors';
  }
  const category = failure.primary.category;
  return category === 'journal-inconsistent' || category === 'foreign-keys-state-uncertain' ? category : null;
}

type State =
  | { readonly kind: 'idle' }
  | { readonly kind: 'pending'; readonly promise: Promise<NourDatabaseOpenResult>; readonly retries: number }
  | { readonly kind: 'ready'; readonly promise: Promise<NourDatabaseOpenResult>; readonly handle: NourDatabaseReady }
  | { readonly kind: 'failed'; readonly promise: Promise<NourDatabaseOpenResult>; readonly retries: number }
  | { readonly kind: 'quarantined'; readonly promise: Promise<NourDatabaseOpenResult> };

const CLOSED: NourDatabaseCloseResult = Object.freeze({ status: 'closed' });

const uncertain = (reason: string, cause: unknown) =>
  new MigrationError({ category: 'foreign-keys-state-uncertain', reason, cause });

/** The runner outcome, checked against its contract. Anything else becomes a justified quarantine. */
type CheckedOutcome =
  | { readonly status: 'ready' }
  | { readonly status: 'failed'; readonly primary: MigrationError }
  | Omit<NourDatabaseQuarantined, 'closeErrors'>;

function check(outcome: unknown): CheckedOutcome {
  const value = outcome as Partial<Record<'status' | 'primary' | 'rollbackErrors' | 'fkRestoreErrors', unknown>> | null;
  const violation = (reason: string) => ({
    status: 'quarantined' as const,
    primary: uncertain(`the runner broke its contract: ${reason}`, outcome),
    rollbackErrors: [],
    fkRestoreErrors: [],
  });
  if (typeof value !== 'object' || value === null) return violation('the outcome is not an object');
  if (value.status === 'ready') return { status: 'ready' };
  if (value.status !== 'failed' && value.status !== 'quarantined') return violation('unknown status');
  const { primary, rollbackErrors, fkRestoreErrors } = value;
  if (!(primary instanceof MigrationError) || !Array.isArray(rollbackErrors) || !Array.isArray(fkRestoreErrors)) {
    return violation('a failure without its primary error and error lists');
  }
  const failure = { primary, rollbackErrors: [...rollbackErrors], fkRestoreErrors: [...fkRestoreErrors] };
  const motive = quarantineMotive(failure);
  if (value.status === 'failed') {
    // A `failed` outcome with a motive breaks the runner contract: a secondary error, or a primary
    // `journal-inconsistent` or `foreign-keys-state-uncertain`. The failure is kept as a quarantine,
    // with its primary error and lists, so that no retry can reopen the database.
    return motive === null ? { status: 'failed', primary } : { status: 'quarantined', ...failure };
  }
  return motive === null ? violation('a quarantine without motive') : { status: 'quarantined', ...failure };
}

export function createNourDatabaseSession(ports: NourSessionPorts): NourDatabaseSession {
  if (!Number.isInteger(ports.maxRetries) || ports.maxRetries < 0) {
    throw new RangeError('maxRetries must be a non-negative integer');
  }

  let state: State = { kind: 'idle' };

  /** Process-wide quarantine after a failed `close()`: no further opening or retry. */
  function quarantineAfterClose(error: unknown) {
    const result: NourDatabaseQuarantined = Object.freeze({
      status: 'quarantined',
      primary: new MigrationError({ category: 'sqlite-runtime-error', reason: 'closing the database failed', cause: error }),
      rollbackErrors: [],
      fkRestoreErrors: [],
      closeErrors: [error],
    });
    state = { kind: 'quarantined', promise: Promise.resolve(result) };
  }

  function readyHandle(connection: NourConnection): NourDatabaseReady {
    let closeResult: NourDatabaseCloseResult | undefined;
    const handle: NourDatabaseReady = Object.freeze({
      status: 'ready' as const,
      database: connection.database,
      close(): NourDatabaseCloseResult {
        if (closeResult) return closeResult;
        try {
          connection.close();
          closeResult = CLOSED;
          if (state.kind === 'ready' && state.handle === handle) state = { kind: 'idle' };
        } catch (error) {
          closeResult = Object.freeze({ status: 'quarantined' as const, closeErrors: Object.freeze([error]) });
          quarantineAfterClose(error);
        }
        return closeResult;
      },
    });
    return handle;
  }

  async function attempt(): Promise<NourDatabaseOpenResult> {
    let connection: NourConnection;
    try {
      connection = ports.connect();
    } catch (cause) {
      const failed: NourDatabaseFailed = {
        status: 'failed',
        primary: new MigrationError({ category: 'sqlite-runtime-error', reason: 'opening the database failed', cause }),
        rollbackErrors: [],
        fkRestoreErrors: [],
        closeErrors: [],
      };
      return Object.freeze(failed);
    }

    let outcome: CheckedOutcome;
    try {
      outcome = check(await ports.migrate(connection.executor));
    } catch (cause) {
      outcome = {
        status: 'quarantined',
        primary: uncertain('the runner rejected instead of returning an outcome', cause),
        rollbackErrors: [],
        fkRestoreErrors: [],
      };
    }
    if (outcome.status === 'ready') return readyHandle(connection);

    // Not handed to the app: the connection is closed, and must be confirmed closed for `failed`.
    const closeErrors: unknown[] = [];
    try {
      connection.close();
    } catch (error) {
      closeErrors.push(error);
    }
    if (outcome.status === 'failed' && closeErrors.length === 0) {
      const failed: NourDatabaseFailed = {
        status: 'failed',
        primary: outcome.primary,
        rollbackErrors: [],
        fkRestoreErrors: [],
        closeErrors: [],
      };
      return Object.freeze(failed);
    }
    const quarantined: NourDatabaseQuarantined = {
      status: 'quarantined',
      primary: outcome.primary,
      rollbackErrors: outcome.status === 'quarantined' ? outcome.rollbackErrors : [],
      fkRestoreErrors: outcome.status === 'quarantined' ? outcome.fkRestoreErrors : [],
      closeErrors,
    };
    return Object.freeze(quarantined);
  }

  function start(retries: number): Promise<NourDatabaseOpenResult> {
    // The state is pending before the connection is opened: `connect` runs on a later microtask.
    const promise: Promise<NourDatabaseOpenResult> = Promise.resolve()
      .then(attempt)
      .catch((cause: unknown) => {
        const result: NourDatabaseQuarantined = {
          status: 'quarantined',
          primary: uncertain('the session coordinator failed unexpectedly', cause),
          rollbackErrors: [],
          fkRestoreErrors: [],
          closeErrors: [],
        };
        return Object.freeze(result);
      })
      .then((result) => {
        if (result.status === 'ready') state = { kind: 'ready', promise, handle: result };
        else if (result.status === 'failed') state = { kind: 'failed', promise, retries };
        else state = { kind: 'quarantined', promise };
        return result;
      });
    state = { kind: 'pending', promise, retries };
    return promise;
  }

  return {
    open() {
      return state.kind === 'idle' ? start(0) : state.promise;
    },
    retry() {
      switch (state.kind) {
        case 'idle':
          return Promise.reject(new NourSessionUsageError('retryNourDatabase() is only allowed after a failed result'));
        case 'failed':
          return state.retries < ports.maxRetries ? start(state.retries + 1) : state.promise;
        default:
          return state.promise;
      }
    },
  };
}
