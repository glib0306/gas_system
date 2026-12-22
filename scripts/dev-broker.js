// Development only: a plain MQTT broker (no TLS, no access control) for
// running the services on one machine. Production uses Mosquitto with TLS
// and client certificates (SDD 3.3).
// Usage: node scripts/dev-broker.js [port]   (default 1883, listens on 127.0.0.1)
'use strict';
const { createServer } = require('net');
const aedes = require('aedes');

const port = Number(process.argv[2] || 1883);
const broker = aedes();
const server = createServer(broker.handle);
server.listen(port, '127.0.0.1', () => console.log(`dev broker on mqtt://127.0.0.1:${port}`));
const stop = () => server.close(() => broker.close(() => process.exit(0)));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
