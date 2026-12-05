import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Surface } from '@/components/ui/surface';
import { Text } from '@/components/ui/text';
import { openNourDatabase, retryNourDatabase } from '@/db/client';
import {
  NOUR_DATABASE_MAX_RETRIES,
  type NourDatabase,
  type NourDatabaseFailure,
  type NourDatabaseOpenResult,
} from '@/db/client.types';
import { useTheme } from '@/hooks/use-theme';
import { radii, sizes, spacing } from '@/theme';

type GateState = { readonly status: 'loading' } | NourDatabaseOpenResult;

const LOADING: GateState = { status: 'loading' };
/**
 * The web has no database (`client.ts`). Starting from that state keeps the static web export
 * rendering the screens instead of a loading indicator.
 */
const INITIAL: GateState = Platform.OS === 'web' ? { status: 'unsupported-platform' } : LOADING;

/** The database handed to the app: set only when the result is `ready`, `null` on the web. */
const DatabaseContext = createContext<NourDatabase | null>(null);

/**
 * The NOUR database, for screens rendered inside `DatabaseGate`. Throws on the web, which has no
 * database: a screen that needs one must not be reachable there.
 */
export function useNourDatabase(): NourDatabase {
  const database = useContext(DatabaseContext);
  if (database === null) throw new Error('The NOUR database is not available on this platform');
  return database;
}

/** The database, or `null` on the web: for screens that also render without one. */
export function useOptionalNourDatabase(): NourDatabase | null {
  return useContext(DatabaseContext);
}

/**
 * Opens the database once at startup, then renders the app only when it is `ready` (or on the web,
 * which has none). `failed` offers the single manual retry; `quarantined` blocks the app for the
 * process, without any retry. Nothing here ever deletes or resets the database.
 */
export function DatabaseGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<GateState>(INITIAL);
  const [retries, setRetries] = useState(0);

  useEffect(() => {
    let active = true;
    void openNourDatabase().then((result) => {
      if (active) setState(result);
    });
    return () => {
      active = false;
    };
  }, []);

  const retry = useCallback(() => {
    setRetries((count) => count + 1);
    setState(LOADING);
    // `retryNourDatabase()` rejects only when no session exists, which a failed result excludes.
    void retryNourDatabase()
      .catch(() => openNourDatabase())
      .then(setState);
  }, []);

  switch (state.status) {
    case 'loading':
      return <LoadingScreen />;
    case 'ready':
      return <DatabaseContext.Provider value={state.database}>{children}</DatabaseContext.Provider>;
    case 'unsupported-platform':
      return (
        <DatabaseContext.Provider value={null}>
          <WebNotice />
          {children}
        </DatabaseContext.Provider>
      );
    case 'failed':
      return <FailedScreen failure={state} onRetry={retries < NOUR_DATABASE_MAX_RETRIES ? retry : undefined} />;
    case 'quarantined':
      return <QuarantinedScreen failure={state} />;
  }
}

function Centered({ children }: { children: ReactNode }) {
  return (
    <Surface tone="background" style={styles.container}>
      <SafeAreaView style={styles.content}>{children}</SafeAreaView>
    </Surface>
  );
}

function LoadingScreen() {
  const { colors } = useTheme();
  return (
    <Centered>
      <ActivityIndicator color={colors.accent.base} accessibilityLabel="Préparation des données" />
      <Text color="secondary" align="center">
        Préparation des données…
      </Text>
    </Centered>
  );
}

/** Technical details, in development builds only. */
function DevDetails({ failure }: { failure: NourDatabaseFailure }) {
  if (!__DEV__) return null;
  const secondary = failure.rollbackErrors.length + failure.fkRestoreErrors.length + failure.closeErrors.length;
  return (
    <Text variant="caption" color="secondary" align="center" selectable>
      {failure.primary.message}
      {secondary > 0 ? `\n${secondary} erreur(s) secondaire(s)` : ''}
    </Text>
  );
}

function FailedScreen({ failure, onRetry }: { failure: NourDatabaseFailure; onRetry?: () => void }) {
  const { colors } = useTheme();
  return (
    <Centered>
      <Text variant="title" align="center">
        Les données n’ont pas pu être préparées
      </Text>
      <Text color="secondary" align="center">
        Aucune donnée n’a été modifiée ni supprimée.
        {onRetry ? '' : ' Fermez puis rouvrez l’application pour réessayer.'}
      </Text>
      <DevDetails failure={failure} />
      {onRetry ? (
        <Pressable
          accessibilityRole="button"
          onPress={onRetry}
          style={({ pressed }) => [
            styles.button,
            { backgroundColor: colors.accent.base, opacity: pressed ? 0.8 : 1 },
          ]}>
          <Text bold style={{ color: colors.text.onAccent }}>
            Réessayer
          </Text>
        </Pressable>
      ) : null}
    </Centered>
  );
}

function QuarantinedScreen({ failure }: { failure: NourDatabaseFailure }) {
  return (
    <Centered>
      <Text variant="title" align="center">
        Données mises à l’abri
      </Text>
      <Text color="secondary" align="center">
        NOUR a détecté un état inattendu de ses données et ne les utilisera pas pendant cette session.
        Aucune donnée n’a été supprimée. Ne désinstallez pas l’application : fermez-la puis rouvrez-la.
      </Text>
      <DevDetails failure={failure} />
    </Centered>
  );
}

function WebNotice() {
  return (
    <Surface tone="elevated" paddingVertical="sm" paddingHorizontal="md">
      <Text variant="caption" color="secondary" align="center">
        Version web : aucune donnée n’est enregistrée.
      </Text>
    </Surface>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    flexDirection: 'row',
    justifyContent: 'center',
  },
  content: {
    flex: 1,
    maxWidth: sizes.maxContentWidth,
    paddingHorizontal: spacing.xl,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.md,
  },
  button: {
    minHeight: sizes.touchTarget,
    paddingHorizontal: spacing.xl,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
