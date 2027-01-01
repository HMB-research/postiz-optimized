// Bundle the same compiled workflows for both schedulers. Temporal keeps old
// versions for outstanding histories. PostgreSQL only accepts new installations.
const { bundleWorkflowCode } = require('@temporalio/worker');
const { build } = require('esbuild');
const { writeFile } = require('node:fs/promises');
const { resolve } = require('node:path');

async function bundle() {
  const root = resolve('apps/orchestrator/dist/apps/orchestrator/src');
  const { code } = await bundleWorkflowCode({
    workflowsPath: root + '/workflows/index.js',
  });
  await writeFile(root + '/workflows.bundle.js', code);
  const names = [
    'post-workflows/post.workflow.v1.1.2',
    'post-workflows/post.workflow.v1.1.3',
    'missing.post.workflow',
    'automation.workflow',
    'automation.cleanup.workflow',
    'autopost.workflow',
    'clipping.workflow',
    'clipping.workflow.v2',
    'digest.email.workflow.v2',
    'generate.video.workflow',
    'process.media.workflow',
    'refresh.token.workflow',
    'send.email.workflow',
    'streak.workflow',
  ];
  for (const scheduler of ['queue', 'lite'])
    await build({
      stdin: {
        contents: names
          .map((name) => `export * from './${name}.js';`)
          .join('\n'),
        resolveDir: root + '/workflows',
      },
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      bundle: true,
      packages: 'external',
      keepNames: true,
      outfile: `apps/backend/dist/libraries/nestjs-libraries/src/${scheduler}/workflows.js`,
      banner: { js: "const Date = require('./runtime').WorkflowDate;" },
      plugins: [
        {
          name: 'postgres-activities',
          setup(builder) {
            if (scheduler === 'lite') {
              builder.onResolve({ filter: /^dayjs$/ }, () => ({
                path: require.resolve('dayjs'),
              }));
            }
            builder.onResolve({ filter: /^@temporalio\/workflow$/ }, () => ({
              path: './runtime',
              external: true,
            }));
          },
        },
      ],
    });
}
bundle().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
