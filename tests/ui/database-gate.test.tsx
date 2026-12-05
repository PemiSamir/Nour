/**
 * The startup gate (`src/components/database-gate.tsx`): the five states of the database, with the
 * client replaced, so that no database is opened.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native';

import { DatabaseGate, useNourDatabase } from '@/components/database-gate';
import { Text } from '@/components/ui/text';
import type { NourDatabase, NourDatabaseOpenResult } from '@/db/client.types';
import { MigrationError } from '@/db/migrations/errors';

const mockOpen = jest.fn<Promise<NourDatabaseOpenResult>, []>();
const mockRetry = jest.fn<Promise<NourDatabaseOpenResult>, []>();
jest.mock('@/db/client', () => ({
  openNourDatabase: () => mockOpen(),
  retryNourDatabase: () => mockRetry(),
}));

const DATABASE = { marker: 'database' } as unknown as NourDatabase;
const ready: NourDatabaseOpenResult = { status: 'ready', database: DATABASE, close: () => ({ status: 'closed' }) };
const failed = (reason: string): NourDatabaseOpenResult => ({
  status: 'failed',
  primary: new MigrationError({ category: 'sqlite-runtime-error', reason, cause: new Error(reason) }),
  rollbackErrors: [],
  fkRestoreErrors: [],
  closeErrors: [],
});
const quarantined: NourDatabaseOpenResult = {
  status: 'quarantined',
  primary: new MigrationError({ category: 'journal-inconsistent', reason: 'journal row 0 has id 2, expected 1' }),
  rollbackErrors: [],
  fkRestoreErrors: [],
  closeErrors: [],
};

function App() {
  const database = useNourDatabase();
  return <Text>{`APP ${(database as unknown as { marker: string }).marker}`}</Text>;
}

/** Renders the gate and lets the open Promise settle. */
async function renderGate(result: NourDatabaseOpenResult, children = <App />) {
  mockOpen.mockResolvedValue(result);
  await render(<DatabaseGate>{children}</DatabaseGate>);
  await act(async () => {});
}

beforeEach(() => {
  mockOpen.mockReset();
  mockRetry.mockReset();
});

describe('DatabaseGate', () => {
  it('shows a loading screen while the database opens, without rendering the app', async () => {
    mockOpen.mockReturnValue(new Promise(() => undefined));
    await render(
      <DatabaseGate>
        <App />
      </DatabaseGate>
    );
    expect(screen.getByText('Préparation des données…')).toBeTruthy();
    expect(screen.queryByText(/^APP/)).toBeNull();
    expect(mockOpen).toHaveBeenCalledTimes(1);
  });

  it('ready: renders the app with the database', async () => {
    await renderGate(ready);
    expect(screen.getByText('APP database')).toBeTruthy();
  });

  it('failed: a blocking screen with one retry, which opens the app once ready', async () => {
    await renderGate(failed('opening the database failed'));
    expect(screen.getByText('Les données n’ont pas pu être préparées')).toBeTruthy();
    expect(screen.getByText(/opening the database failed/)).toBeTruthy();
    expect(screen.queryByText(/^APP/)).toBeNull();
    mockRetry.mockResolvedValue(ready);
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Réessayer' }));
    });
    expect(mockRetry).toHaveBeenCalledTimes(1);
    expect(screen.getByText('APP database')).toBeTruthy();
  });

  it('failed again after the retry: no further retry button, the app stays blocked', async () => {
    await renderGate(failed('first'));
    mockRetry.mockResolvedValue(failed('second'));
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Réessayer' }));
    });
    expect(screen.getByText(/second/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Réessayer' })).toBeNull();
    expect(screen.getByText(/Fermez puis rouvrez/)).toBeTruthy();
    expect(screen.queryByText(/^APP/)).toBeNull();
  });

  it('quarantined: a blocking screen, no retry, never a deletion', async () => {
    await renderGate(quarantined);
    expect(screen.getByText('Données mises à l’abri')).toBeTruthy();
    expect(screen.getByText(/Aucune donnée n’a été supprimée/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText(/^APP/)).toBeNull();
  });

  it('unsupported platform: the app without database, with a notice', async () => {
    await renderGate({ status: 'unsupported-platform' }, <Text>APP web</Text>);
    expect(screen.getByText('APP web')).toBeTruthy();
    expect(screen.getByText('Version web : aucune donnée n’est enregistrée.')).toBeTruthy();
  });
});
