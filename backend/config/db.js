const mongoose = require('mongoose');
const { validateMongoUri } = require('./env');

const DEFAULT_DB_OPTIONS = Object.freeze({
  maxPoolSize: 10,
  minPoolSize: 0,
  serverSelectionTimeoutMS: 5000,
  connectTimeoutMS: 10000,
  socketTimeoutMS: 45000,
});

function sanitizeMongoError(err) {
  if (!err) return 'Unknown database error';
  // Redact any embedded credentials if a driver error echoes a connection string
  return String(err.message || err).replace(/mongodb(\+srv)?:\/\/[^\s@]+@/gi, 'mongodb$1://***:***@');
}

async function connectDB(uri = process.env.MONGO_URI, options = {}) {
  const validatedUri = validateMongoUri(uri);
  const connectOptions = {
    ...DEFAULT_DB_OPTIONS,
    ...options,
  };

  try {
    await mongoose.connect(validatedUri, connectOptions);
    console.log('MongoDB connected');
    return mongoose.connection;
  } catch (err) {
    console.error('MongoDB connection error:', sanitizeMongoError(err));
    throw err;
  }
}

async function closeDB() {
  if (mongoose.connection && mongoose.connection.readyState !== 0) {
    await mongoose.connection.close(false);
  }
}

function isDBConnected() {
  return Boolean(mongoose.connection && mongoose.connection.readyState === 1);
}

module.exports = connectDB;
module.exports.connectDB = connectDB;
module.exports.closeDB = closeDB;
module.exports.isDBConnected = isDBConnected;
module.exports.DEFAULT_DB_OPTIONS = DEFAULT_DB_OPTIONS;
module.exports.sanitizeMongoError = sanitizeMongoError;