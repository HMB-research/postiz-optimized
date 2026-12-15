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
  name === 'shiki' ||
  name.startsWith('@shikijs/') ||
  name.startsWith('@sentry/') ||
  name.startsWith('@copilotkit/') ||
  name.startsWith('@mastra/') ||
  name.startsWith('@ag-ui/') ||
  name.startsWith('@ai-sdk/') ||
  name.startsWith('@langchain/') ||
  name.startsWith('@a2ui/') ||
  name.startsWith('@neynar/');

const BUNDLED_BACKEND_PEERS = new Set([
  'class-validator',
  'class-transformer',
  'libphonenumber-js',
  'caniuse-lite',
]);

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
  name === 'sass' ||
  name === 'caniuse-lite' ||
  name === '@next/safe-image-optimization' ||
  name.startsWith('@next/safe-image-optimization-') ||
  name === 'playwright' ||
  name === 'playwright-core' ||
  name === 'mysql2' ||
  name === 'better-sqlite3' ||
  name === 'sentry' ||
  name === '@sentry/bundler-plugins' ||
  name === '@sentry/profiling-node' ||
  name === '@sentry/node-cpu-profiler' ||
  name === '@temporalio/worker' ||
  name === '@temporalio/client' ||
  name === 'nestjs-temporal-core' ||
  name === '@nestjs/microservices' ||
  name === '@nestjs/websockets' ||
  name === '@nestjs/platform-fastify' ||
  name.startsWith('@fastify/') ||
  name === 'cache-manager' ||
  name === 'pg-native' ||
  name === 'pg-cloudflare' ||
  name === 'fsevents' ||
  name === 'canvas' ||
  name === 'bufferutil' ||
  name === 'utf-8-validate' ||
  name === 'aws-sdk' ||
  name === 'mock-aws-s3' ||
  name === 'nock' ||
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
  })) {
    if (bundledBackend && BUNDLED_BACKEND_PEERS.has(peer)) continue;
    include(peer, manifest, true);
  }
}

const REQUIRED_BUNDLED_EXTERNALS = new Set([
  '@prisma/client',
  'sharp',
  'bcrypt',
  'pg',
  '@dbos-inc/dbos-sdk',
  'next',
  'pdfkit',
  'isomorphic-dompurify',
  'jsdom',
  'googleapis',
  'swagger-ui-dist',
]);
const backend = process.env.POSTIZ_LITE_BACKEND_DIR || 'apps/backend/dist';
const bundledBackend = Boolean(process.env.POSTIZ_LITE_BACKEND_DIR);
const standaloneNext = process.env.POSTIZ_LITE_NEXT_STANDALONE || '';
for (const name of bundledBackend
  ? ['next', 'swagger-ui-dist']
  : ['next', '@nestjs/platform-express', 'reflect-metadata']) {
  include(name);
}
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
    if (name === '.prisma') continue;
    if (name === 'googleapis') {
      const api = /^googleapis\/build\/src\/apis\/(\w+)/.exec(request);
      if (!api) throw new Error(`Use a narrow Google API import: ${request}`);
      google.add(api[1]);
    }
    include(
      name,
      path.resolve('package.json'),
      bundledBackend && !REQUIRED_BUNDLED_EXTERNALS.has(name)
    );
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
  /\.(?:map|d\.[cm]?ts|markdown|md)$/.test(file) ||
  /(?:^|\/)[^/]+\.[cm]?tsx?$/.test(file) ||
  /\/(?:__tests__|benchmarks?)(?:\/|$)/.test(file) ||
  /\/png-js\/(?:test|images)(?:\/|$)/.test(file) ||
  /\/pdfkit\/js\/pdfkit\.(?:standalone|es)\.js$/.test(file) ||
  /\/dompurify\/dist\/purify\.cov\./.test(file) ||
  /\/superjson\/src(?:\/|$)/.test(file) ||
  /\/@prisma\/client\/runtime\/query_compiler_(?:fast|small)_bg\./.test(
    file
  ) ||
  /\/@prisma\/client\/runtime\/wasm-compiler-edge\./.test(file) ||
  /\/swagger-ui-dist\/swagger-ui-es-bundle/.test(file) ||
  /\/react(?:-dom)?\/cjs\/.*(?:\.development\.js|\.profiling\.js)$/.test(
    file
  ) ||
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
  /\/next\/dist\/compiled\/webpack\/bundle[45]\.js$/.test(file) ||
  /\/next\/dist\/compiled\/(?:@vercel\/og|react-dom-experimental|react-server-dom-webpack-experimental|react-server-dom-turbopack-experimental|babel|babel-packages|next-devtools|terser|postcss-preset-env|sass-loader|css-loader|style-loader|mini-css-extract-plugin|webpack-sources)(?:\/|$)/.test(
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
  const source =
    relative === 'next' && standaloneNext && fs.existsSync(standaloneNext)
      ? standaloneNext
      : directory;
  fs.cpSync(source, path.join(output, relative), {
    recursive: true,
    verbatimSymlinks: true,
    filter(file) {
      if (skipFile(file)) return false;
      const api = /\/googleapis\/build\/src\/apis\/([^/]+)$/.exec(file);
      return !api || google.has(api[1]);
    },
  });
}
