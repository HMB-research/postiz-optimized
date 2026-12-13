// Isolated worker for the restart test. Exit exactly at the provider boundary,
// after the durable claim and before DBOS can record a response.
const {
  LiteStore,
} = require('../../apps/backend/dist/libraries/nestjs-libraries/src/lite/store');
const { Pool } = require('pg');
const url = process.env.POSTIZ_TEST_DATABASE_URL;
if (!url || new URL(url).pathname !== '/queue_test')
  throw Error('Use an isolated queue_test database');
const db = new Pool({ connectionString: url });
const store = new LiteStore(db, url, 'test-only');
const id = process.argv[2];
const post = {
  id,
  organizationId: 'org',
  state: 'QUEUE',
  settings: '{}',
  publishDate: new Date(),
  integration: {
    providerIdentifier: 'test',
    organizationId: 'org',
    id: 'channel',
  },
};
(async () => {
  await store.launch(
    new Map([
      ['getPost', async () => post],
      ['getPostsList', async () => [post]],
      ['postSocialPending', async () => process.exit(75)],
    ])
  );
  // Leave a second job in the durable queue across this forced exit.
  const delayed = process.argv[3];
  await store.start('postWorkflowV112', {
    workflowId: delayed,
    args: [{ postId: delayed, organizationId: 'org', taskQueue: 'test' }],
  });
  await store.start('postWorkflowV112', {
    workflowId: id,
    args: [{ postId: id, organizationId: 'org', taskQueue: 'test' }],
  });
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
