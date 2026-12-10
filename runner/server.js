const { createApp } = require('./src/app');
const { verifyRunnerStartupEnvironment } = require('./src/startupCleanup');

const startupState = {
  verified: false,
  reason: 'Startup cleanup verification pending',
};

const app = createApp({
  getStartupCleanupVerified: () => startupState.verified,
});
const PORT = Number(process.env.PORT) || 8080;

if (require.main === module) {
  verifyRunnerStartupEnvironment()
    .then((res) => {
      startupState.verified = Boolean(res.verified);
      startupState.reason = res.reason || null;
      if (!startupState.verified) {
        console.error(`CRITICAL: Runner startup verification failed closed: ${startupState.reason}`);
      } else {
        console.log(
          `Runner startup verified clean (cleanedCgroups=${res.cleanedCgroups}, cleanedWorkspaces=${res.cleanedWorkspaces})`
        );
      }
    })
    .catch((err) => {
      startupState.verified = false;
      startupState.reason = err?.message || 'Startup verification error';
      console.error(`CRITICAL: Runner startup verification error: ${startupState.reason}`);
    });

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
