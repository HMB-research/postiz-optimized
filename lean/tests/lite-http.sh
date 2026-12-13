#!/bin/bash
# Smoke test for a disposable Lite Compose project with local storage.
set -euo pipefail
cd "$(dirname "$0")/.."
docker compose exec -T postiz node <<'JS'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const origin = 'http://127.0.0.1:5000';
async function run() {
  assert.equal(process.env.POSTIZ_SCHEDULER, 'dbos');
  const dir = fs.mkdtempSync('/uploads/gateway-test-');
  try {
    const file = dir + '/test.png';
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    );
    fs.writeFileSync(file, png);
    assert.equal(
      execFileSync('postiz-gateway', [file], { encoding: 'utf8' })
        .toString()
        .trim(),
      '1 1'
    );
    const range = await fetch(origin + file, {
      headers: { range: 'bytes=0-7' },
    });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get('content-type'), 'image/png');
    assert.deepEqual(
      Buffer.from(await range.arrayBuffer()),
      png.subarray(0, 8)
    );
    const redirect = await fetch(origin + '/api' + file, {
      redirect: 'manual',
    });
    assert.equal(redirect.status, 308);
    assert.equal(redirect.headers.get('location'), file);
    fs.writeFileSync(dir + '/test.html', '<h1>untrusted</h1>');
    const page = await fetch(origin + dir + '/test.html');
    assert.equal(page.headers.get('content-type'), 'application/octet-stream');
    assert.match(page.headers.get('content-security-policy'), /sandbox/);
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
    const auth = await fetch(origin + '/auth');
    assert.equal(auth.status, 200);
    const asset = (await auth.text()).match(
      /src="(\/_next\/static\/[^"]+\.js[^"]*)"/
    );
    assert.ok(asset);
    const script = await fetch(origin + asset[1]);
    assert.equal(script.status, 200);
    assert.match(script.headers.get('cache-control'), /immutable/);
    const api = await fetch(origin + '/api/auth/can-register');
    assert.equal(typeof (await api.json()).register, 'boolean');
    console.log(
      'Gateway media, image dimensions, headers, static JS, auth and API passed'
    );
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
}
run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
JS
