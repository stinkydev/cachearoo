// Loaded by mocha before any test file (see the test script in package.json).
// The config and logger are module singletons that read the environment when
// first imported, so everything the server reads must be set here.
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cachearoo-test-'));

process.env.NODE_ENV = 'test';
process.env.PORT = '0'; // any free port
process.env.CACHEAROO_BUCKET_DIR = path.join(root, 'buckets');
process.env.CACHEAROO_LOG_PATH = path.join(root, 'logs');
process.env.CACHEAROO_API_KEY = 'secret';
process.env.CACHEAROO_USERS = JSON.stringify([{ name: 'admin', pass: 'pw' }]);
process.env.CACHEAROO_TEST_ROOT = root;
