import { Link } from 'expo-router';
import { StyleSheet, View } from 'react-native';

import { PlaceholderScreen } from '@/components/placeholder-screen';
import { Text } from '@/components/ui/text';
import { spacing } from '@/theme';

/** The title is shown by the stack header declared in the root layout. */
export default function SettingsScreen() {
  return (
    <View style={styles.container}>
      <PlaceholderScreen />
      {/* Development builds only: the database self-test (decision D3). */}
      {__DEV__ ? (
        <Link href="/dev-sqlite" style={styles.devLink}>
          <Text color="accent">Autotest SQLite (développement)</Text>
        </Link>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  devLink: {
    position: 'absolute',
    bottom: spacing['3xl'],
    alignSelf: 'center',
    padding: spacing.md,
  },
});
