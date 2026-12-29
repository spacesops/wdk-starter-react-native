const { withPodfile } = require('@expo/config-plugins');

const PATCH_START = '## >>> spaces-wallet bare-kit iOS MinimumOSVersion';
const PATCH_END = '## <<< spaces-wallet bare-kit iOS MinimumOSVersion';

/**
 * App Store Connect ITMS-90208: bare-link writes MinimumOSVersion 14.0 into
 * addon frameworks whose Mach-O minos is 15.0 (bare-module 7.5.2 and others).
 * CocoaPods copies those xcframeworks into Pods after prepare_command, so
 * patch after pod install — not only in node_modules.
 */
function buildPatch() {
  return [
    PATCH_START,
    "  minos_script = File.expand_path('../scripts/sync-bare-ios-minos.js', __dir__)",
    '  if File.exist?(minos_script)',
    "    Pod::UI.puts '[spaces-wallet] syncing Bare addon MinimumOSVersion to Mach-O minos'",
    "    system('node', minos_script) || Pod::UI.warn('[spaces-wallet] sync-bare-ios-minos.js failed')",
    '  end',
    PATCH_END,
  ].join("\n");
}

module.exports = function withBareIosMinos(config) {
  return withPodfile(config, (modConfig) => {
    let podfile = modConfig.modResults.contents;
    const patch = buildPatch();

    if (!/^\s*post_install\s+do\s+\|installer\|/m.test(podfile)) {
      podfile += `

post_install do |installer|
end
`;
    }

    if (podfile.includes(PATCH_START)) {
      podfile = podfile.replace(new RegExp(`${PATCH_START}[\\s\\S]*?${PATCH_END}`), patch);
    } else {
      podfile = podfile.replace(
        /^\s*post_install\s+do\s+\|installer\|.*$/m,
        (match) => `${match}\n\n${patch}`
      );
    }

    modConfig.modResults.contents = podfile;
    return modConfig;
  });
};
