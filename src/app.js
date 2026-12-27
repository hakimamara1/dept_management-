// app.js
const fs = require('fs');
const path = require('path');
const { UPLOADS_DIR, ENV_PATH } = require('./config/paths');

// A packaged app's first run has no .env yet at ENV_PATH (userData) — write
// the same placeholder template that lives at the repo root in dev, so
// there's one discoverable, editable file for the Replicate token instead
// of needing to reach into the (read-only) app bundle. Never overwrites an
// existing file — this only seeds it once.
if (!fs.existsSync(ENV_PATH)) {
    fs.mkdirSync(path.dirname(ENV_PATH), { recursive: true });
    fs.writeFileSync(
        ENV_PATH,
        '# Replicate API token — used for AI invoice-photo extraction.\n' +
        '# Get yours at https://replicate.com/account/api-tokens\n' +
        'REPLICATE_API_TOKEN=\n' +
        '# Optional: use another Replicate model if the default one is retired.\n' +
        '# REPLICATE_MODEL=\n'
    );
}

// Explicit path — this process is spawned by Electron's main process with
// no guarantee its cwd is the repo root, so dotenv's cwd-relative default
// lookup can silently miss the .env file. In a packaged app ENV_PATH points
// into userData instead of next to the (read-only) app bundle — see
// docs/packaging.md.
require('dotenv').config({ path: ENV_PATH });
const express = require('express');
const cors = require('cors');
const db = require('./config/database');
const mobileGateway = require('./services/mobileGatewayService');

BigInt.prototype.toJSON = function () {
    return Number(this);
};
const app = express();

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Uploaded invoice-attachment photos — private business documents, not
// committed (see .gitignore). Reference/backup only, never read by
// business logic.
app.use('/uploads', express.static(UPLOADS_DIR));

// Routes
app.use('/api/invoices', require('./routes/invoices'));
app.use('/api/products', require('./routes/products'));
app.use('/api/suppliers', require('./routes/suppliers'));
app.use('/api/stock', require('./routes/stock'));
app.use('/api/accounting', require('./routes/accounting'));
app.use('/api/analytics', require('./routes/analytics'));
app.use('/api/dashboard', require('./routes/dashboardAnalytics'));
app.use('/api/reports', require('./routes/debtAnalysis'));
app.use('/api/purchase-orders', require('./routes/purchaseOrders'));
app.use('/api/payments', require('./routes/payments'));
app.use('/api/customers', require('./routes/customers'));
app.use('/api/expiration-batches', require('./routes/expirationBatches'));
app.use('/api/settings', require('./routes/settings'));
app.use('/api/mobile', require('./routes/mobile'));


// Health check
app.get('/health', (req, res) => {
    res.json({ status: 'ok', database: 'better-sqlite3', timestamp: new Date().toISOString() });
});

// Error handler
app.use((err, req, res, next) => {
    console.error(err.stack);
    res.status(500).json({ error: err.message });
});


// Electron already passes PORT=3000; honoring it lets a dev/test copy run
// alongside another instance without a code change.
const PORT = Number(process.env.PORT) || 3000;
const server = app.listen(PORT, '127.0.0.1', () => {
    console.log(`Server started on port ${PORT}`);
});

// Optional second listener for the Android companion app (off until the owner
// enables it in Settings). The loopback server above is not affected by it.
mobileGateway.init(app);

// Electron's stopBackend() sends SIGTERM to this process on quit. Node has
// no default handler for that signal — without one registered here, the
// process is torn down immediately by the OS and none of our JS ever runs,
// so db.close()/checkpoint never happen and recent writes are stranded in
// invoices.db-wal indefinitely. SIGINT is handled the same way for Ctrl+C
// during `node src/app.js` in dev.
let shuttingDown = false;
function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] received ${signal}, shutting down gracefully...`);

    // Stop accepting new connections first, then checkpoint+close once
    // in-flight requests have finished — closing the DB out from under a
    // request that's still mid-query would surface as a 500, not a clean
    // shutdown.
    mobileGateway.stop().catch(() => {});
    server.close(() => {
        db.checkpointAndClose();
        console.log('[server] database checkpointed and closed');
        process.exit(0);
    });

    // A stuck request (or a client that opened a connection and never sent
    // a body) can keep server.close()'s callback from ever firing. Force
    // the same checkpoint+close after a bounded wait rather than hanging
    // forever and having Electron/the OS eventually SIGKILL us with the WAL
    // never checkpointed at all.
    setTimeout(() => {
        console.error('[server] shutdown timed out, forcing exit');
        db.checkpointAndClose();
        process.exit(1);
    }, 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));