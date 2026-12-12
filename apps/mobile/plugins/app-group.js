/**
 * The App Group the app shares with its widgets, extensions and watch app. Native code reads it
 * from the `RakazoAppGroup` Info.plist key the plugins write, never from its own copy of the rule.
 */
function appGroup(config) {
  return `group.${config.ios?.bundleIdentifier}`;
}

module.exports = { appGroup };
