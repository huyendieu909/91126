import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const mobileDir = path.join(repoRoot, 'packages', 'mobile-app');
const appJsonPath = path.join(mobileDir, 'app.json');
const pkgJsonPath = path.join(mobileDir, 'package.json');

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const bumpType = args.has('major') ? 'major' : args.has('minor') ? 'minor' : 'patch';

function bumpSemver(version, type) {
  const parts = String(version || '0.1.0')
    .trim()
    .split('.')
    .map((n) => Number.parseInt(n, 10));
  const major = Number.isFinite(parts[0]) ? parts[0] : 0;
  const minor = Number.isFinite(parts[1]) ? parts[1] : 0;
  const patch = Number.isFinite(parts[2]) ? parts[2] : 0;

  if (type === 'major') return `${major + 1}.0.0`;
  if (type === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

async function main() {
  const [appRaw, pkgRaw] = await Promise.all([
    fs.readFile(appJsonPath, 'utf-8'),
    fs.readFile(pkgJsonPath, 'utf-8'),
  ]);

  const appJson = JSON.parse(appRaw);
  const pkgJson = JSON.parse(pkgRaw);

  const prevVersion = appJson.expo?.version ?? pkgJson.version ?? '0.1.0';
  const prevCode = Number(appJson.expo?.android?.versionCode) || 1;
  const nextVersion = bumpSemver(prevVersion, bumpType);
  const nextCode = prevCode + 1;

  appJson.expo = appJson.expo ?? {};
  appJson.expo.version = nextVersion;
  appJson.expo.android = appJson.expo.android ?? {};
  appJson.expo.android.versionCode = nextCode;
  pkgJson.version = nextVersion;

  if (!dryRun) {
    await Promise.all([
      fs.writeFile(appJsonPath, `${JSON.stringify(appJson, null, 2)}\n`, 'utf-8'),
      fs.writeFile(pkgJsonPath, `${JSON.stringify(pkgJson, null, 2)}\n`, 'utf-8'),
    ]);
  }

  console.log(
    `[mobile-app] Version: ${prevVersion} (build ${prevCode}) -> ${nextVersion} (build ${nextCode})${dryRun ? ' (dry-run)' : ''}`,
  );
}

main().catch((err) => {
  console.error('[bump-mobile-version] Lỗi:', err);
  process.exit(1);
});
