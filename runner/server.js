const { createApp } = require('./src/app');

const app = createApp();
const PORT = Number(process.env.PORT) || 8080;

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
