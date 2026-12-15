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

const noAi = process.env.POSTIZ_LITE_NO_AI === '1';

const isAiOrWeb3Package = (name) =>
  name === 'ai' ||
  name === 'openai' ||
  name === 'js-tiktoken' ||
  name === 'elkjs' ||
  name === 'viem' ||
  name === 'ox' ||
  name === 'abitype' ||
  name.startsWith('@copilotkit/') ||
  name.startsWith('@mastra/') ||
  name.startsWith('@ag-ui/') ||
  name.startsWith('@ai-sdk/') ||
  name.startsWith('@langchain/') ||
  name.startsWith('@a2ui/') ||
  name.startsWith('@neynar/');

const skipPackage = (name) =>
  name === 'prisma' ||
  name === '@prisma/engines' ||
  name === '@prisma/studio-core' ||
  name === '@prisma/dev' ||
  name === '@prisma/config' ||
  name === '@prisma/fetch-engine' ||
  name === '@prisma/get-platform' ||
  name === '@prisma/streams-local' ||
  name === '@prisma/query-plan-executor' ||
  name === 'typescript' ||
  name === 'webpack' ||
  name === 'playwright' ||
  name === 'playwright-core' ||
  name === 'mysql2' ||
  name === 'better-sqlite3' ||
  name === 'sentry' ||
  name === '@sentry/bundler-plugins' ||
  name === 'oxc-parser' ||
  name.startsWith('@oxc-parser/') ||
  name.startsWith('@next/swc-') ||
  name.startsWith('@electric-sql/pglite') ||
  (noAi && isAiOrWeb3Package(name));

function include(name, from = path.resolve('package.json'), optional = false) {
  if (skipPackage(name)) return;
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
  'next',
  '@nestjs/platform-express',
  'reflect-metadata',
]) {
  include(name);
}
const backend = 'apps/backend/dist';
for (const file of fs.readdirSync(backend, { recursive: true })) {
  if (!file.endsWith('.js')) continue;
  if (
    noAi &&
    /(?:^|\/)(?:chat|agent)\/|copilot\.controller\.js$|neynar\.client\.js$/.test(
      file
    )
  ) {
    continue;
  }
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

const skipFile = (file) =>
  /\.(?:[cm]?js\.map|d\.[cm]?ts(?:\.map)?)$/.test(file) ||
  /\/@prisma\/studio-core\/dist\/(?:ui(?:\/|$)|metafile-.*\.json$)/.test(
    file
  ) ||
  /\/@prisma\/dev\/dist\/runtime-assets(?:\/|$)/.test(file) ||
  /\/prisma\/build\/studio\./.test(file) ||
  /\/query_compiler_(?:fast|small)_bg\.(?:mysql|sqlite|sqlserver|cockroachdb)\./.test(
    file
  ) ||
  /\/query_compiler_small_bg\./.test(file) ||
  /\/next\/dist\/(?:docs|esm|bundle-analyzer|next-devtools)(?:\/|$)/.test(
    file
  ) ||
  /\/next\/dist\/compiled\/(?:react-dom-experimental|react-server-dom-webpack-experimental|react-server-dom-turbopack-experimental|babel|babel-packages|next-devtools|terser|postcss-preset-env|sass-loader|css-loader|style-loader|mini-css-extract-plugin|webpack-sources)(?:\/|$)/.test(
    file
  ) ||
  /\/next\/dist\/compiled\/next-server\/.*(?:\.dev\.js|-experimental\.runtime\.)/.test(
    file
  ) ||
  /\/next\/dist\/compiled\/react-dom\/cjs\/.*(?:\.development\.js|\.profiling\.js)$/.test(
    file
  );

for (const directory of packages) {
  const relative = path.relative(modules, directory);
  if (relative.startsWith('..'))
    throw new Error(`Unexpected package path: ${relative}`);
  if (relative.includes('/node_modules/')) continue;
  fs.cpSync(directory, path.join(output, relative), {
    recursive: true,
    verbatimSymlinks: true,
    filter(file) {
      if (skipFile(file)) return false;
      const api = /\/googleapis\/build\/src\/apis\/([^/]+)$/.exec(file);
      return !api || google.has(api[1]);
    },
  });
}
