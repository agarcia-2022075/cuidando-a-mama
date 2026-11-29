const { createCareApp } = require('../lib/app-core');

// Vercel Serverless Function entry point (handles all /api/* routes)
const app = createCareApp({ realtimeMode: 'poll' });

module.exports = app;
