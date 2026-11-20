/**
 * Expo's default Metro configuration, with `.sql` as a source extension for the Drizzle migrations
 * imported by `drizzle/migrations.js` (inlined by babel-plugin-inline-import, see babel.config.js).
 */
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);

config.resolver.sourceExts.push('sql');

module.exports = config;
