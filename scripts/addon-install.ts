#!/usr/bin/env npx tsx
/**
 * GlassExpense Addon CLI Installer
 *
 * Usage:
 *   npm run addon:install -- /path/to/local-addon-dir
 *   npm run addon:install -- https://github.com/BryansGlizzy/GE-Automotive/releases/download/v0.1.0/ge-automotive-v0.1.0.tar.gz [sha256]
 */
import fs from 'fs';
import path from 'path';
import { ADDONS_DIR } from '../server/config.js';
import { discoverAddons, installAddonFromArchive, validateManifest } from '../server/addons/loader.js';

async function main() {
  const target = process.argv[2];
  const sha256 = process.argv[3];
  if (!target) {
    console.error('Usage: npm run addon:install -- <https-tarball-url | local-addon-directory> [sha256]');
    process.exit(1);
  }

  if (/^https:\/\//.test(target)) {
    const installed = await installAddonFromArchive(target, sha256);
    console.log(`Installed runtime addon "${installed.manifest.name}" (${installed.id} v${installed.manifest.version}) -> ${installed.dir}`);
    return;
  }

  const localDir = path.resolve(target);
  const manifestPath = path.join(localDir, 'ge-addon.json');
  if (!fs.existsSync(manifestPath)) {
    console.error(`No ge-addon.json found in ${localDir}`);
    process.exit(1);
  }
  const manifest = validateManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
  const destDir = path.join(ADDONS_DIR, manifest.id);
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.cpSync(localDir, destDir, { recursive: true });
  await discoverAddons();
  console.log(`Installed local addon "${manifest.name}" (${manifest.id} v${manifest.version}) -> ${destDir}`);
}

main().catch((err) => {
  console.error('Addon install failed:', err?.message || err);
  process.exit(1);
});
