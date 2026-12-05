/**
 * The integration tests' S3: the state bucket as the directory $INTEGRATION_ROOT/s3 (one file per key), shared by the fake
 * S3 SDK client (client-s3.mjs) and the fake `aws` CLI (bin/aws), so both see the same objects. ETag = MD5 of the
 * content, as S3 does for single-part objects.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const root = () => path.join(process.env.INTEGRATION_ROOT, 's3');
const file = (key) => path.join(root(), key);
const etagOf = (buffer) => `"${crypto.createHash('md5').update(buffer).digest('hex')}"`;

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]
    );
}

module.exports = {
  root,
  file,
  etagOf,
  get(key) {
    const target = file(key);
    if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) return null;
    const body = fs.readFileSync(target);
    return { body, etag: etagOf(body) };
  },
  put(key, body) {
    const target = file(key);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
    return etagOf(fs.readFileSync(target));
  },
  remove(key) {
    fs.rmSync(file(key), { force: true });
  },
  list(prefix = '') {
    return walk(root())
      .map((f) => path.relative(root(), f).split(path.sep).join('/'))
      .filter((key) => key.startsWith(prefix))
      .sort();
  },
};
