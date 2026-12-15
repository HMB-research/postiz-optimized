const fs = require('node:fs');

// Parse Prisma's `migrate diff --from-empty --script` PostgreSQL DDL into a
// compact { TableName: [column, ...] } manifest for fast runtime validation.
function extractManifest(sql) {
  const manifest = {};
  const tableRe = /CREATE TABLE "([^"]+)"\s*\(([\s\S]*?)\n\);/g;
  for (const [, table, body] of sql.matchAll(tableRe)) {
    const cols = [];
    for (const rawLine of body.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('CONSTRAINT ') || line.startsWith('--')) {
        continue;
      }
      const m = /^"([^"]+)"\s+/.exec(line);
      if (m) cols.push(m[1]);
    }
    manifest[table] = cols;
  }
  return manifest;
}

module.exports = { extractManifest };

if (require.main === module) {
  const [sqlPath, outPath] = process.argv.slice(2);
  if (!sqlPath || !outPath) {
    console.error('Usage: node lean/lite-schema.cjs <schema.sql> <manifest.json>');
    process.exit(1);
  }
  const sql = fs.readFileSync(sqlPath, 'utf8');
  const manifest = extractManifest(sql);
  const tableCount = Object.keys(manifest).length;
  if (tableCount < 10) {
    throw new Error(`Unexpectedly small schema manifest (${tableCount} tables)`);
  }
  fs.writeFileSync(outPath, JSON.stringify(manifest));
  console.log(`Generated schema manifest (${tableCount} tables)`);
}
