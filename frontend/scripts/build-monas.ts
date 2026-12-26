import fs from 'node:fs';
import path from 'node:path';
import { MONOLITH_VERSION } from '../server/config.ts';
import { buildEncryptedMonasPackage, buildMonasPackage } from '../server/updates/monasBuilder.ts';

async function main() {
  const args = process.argv.slice(2);
  let targetVersion = MONOLITH_VERSION;
  let minFromVersion = '1.1.7';
  let outDir = process.cwd();
  let explicitOutFile = '';
  let legacyV117 = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--version' && args[i + 1]) {
      targetVersion = args[++i];
    } else if (arg === '--min-from' && args[i + 1]) {
      minFromVersion = args[++i];
    } else if (arg === '--out-dir' && args[i + 1]) {
      outDir = path.resolve(args[++i]);
    } else if (arg === '--out' && args[i + 1]) {
      explicitOutFile = path.resolve(args[++i]);
    } else if (arg === '--legacy-v117') {
      legacyV117 = true;
    }
  }

  if (legacyV117) {
    const built = await buildMonasPackage(process.cwd(), { targetVersion, minFromVersion });
    const outFile = explicitOutFile || path.join(outDir, built.filename);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, built.buffer);
    console.log(
      `Built MONOLITH v1.1.7-compatible update package: ${outFile} (${built.buffer.length} bytes)`
    );
    return;
  }

  const built = await buildEncryptedMonasPackage(process.cwd(), { targetVersion });
  const outFile = explicitOutFile || path.join(outDir, built.filename);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, built.buffer);
  console.log(
    `Built MONOLITH encrypted AES-256-GCM update package: ${outFile} (${built.buffer.length} bytes)`
  );
}

main().catch((err) => {
  console.error('[MONOLITH BUILD MONAS ERROR]', err);
  process.exit(1);
});
