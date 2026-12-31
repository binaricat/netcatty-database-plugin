import { packPlugin, validateTarget, checkPluginCompatibility } from '@netcatty/plugin-cli';
import { writeFile } from 'node:fs/promises';

const stage = await validateTarget('dist/package');
const requiredFeatures = stage.manifest.features?.required ?? [];
const resultCompat = checkPluginCompatibility(stage.manifest, {
  netcattyVersion: '0.0.0',
  apiVersion: '0.2.0',
  features: [...requiredFeatures, 'views.host-drawn.v2'],
});
if (!resultCompat.compatible) {
  throw new Error(resultCompat.errors.join('\n'));
}

const fileName = `netcatty-database-${stage.manifest.version}.ncpkg`;
const result = await packPlugin('dist/package', `dist/${fileName}`);
await validateTarget(result.outputPath);
await writeFile('dist/SHA256SUMS', `${result.sha256}  ${fileName}\n`);
console.log(`Validated ${result.fileCount} files: ${result.outputPath}\nSHA256 ${result.sha256}`);
