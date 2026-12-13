const fs = require('node:fs');
const path = require('node:path');
const { isBuiltin, createRequire } = require('node:module');

const modules = path.resolve('node_modules');
const output = path.resolve('lite-runtime/node_modules');
const packages = new Set();
const google = new Set();
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const packageName = (request) =>
  request
    .split('/')
    .slice(0, request.startsWith('@') ? 2 : 1)
    .join('/');

function include(name, from = path.resolve('package.json'), optional = false) {
  const search =
    createRequire(from).resolve.paths(`${name}/package.json`) || [];
  const directory = search
    .map((base) => path.join(base, name))
    .find((candidate) => fs.existsSync(path.join(candidate, 'package.json')));
  if (!directory) {
    if (optional) return;
    throw new Error(`Missing runtime dependency ${name} from ${from}`);
  }
  if (packages.has(directory)) return;
  packages.add(directory);
  const manifest = path.join(directory, 'package.json');
  const metadata = json(manifest);
  for (const dependency of Object.keys(metadata.dependencies || {})) {
    include(
      dependency,
      manifest,
      !!metadata.optionalDependencies?.[dependency]
    );
  }
  for (const peer of Object.keys({
    ...metadata.optionalDependencies,
    ...metadata.peerDependencies,
  }))
    include(peer, manifest, true);
}

for (const name of [
  'prisma',
  'next',
  '@sentry/nextjs',
  '@nestjs/platform-express',
  'reflect-metadata',
]) {
  include(name);
}
const backend = 'apps/backend/dist';
for (const file of fs.readdirSync(backend, { recursive: true })) {
  if (!file.endsWith('.js')) continue;
  const code = fs.readFileSync(path.join(backend, file), 'utf8');
  for (const [, request] of code.matchAll(
    /\b(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/g
  )) {
    if (/^[./]/.test(request) || isBuiltin(request)) continue;
    const name = packageName(request);
    if (name === '@temporalio/worker' || name === 'nestjs-temporal-core')
      continue;
    if (name === 'googleapis') {
      const api = /^googleapis\/build\/src\/apis\/(\w+)/.exec(request);
      if (!api) throw new Error(`Use a narrow Google API import: ${request}`);
      google.add(api[1]);
    }
    include(name);
  }
}
const frontend = 'apps/frontend/.next';
for (const file of fs.readdirSync(frontend, { recursive: true })) {
  const absolute = path.resolve(frontend, file);
  if (file.endsWith('.nft.json')) {
    for (const target of json(absolute).files) {
      const resolved = path.resolve(path.dirname(absolute), target);
      if (!resolved.startsWith(modules + '/')) continue;
      const name = packageName(path.relative(modules, resolved));
      if (name !== '.prisma') include(name);
    }
  } else if (
    file.startsWith('node_modules/') &&
    fs.lstatSync(absolute).isSymbolicLink()
  ) {
    include(packageName(path.relative(modules, fs.realpathSync(absolute))));
  }
}

for (const directory of packages) {
  const relative = path.relative(modules, directory);
  if (relative.startsWith('..'))
    throw new Error(`Unexpected package path: ${relative}`);
  if (relative.includes('/node_modules/')) continue;
  fs.cpSync(directory, path.join(output, relative), {
    recursive: true,
    verbatimSymlinks: true,
    filter(file) {
      if (/\.(?:[cm]?js\.map|d\.[cm]?ts(?:\.map)?)$/.test(file)) return false;
      const api = /\/googleapis\/build\/src\/apis\/([^/]+)$/.exec(file);
      return !api || google.has(api[1]);
    },
  });
}
fs.mkdirSync(path.join(output, '.bin'), { recursive: true });
fs.symlinkSync(
  fs.readlinkSync(path.join(modules, '.bin/prisma')),
  path.join(output, '.bin/prisma')
);
