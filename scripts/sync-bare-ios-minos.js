#!/usr/bin/env node
/**
 * App Store Connect ITMS-90208: nested Bare addon frameworks must not claim a
 * lower MinimumOSVersion in Info.plist than the Mach-O LC_BUILD_VERSION minos.
 * bare-link hardcodes 14.0; several Holepunch prebuilds (bare-module 7.5.2, …)
 * are compiled for iOS 15.0.
 *
 * Patches Info.plist in place and ad-hoc re-signs. Safe to re-run.
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MH_MAGIC_64 = 0xfeedfacf;
const MH_CIGAM_64 = 0xcffaedfe;
const MH_MAGIC = 0xfeedface;
const MH_CIGAM = 0xcefaedfe;
const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const LC_VERSION_MIN_IPHONEOS = 0x25;
const LC_BUILD_VERSION = 0x32;
const MINOS_KEY = /(<key>MinimumOSVersion<\/key>\s*<string>)([^<]*)(<\/string>)/;

const projectRoot = path.join(__dirname, '..');

function packedVersion(n) {
  const major = (n >>> 16) & 0xffff;
  const minor = (n >>> 8) & 0xff;
  const patch = n & 0xff;
  return patch ? `${major}.${minor}.${patch}` : `${major}.${minor}`;
}

function versionTuple(value) {
  const [major = 0, minor = 0, patch = 0] = String(value)
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
  return major * 10000 + minor * 100 + patch;
}

function readU32(buf, offset, swap) {
  return swap ? buf.readUInt32BE(offset) : buf.readUInt32LE(offset);
}

function minosFromLoadCommands(buf, headerOffset, swap, headerSize) {
  const ncmds = readU32(buf, headerOffset + 16, swap);
  let off = headerOffset + headerSize;
  let minos = null;

  for (let i = 0; i < ncmds && off + 8 <= buf.length; i++) {
    const cmd = readU32(buf, off, swap);
    const cmdsize = readU32(buf, off + 4, swap);
    if (cmdsize < 8) break;

    if (cmd === LC_BUILD_VERSION && cmdsize >= 24) {
      minos = packedVersion(readU32(buf, off + 12, swap));
      break;
    }

    if (cmd === LC_VERSION_MIN_IPHONEOS && cmdsize >= 16) {
      minos = packedVersion(readU32(buf, off + 8, swap));
    }

    off += cmdsize;
  }

  return minos;
}

function minosFromThin(buf, offset = 0) {
  const magic = buf.readUInt32LE(offset);
  let swap = false;
  let headerSize = 28;

  if (magic === MH_MAGIC_64) {
    headerSize = 32;
  } else if (magic === MH_CIGAM_64) {
    swap = true;
    headerSize = 32;
  } else if (magic === MH_MAGIC) {
    headerSize = 28;
  } else if (magic === MH_CIGAM) {
    swap = true;
    headerSize = 28;
  } else {
    return null;
  }

  return minosFromLoadCommands(buf, offset, swap, headerSize);
}

function readMachOMinos(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return null;

  const beMagic = buf.readUInt32BE(0);
  if (beMagic === FAT_MAGIC || beMagic === FAT_MAGIC_64) {
    const nfat = buf.readUInt32BE(4);
    const archSize = beMagic === FAT_MAGIC_64 ? 32 : 20;
    let highest = null;

    for (let i = 0; i < nfat; i++) {
      const entry = 8 + i * archSize;
      const sliceOffset =
        beMagic === FAT_MAGIC_64
          ? Number(buf.readBigUInt64BE(entry + 8))
          : buf.readUInt32BE(entry + 8);
      const sliceMinos = minosFromThin(buf, sliceOffset);
      if (sliceMinos && (highest === null || versionTuple(sliceMinos) > versionTuple(highest))) {
        highest = sliceMinos;
      }
    }

    return highest;
  }

  return minosFromThin(buf, 0);
}

function patchPropertyList(xml, minos) {
  if (MINOS_KEY.test(xml)) {
    return xml.replace(MINOS_KEY, `$1${minos}$3`);
  }
  return xml.replace(
    '</dict>',
    `  <key>MinimumOSVersion</key>\n  <string>${minos}</string>\n</dict>`
  );
}

function walkFrameworks(root, visit) {
  if (!fs.existsSync(root)) return;
  const entries = fs.readdirSync(root, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      if (entry.name.endsWith('.framework')) visit(full);
      else walkFrameworks(full, visit);
    }
  }
}

function adhocSign(resource) {
  if (os.platform() !== 'darwin') return;
  execFileSync('codesign', ['--timestamp=none', '--force', '--sign', '-', resource], {
    stdio: 'pipe',
  });
}

function defaultRoots() {
  return [
    path.join(projectRoot, 'node_modules', '@spacesops', 'react-native-bare-kit', 'ios', 'addons'),
    path.join(projectRoot, 'ios', 'Pods', 'BareKit'),
  ];
}

function syncRoot(root) {
  let patched = 0;
  walkFrameworks(root, (framework) => {
    if (!framework.includes('addons') && !path.basename(framework).startsWith('bare-')) {
      return;
    }

    const name = path.basename(framework, '.framework');
    const executable = path.join(framework, name);
    const info = path.join(framework, 'Info.plist');
    if (!fs.existsSync(executable) || !fs.existsSync(info)) return;

    const minos = readMachOMinos(fs.readFileSync(executable));
    if (!minos) return;

    const xml = fs.readFileSync(info, 'utf8');
    const current = xml.match(MINOS_KEY)?.[2];
    if (current && versionTuple(current) >= versionTuple(minos)) return;

    fs.writeFileSync(info, patchPropertyList(xml, minos));
    try {
      adhocSign(framework);
    } catch (err) {
      console.warn(
        `[sync-bare-ios-minos] codesign failed for ${path.relative(projectRoot, framework)}:`,
        err.message
      );
    }

    patched += 1;
    console.log(
      `[sync-bare-ios-minos] ${path.relative(projectRoot, framework)}: ${current ?? '(missing)'} → ${minos}`
    );
  });
  return patched;
}

function main() {
  const roots = process.argv.slice(2).length
    ? process.argv.slice(2).map((p) => path.resolve(p))
    : defaultRoots();

  const seen = new Set();
  let patched = 0;
  for (const root of roots) {
    const resolved = path.resolve(root);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    patched += syncRoot(resolved);
  }

  console.log(`[sync-bare-ios-minos] patched ${patched} framework(s)`);
}

main();
