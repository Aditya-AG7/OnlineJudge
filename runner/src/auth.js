const crypto = require('node:crypto');

function sha256Digest(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function verifyBearerToken(authHeader, secret) {
  if (typeof secret !== 'string' || secret.length === 0) {
    return false;
  }
  if (typeof authHeader !== 'string') {
    return false;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match) {
    return false;
  }
  const token = match[1];
  return crypto.timingSafeEqual(sha256Digest(token), sha256Digest(secret));
}

function requireRunnerAuth(getSecret = () => process.env.RUNNER_API_SECRET) {
  return (req, res, next) => {
    const secret = getSecret();
    const authHeader = req.get('authorization');
    if (!verifyBearerToken(authHeader, secret)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    return next();
  };
}

module.exports = {
  verifyBearerToken,
  requireRunnerAuth,
};
