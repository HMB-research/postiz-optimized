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
    for (const path of ['/favicon.ico', '/logo.svg', '/icons/github.svg']) {
      const asset = await fetch(origin + path + '?gateway-test=1', {
        headers: { cookie: 'auth=invalid; showorg=test-workspace' },
        redirect: 'manual',
      });
      assert.equal(asset.status, 200, path);
      assert.equal(asset.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(asset.headers.get('cache-control'), 'public, max-age=0, must-revalidate');
      assert.equal(asset.headers.get('set-cookie'), null);
      assert.ok((await asset.arrayBuffer()).byteLength > 0);
      const head = await fetch(origin + path, { method: 'HEAD' });
      assert.equal(head.status, 200, path);
      assert.equal((await head.arrayBuffer()).byteLength, 0);
    }
    const publicRange = await fetch(origin + '/logo.svg', {
      headers: { range: 'bytes=0-7' },
    });
    assert.equal(publicRange.status, 206);
    assert.equal((await publicRange.arrayBuffer()).byteLength, 8);
    for (const path of ['/analytics?org=gateway-test', '/form/checked.svg']) {
      const dynamic = await fetch(origin + path, { redirect: 'manual' });
      assert.equal(dynamic.status, 307, path);
      assert.equal(new URL(dynamic.headers.get('location'), origin).pathname, '/auth');
    }
    const signedInAuth = await fetch(origin + '/auth', {
      headers: { cookie: 'auth=invalid' },
      redirect: 'manual',
    });
    assert.equal(signedInAuth.status, 307);
    assert.equal(new URL(signedInAuth.headers.get('location'), origin).pathname, '/');
    const signedInAuthAsset = await fetch(origin + '/auth/bg-login.png', {
      headers: { cookie: 'auth=invalid' },
      redirect: 'manual',
    });
    assert.equal(signedInAuthAsset.status, 307);
    assert.equal(new URL(signedInAuthAsset.headers.get('location'), origin).pathname, '/');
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
      'Gateway media, public assets, cache policy, static JS, auth, workspace routing and API passed'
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
