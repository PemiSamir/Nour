/**
 * babel-preset-expo stays the only preset: it keeps the React Compiler, enabled by
 * `experiments.reactCompiler` in app.json and passed by the Expo CLI.
 *
 * inline-import replaces each `import x from './file.sql'` with the file content as a string, so that
 * `drizzle/migrations.js` bundles the SQL migrations. The SQL is fixed at transform time: after editing
 * a `.sql` file, restart Metro with `npx expo start --clear` (src/db/README.md).
 */
module.exports = function (api) {
  api.cache(true);
  return {
    presets: ['babel-preset-expo'],
    plugins: [['inline-import', { extensions: ['.sql'] }]],
  };
};
