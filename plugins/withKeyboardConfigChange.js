/**
 * Expo config plugin: connecting a keyboard with arrow keys changes Android's `navigation` configuration.
 * Unless the activity declares it, Android restarts the activity, closing whatever was open.
 */
const { AndroidConfig, withAndroidManifest } = require('expo/config-plugins');

module.exports = function withKeyboardConfigChange(config) {
  return withAndroidManifest(config, cfg => {
    const { $ } = AndroidConfig.Manifest.getMainActivityOrThrow(cfg.modResults);
    const changes = ($['android:configChanges'] ?? '').split('|').filter(Boolean);
    if (!changes.includes('navigation')) $['android:configChanges'] = [...changes, 'navigation'].join('|');
    return cfg;
  });
};
