const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Client } = require('pg');
const dotenv = require('dotenv');

async function main() {
  const root = path.resolve(__dirname, '../..');
  const url = new URL(dotenv.parse(fs.readFileSync(path.join(root, 'server/.env'))).DATABASE_URL);
  if (!['localhost', '127.0.0.1', '::1'].includes(url.hostname)) throw new Error('This preparation command only supports the configured local database');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const directory = path.join(root, 'backups', `posting-release-${stamp}`);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const backupFile = path.join(directory, 'before-posting-fixes.dump');
  const bin = process.env.POSTGRES_BIN || '/Library/PostgreSQL/18/bin';
  const env = { ...process.env, PGHOST: url.hostname, PGPORT: url.port || '5432', PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: url.pathname.slice(1) };
  const run = (program, args, overrides = {}) => {
    const result = spawnSync(path.join(bin, program), args, { env: { ...env, ...overrides }, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`${program} failed: ${result.stderr || result.error?.message}`);
    return result.stdout;
  };
  run('pg_dump', ['--format=custom', '--no-owner', '--file', backupFile]);
  fs.chmodSync(backupFile, 0o600);
  const reviewDatabase = `mahant_posting_review_${Date.now()}`;
  const adminUrl = new URL(url); adminUrl.pathname = '/postgres';
  const admin = new Client({ connectionString: adminUrl.href });
  try { await admin.connect(); await admin.query(`CREATE DATABASE "${reviewDatabase}"`); } finally { await admin.end(); }
  run('pg_restore', ['--no-owner', '--no-privileges', '--dbname', reviewDatabase, backupFile]);
  run('psql', ['--dbname', reviewDatabase, '-v', 'ON_ERROR_STOP=1', '-f', path.join(root, 'server/prisma/migrations/20261220_posting_stock/migration.sql')]);
  const manifest = { createdAt: new Date().toISOString(), source: { host: url.hostname, port: url.port || '5432', database: url.pathname.slice(1) }, reviewDatabase, backupFile, migrationAppliedToReviewCopy: true };
  const manifestFile = path.join(directory, 'manifest.json');
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ manifestFile, ...manifest }, null, 2));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
