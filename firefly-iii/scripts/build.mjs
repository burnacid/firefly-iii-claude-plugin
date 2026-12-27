// Bundles the server and collects the licences of the packages that end up in the bundle.
import fs from 'node:fs';
import { build } from 'esbuild';

const { metafile } = await build({
  entryPoints: ['src/server.mjs'], outfile: 'dist/server.mjs', bundle: true, platform: 'node', target: 'node18', format: 'esm', metafile: true, logLevel: 'info',
  banner: { js: "import{createRequire}from'node:module';const require=createRequire(import.meta.url);" },
});
const dirs = new Set(Object.values(metafile.outputs).flatMap((o) => Object.entries(o.inputs)).filter(([, i]) => i.bytesInOutput)
  .map(([f]) => /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(f)?.[1]).filter(Boolean));
const parts = [...dirs].sort().map((d) => {
  const { name, version, license } = JSON.parse(fs.readFileSync(`${d}/package.json`, 'utf8'));
  const file = fs.readdirSync(d).find((f) => /^licen[cs]e/i.test(f));
  if (!file) throw new Error(`${name} has no licence file`);
  return `${name} ${version} (${license})\n\n${fs.readFileSync(`${d}/${file}`, 'utf8').replace(/\r\n/g, '\n').trim()}\n`;
});
fs.writeFileSync('dist/THIRD-PARTY-LICENSES.txt', `dist/server.mjs contains code from these packages.\n\n${parts.join(`\n${'-'.repeat(70)}\n\n`)}`);
