import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

// Upstream reads task.parent.isReset without checking for a missing parent;
// some EAMS challenge scripts make the dynamic task a root, which crashed.
const nullParentPatch = {
  broken: '      if (!task2) debugger;\n      while (task2.isReset === 0',
  fixed: '      while (task2 && task2.isReset === 0',
};

const reference = path.resolve(process.argv[2] ?? '../rs-reverse');
const resolveReference = createRequire(path.join(reference, 'package.json'));
const root = path.resolve(import.meta.dirname, '..');
await build({
  entryPoints: [path.join(root, 'scripts/rs-entry.cjs')],
  outfile: path.join(root, 'vendor/rs-core.cjs'),
  bundle: true, platform: 'node', format: 'cjs', target: 'node22',
  // The upstream interpreter shares variables between direct eval calls.
  tsconfigRaw: { compilerOptions: { alwaysStrict: false } },
  packages: 'external', legalComments: 'inline',
  banner: { js: '// Derived from pysunday/rs-reverse c9c382e. See RS-LICENSE and README.md.' },
  plugins: [{
    name: 'rs-local-core',
    setup(b) {
      b.onResolve({ filter: /^@\/|^@src\/|^@utils\// }, args => {
        const relative = args.path.replace(/^@\//, '').replace(/^@src\//, 'src/').replace(/^@utils\//, 'utils/');
        return { path: resolveReference.resolve('./' + relative) };
      });
      b.onResolve({ filter: /^sdenv-extract\// }, args => ({ path: resolveReference.resolve(args.path) }));
      b.onLoad({ filter: /[\\/]utils[\\/]logger\.js$/ }, () => ({
        contents: 'module.exports = new Proxy({}, { get: () => () => {} });', loader: 'js',
      }));
      b.onLoad({ filter: /[\\/]basearr[\\/]index\.js$/ }, () => ({
        contents: `module.exports = require(${JSON.stringify(path.join(root, 'scripts/rs-basearr.cjs'))}); module.exports.adapts = {};`, loader: 'js',
      }));
      b.onLoad({ filter: /[\\/]utils[\\/]paths\.js$/ }, () => ({
        contents: 'module.exports = { exampleResolve() { throw new Error("Live challenge required"); } };', loader: 'js',
      }));
      b.onEnd(async result => {
        if (result.errors.length) return;
        const file = path.join(root, 'vendor/rs-core.cjs');
        const source = await readFile(file, 'utf8');
        if (!source.includes(nullParentPatch.broken)) return;
        await writeFile(file, source.replace(nullParentPatch.broken, nullParentPatch.fixed));
      });
    },
  }],
});
