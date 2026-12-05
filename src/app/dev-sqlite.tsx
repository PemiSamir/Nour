import { Redirect } from 'expo-router';
import { useMemo } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';

import { useOptionalNourDatabase } from '@/components/database-gate';
import { Surface } from '@/components/ui/surface';
import { Text } from '@/components/ui/text';
import { runDatabaseAutotest } from '@/db/dev-autotest';
import { useTheme } from '@/hooks/use-theme';
import { sizes, spacing } from '@/theme';

/**
 * Development self-test of the database (decision D3). Outside `__DEV__` the route redirects to the
 * home screen, so a release build never shows it.
 */
export default function DevSqliteScreen() {
  if (!__DEV__) return <Redirect href="/" />;
  return <Autotest />;
}

function Autotest() {
  const database = useOptionalNourDatabase();
  const { colors } = useTheme();
  const report = useMemo(() => (database ? runDatabaseAutotest(database) : null), [database]);

  if (!report) {
    return (
      <Surface tone="background" style={styles.container}>
        <Text color="secondary" align="center">
          Aucune base SQLite sur cette plateforme.
        </Text>
      </Surface>
    );
  }

  return (
    <Surface tone="background" style={styles.container}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text variant="title" style={{ color: report.ok ? colors.accent.base : colors.text.primary }}>
          {report.ok ? 'Autotest réussi' : 'Autotest en échec'}
        </Text>
        <Text selectable>SQLite {report.sqliteVersion}</Text>
        {report.checks.map((check) => (
          <View key={check.label} style={styles.row}>
            <Text bold>
              {check.ok ? '✓' : '✗'} {check.label}
            </Text>
            <Text variant="caption" color="secondary" selectable>
              {check.value}
            </Text>
          </View>
        ))}
      </ScrollView>
    </Surface>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    justifyContent: 'center',
  },
  content: {
    width: '100%',
    maxWidth: sizes.maxContentWidth,
    alignSelf: 'center',
    padding: spacing.xl,
    gap: spacing.md,
  },
  row: {
    gap: spacing.xs,
  },
});
