/**
 * The shared client contract (`src/db/client.types.ts`) and the runner outcome (`contracts.ts`), checked
 * by `tsc --noEmit`. Every import here is type-only: Jest loads neither expo-sqlite nor its Drizzle
 * driver. The runtime assertions only keep the typed values alive.
 */
import type { ExpoSQLiteDatabase, drizzle } from 'drizzle-orm/expo-sqlite';

import type {
  NourDatabase,
  NourDatabaseCloseResult,
  NourDatabaseFailure,
  NourDatabaseOpenResult,
  NourDatabaseReady,
} from '@/db/client.types';
import type { MigrationFailure } from '@/db/migrations/contracts';
import { MigrationError } from '@/db/migrations/errors';
import type * as schema from '@/db/schema';

/** Compiles only if `T` is assignable to `U`. */
type Assignable<T extends U, U> = T;

/** What the native client will get from `drizzle(openDatabaseSync(...), { schema })`. */
type ExpoNourDatabase = ReturnType<typeof drizzle<typeof schema>>;

/** The native instance, with its `$client`, and the bare Expo class are both a `NourDatabase`. */
export type NativeIsNourDatabase = Assignable<ExpoNourDatabase, NourDatabase>;
export type ExpoClassIsNourDatabase = Assignable<ExpoSQLiteDatabase<typeof schema>, NourDatabase>;

/** The contract does not expose the driver: `$client` is not part of `NourDatabase`. */
export type NoDriverInContract = '$client' extends keyof NourDatabase ? never : true;
const noDriver: NoDriverInContract = true;

const primary = new MigrationError({ category: 'sqlite-runtime-error', reason: 'openDatabaseSync failed', cause: 'io' });

describe('client contract', () => {
  it('a failed result has no secondary error; a quarantined one keeps all four kinds apart', () => {
    const failed: NourDatabaseFailure = { status: 'failed', primary, rollbackErrors: [], fkRestoreErrors: [], closeErrors: [] };
    const quarantined: NourDatabaseFailure = {
      status: 'quarantined',
      primary,
      rollbackErrors: ['rollback'],
      fkRestoreErrors: ['pragma'],
      closeErrors: ['close'],
    };
    // @ts-expect-error a close error cannot leave the result failed
    const failedWithClose: NourDatabaseFailure = { status: 'failed', primary, rollbackErrors: [], fkRestoreErrors: [], closeErrors: ['close'] };
    // @ts-expect-error a rollback error cannot leave the result failed
    const failedWithRollback: NourDatabaseFailure = { status: 'failed', primary, rollbackErrors: ['x'], fkRestoreErrors: [], closeErrors: [] };
    // @ts-expect-error closeErrors is required
    const withoutClose: NourDatabaseFailure = { status: 'quarantined', primary, rollbackErrors: [], fkRestoreErrors: [] };
    expect([failed, quarantined, failedWithClose, failedWithRollback, withoutClose]).toHaveLength(5);
  });

  it('the runner outcome: failed has empty secondary lists', () => {
    const failed: MigrationFailure = { status: 'failed', primary, rollbackErrors: [], fkRestoreErrors: [] };
    // @ts-expect-error a restoration error cannot leave the runner outcome failed
    const failedWithPragma: MigrationFailure = { status: 'failed', primary, rollbackErrors: [], fkRestoreErrors: ['x'] };
    expect([failed, failedWithPragma]).toHaveLength(2);
  });

  it('close() reports closed only, or quarantined with its errors', () => {
    const closed: NourDatabaseCloseResult = { status: 'closed' };
    const notClosed: NourDatabaseCloseResult = { status: 'quarantined', closeErrors: ['busy'] };
    // @ts-expect-error a failed closure must carry its errors
    const silent: NourDatabaseCloseResult = { status: 'quarantined' };
    // @ts-expect-error closed carries no error
    const mixed: NourDatabaseCloseResult = { status: 'closed', closeErrors: [] };
    expect([closed, notClosed, silent, mixed, noDriver]).toHaveLength(5);
  });

  it('the open result is one of the four statuses', () => {
    const statuses = (result: NourDatabaseOpenResult) => result.status;
    type Statuses = ReturnType<typeof statuses>;
    const all: Statuses[] = ['ready', 'failed', 'quarantined', 'unsupported-platform'];
    // @ts-expect-error no other status
    const other: Statuses = 'closed';
    const close: ReturnType<NourDatabaseReady['close']>['status'][] = ['closed', 'quarantined'];
    expect([all, other, close]).toHaveLength(3);
  });
});
