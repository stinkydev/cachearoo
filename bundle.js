// Turns the compiled server in build/app into one file, build/app/app.js, so
// the installers ship no node_modules. The one native module, leveldown, is
// loaded with node-gyp-build(__dirname), which finds its binary in a prebuilds
// folder next to the bundle: copy the one for the platform being packaged.
//
// Runs after build-backend (tsc). It bundles tsc's output, not src: esbuild
// can't bundle `import * as level from 'level'; level(...)` from TypeScript
// source, which tsc compiles to a plain require.
const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const appDir = path.join(__dirname, 'build', 'app');
const bundleFile = path.join(__dirname, 'build', 'app.bundle.js');

// The installer is built on the platform it is for (the Windows one on
// Windows, the .deb on Linux), so package that platform's binary.
const target = process.env.CACHEAROO_TARGET || `${process.platform}-${process.arch}`;

async function run() {
  const result = await esbuild.build({
    entryPoints: [path.join(appDir, 'app.js')],
    outfile: bundleFile,
    bundle: true,
    platform: 'node',
    target: 'node24',
    legalComments: 'eof',
    logLevel: 'silent',
  });
  // A warning here, such as calling an import namespace, means the bundle
  // would fail at run time: stop the build instead.
  if (result.warnings.length > 0) {
    const messages = await esbuild.formatMessages(result.warnings, { kind: 'warning' });
    throw new Error(`esbuild warnings:\n${messages.join('\n')}`);
  }

  const prebuilds = path.join(path.dirname(require.resolve('leveldown/package.json')), 'prebuilds', target);
  if (!fs.existsSync(prebuilds)) {
    throw new Error(`leveldown has no prebuilt binary for ${target} (looked in ${prebuilds})`);
  }

  fs.rmSync(appDir, { recursive: true, force: true });
  fs.mkdirSync(appDir, { recursive: true });
  fs.renameSync(bundleFile, path.join(appDir, 'app.js'));
  fs.cpSync(prebuilds, path.join(appDir, 'prebuilds', target), { recursive: true });

  const size = fs.statSync(path.join(appDir, 'app.js')).size;
  console.log(`Bundled build/app/app.js (${(size / 1024 / 1024).toFixed(1)} MB), leveldown for ${target}`);
}

run().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
