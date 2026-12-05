/**
 * NOUR database client for the web (sub-step 5.5.2). NOUR has no SQLite database on the web: this
 * client opens nothing and returns `unsupported-platform`. Following the session rules of
 * `client.types.ts`, every call returns the same Promise.
 *
 * It must never load expo-sqlite, directly or indirectly: its only import is a type import, erased at
 * build time. `tests/db/client-web.test.ts` checks it.
 *
 * Android and iOS will resolve `client.native.ts` instead (see `client.types.ts`). Until that file
 * exists, Metro resolves this one on every platform; nothing calls a client during 5.5.2.
 */
import type { NourDatabaseUnsupported, OpenNourDatabase, RetryNourDatabase } from './client.types';

const UNSUPPORTED = Promise.resolve(Object.freeze<NourDatabaseUnsupported>({ status: 'unsupported-platform' }));

export const openNourDatabase: OpenNourDatabase = () => UNSUPPORTED;

/** Nothing can fail on the web, so there is nothing to retry: the same unsupported result. */
export const retryNourDatabase: RetryNourDatabase = () => UNSUPPORTED;
