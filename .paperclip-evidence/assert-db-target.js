const raw = process.env.DATABASE_URL;
if (!raw) {
  console.error('NO-GO: DATABASE_URL is missing');
  process.exit(3);
}

let parsed;
try {
  parsed = new URL(raw);
} catch {
  console.error('NO-GO: DATABASE_URL is not a valid URL');
  process.exit(3);
}

const host = parsed.hostname;
const port = parsed.port;
const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));

console.log('PARSED_HOST=' + host);
console.log('PARSED_PORT=' + port);
console.log('PARSED_DB=' + database);

if (host !== '127.0.0.1' || port !== '55432' || database !== 'rentbuild_test') {
  console.error('NO-GO: unsafe DATABASE_URL target');
  process.exit(3);
}

if (port === '5432' || database === 'rentbuild') {
  console.error('NO-GO: refused rentbuild:5432');
  process.exit(3);
}

console.log('DB_TARGET_SAFE=yes');
