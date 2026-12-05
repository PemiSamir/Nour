/**
 * The web client (`src/db/client.ts`): it returns `unsupported-platform` and never loads expo-sqlite.
 *
 * The "db" Jest project uses the jest-expo Node preset, whose platforms are `node` then `web`: it
 * resolves `@/db/client` as the web bundle does (`client.web.ts`, then `client.ts`), never
 * `client.native.ts`.
 */
jest.mock('expo-sqlite', () => {
  throw new Error('expo-sqlite must not be loaded on the web path');
});
jest.mock('drizzle-orm/expo-sqlite', () => {
  throw new Error('drizzle-orm/expo-sqlite must not be loaded on the web path');
});

/** Same access to the files as `tests/db/support/database.ts`: Jest runs from the project root. */
const nodeFs = jest.requireActual<{ readFileSync(file: string, encoding: 'utf8'): string }>('fs');
const jestRequire = require as unknown as { resolve(id: string): string };

/** Import specifiers of a file of `src/db`, with whether each import is type-only. */
function imports(file: string): { specifier: string; typeOnly: boolean }[] {
  const source = nodeFs.readFileSync(`src/db/${file}`, 'utf8');
  return [...source.matchAll(/^\s*import\s+(type\s+)?[^'"]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => ({
    specifier: m[2],
    typeOnly: m[1] !== undefined,
  }));
}

describe('the web client', () => {
  it('is the file Jest resolves for @/db/client, as the web bundle does', () => {
    expect(jestRequire.resolve('@/db/client').replace(/\\/g, '/')).toMatch(/\/src\/db\/client\.ts$/);
  });

  it('returns exactly unsupported-platform, and loads neither expo-sqlite nor its Drizzle driver', async () => {
    const { openNourDatabase } = jest.requireActual<typeof import('@/db/client')>('@/db/client');
    await expect(openNourDatabase()).resolves.toEqual({ status: 'unsupported-platform' });
  });

  it('returns the same Promise on every call, and concurrent calls share one result', async () => {
    const { openNourDatabase } = jest.requireActual<typeof import('@/db/client')>('@/db/client');
    const first = openNourDatabase();
    expect(openNourDatabase()).toBe(first);
    const results = await Promise.all([openNourDatabase(), openNourDatabase(), first]);
    expect(results[0]).toBe(results[1]);
    expect(results[0]).toBe(results[2]);
    expect(Object.isFrozen(results[0])).toBe(true);
  });

  it('retryNourDatabase() has nothing to retry on the web: the same unsupported Promise', () => {
    const { openNourDatabase, retryNourDatabase } = jest.requireActual<typeof import('@/db/client')>('@/db/client');
    expect(retryNourDatabase()).toBe(openNourDatabase());
  });

  it('has only type imports, so nothing is loaded at runtime', () => {
    expect(imports('client.ts')).toEqual([{ specifier: './client.types', typeOnly: true }]);
  });

  it('the shared contract has only type imports, and none from expo-sqlite', () => {
    const contract = imports('client.types.ts');
    expect(contract.length).toBeGreaterThan(0);
    expect(contract.every((i) => i.typeOnly)).toBe(true);
    expect(contract.map((i) => i.specifier).filter((s) => s.includes('expo-sqlite'))).toEqual([]);
  });

  it('the startup gate, the self-test and its route import the web-resolvable client, never a driver', () => {
    const importsOf = (path: string) =>
      [...nodeFs.readFileSync(path, 'utf8').matchAll(/^\s*import\s+(?:type\s+)?[^'"]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    const files = ['src/components/database-gate.tsx', 'src/db/dev-autotest.ts', 'src/app/dev-sqlite.tsx', 'src/app/_layout.tsx'];
    for (const file of files) {
      expect(importsOf(file).filter((s) => /expo-sqlite|expo-crypto|sql\.js|client\.native/.test(s))).toEqual([]);
    }
    expect(importsOf('src/components/database-gate.tsx')).toContain('@/db/client');
  });

  it('the migration contracts import no driver', () => {
    for (const file of ['migrations/contracts.ts', 'migrations/errors.ts', 'migrations/lexer.ts', 'migrations/bundle.ts', 'migrations/runner.ts']) {
      expect(imports(file).filter((i) => /expo-sqlite|sql\.js|drizzle-orm/.test(i.specifier))).toEqual([]);
    }
  });
});
