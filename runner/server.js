const express = require('express');

const app = express();
const PORT = Number(process.env.PORT) || 8080;

app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok', service: 'runner' });
});

if (require.main === module) {
  const server = app.listen(PORT, () => {
    console.log(`Runner service listening on port ${PORT}`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = app;
