const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

const noAi = process.env.POSTIZ_LITE_NO_AI === '1';
const outDir = path.resolve(
  process.env.POSTIZ_LITE_BACKEND_DIR || 'lite-backend'
);
const outfile = path.join(outDir, 'apps/backend/src/main.js');

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(path.dirname(outfile), { recursive: true });

// Keep native addons, WASM/asset-reading packages, and lazy-loaded heavy SDKs
// external so they stay on-demand and preserve runtime asset lookups.
const external = [
  // Runtime helpers & self-spawn path for optional AI/MCP worker
  '/app/lite.cjs',
  '/app/standby.cjs',
  './main',

  // Native / WASM / filesystem-asset packages
  '@prisma/client',
  '.prisma/*',
  'sharp',
  '@img/*',
  'bcrypt',
  'pg',
  '@dbos-inc/dbos-sdk',
  'next',
  'pdfkit',
  'isomorphic-dompurify',
  'jsdom',

  // Lazy-loaded optional SDKs & services (keep out of startup parse)
  'googleapis/*',
  '@sentry/*',
  'swagger-ui-dist',

  // AI / MCP / Web3 (lazy in full builds, omitted in POSTIZ_LITE_NO_AI=1)
  '@copilotkit/*',
  '@mastra/*',
  '@ag-ui/*',
  '@ai-sdk/*',
  '@langchain/*',
  'ai',
  'openai',
  'openai/*',
  'js-tiktoken',
  'elkjs',
  'viem',
  'viem/*',
  'ox',
  'abitype',
  '@neynar/*',
  '@a2ui/*',

  // Temporal / optional NestJS & driver peer requires not installed in Lite
  '@temporalio/worker',
  'nestjs-temporal-core',
  '@nestjs/microservices',
  '@nestjs/microservices/*',
  '@nestjs/websockets',
  '@nestjs/websockets/*',
  '@nestjs/platform-fastify',
  '@fastify/*',
  'class-transformer/storage',
  'cache-manager',
  'pg-native',
  'pg-cloudflare',
  'fsevents',
  'canvas',
  'bufferutil',
  'utf-8-validate',
  'aws-sdk',
  'mock-aws-s3',
  'nock',
];

if (noAi) {
  // Leave optional AI/MCP modules unresolved so OptionalServices maps
  // MODULE_NOT_FOUND to HTTP 501 NotImplementedException.
  external.push(
    '../../../libraries/nestjs-libraries/src/chat/*',
    '../../../libraries/nestjs-libraries/src/agent/*'
  );
}

const result = esbuild.buildSync({
  entryPoints: ['apps/backend/dist/apps/backend/src/main.js'],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  minify: true,
  keepNames: true,
  banner: {
    js: 'const __importMetaUrl=require("node:url").pathToFileURL(__filename).href;',
  },
  define: {
    'import.meta.url': '__importMetaUrl',
  },
  outfile,
  metafile: true,
  external,
});

const size = fs.statSync(outfile).size;
const inputCount = Object.keys(result.metafile.inputs).length;
console.log(
  `Bundled Lite backend (${inputCount} modules -> ${(size / 1e6).toFixed(2)} MB, noAi=${noAi})`
);
