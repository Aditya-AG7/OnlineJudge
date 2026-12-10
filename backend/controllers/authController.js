const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const User = require('../models/User');

const SALT_ROUNDS = 10;
const MIN_PASSWORD_LENGTH = 6;
const MAX_PASSWORD_LENGTH = 128;
const MAX_FIELD_LENGTH = 254;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeEmail(email) {
  return email.trim().toLowerCase();
}

// POST /register
async function register(req, res) {
  try {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ error: 'Invalid request body' });
    }

    const { full_name, username, email, password } = req.body;

    if (
      !isNonEmptyString(full_name) ||
      !isNonEmptyString(username) ||
      !isNonEmptyString(email) ||
      typeof password !== 'string' ||
      password.length === 0
    ) {
      return res.status(400).json({ error: 'full_name, username, email, and password are all required' });
    }

    const trimmedFullName = full_name.trim();
    const trimmedUsername = username.trim();
    const normalizedEmail = normalizeEmail(email);

    if (
      trimmedFullName.length > MAX_FIELD_LENGTH ||
      trimmedUsername.length > MAX_FIELD_LENGTH ||
      normalizedEmail.length > MAX_FIELD_LENGTH
    ) {
      return res.status(400).json({ error: 'Input fields exceed maximum allowed length' });
    }

    if (!EMAIL_PATTERN.test(normalizedEmail)) {
      return res.status(400).json({ error: 'Please provide a valid email address' });
    }

    if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
      return res.status(400).json({
        error: `Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters`,
      });
    }

    const userType = 'user';

    const existing = await User.findOne({
      $or: [
        { username: String(trimmedUsername) },
        { email: String(normalizedEmail) },
      ],
    });
    if (existing) {
      return res.status(409).json({ error: 'Username or email already in use' });
    }

    const password_hash = await bcrypt.hash(password, SALT_ROUNDS);

    const newUser = await User.create({
      full_name: trimmedFullName,
      username: trimmedUsername,
      email: normalizedEmail,
      password_hash,
      type: userType,
    });

    const token = generateToken(newUser);

    const safeUser = {
      id: newUser._id,
      full_name: newUser.full_name,
      username: newUser.username,
      email: newUser.email,
      type: newUser.type,
      created_at: newUser.created_at,
    };

    return res.status(201).json({ user: safeUser, token });
  } catch (err) {
    if (err && err.code === 11000) {
      return res.status(409).json({ error: 'Username or email already in use' });
    }
    console.error('Register error:', err.message || err);
    return res.status(500).json({ error: 'Something went wrong during registration' });
  }
}

// POST /login
async function login(req, res) {
  try {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ error: 'Invalid request body' });
    }

    const { username, password } = req.body;

    if (!isNonEmptyString(username) || typeof password !== 'string' || password.length === 0) {
      return res.status(400).json({ error: 'username and password are required' });
    }

    const trimmedUsername = username.trim();
    if (trimmedUsername.length > MAX_FIELD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const user = await User.findOne({ username: String(trimmedUsername) });

    if (!user) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const passwordMatches = await bcrypt.compare(password, user.password_hash);

    if (!passwordMatches) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const token = generateToken(user);

    const safeUser = {
      id: user._id,
      full_name: user.full_name,
      username: user.username,
      email: user.email,
      type: user.type,
      created_at: user.created_at,
    };

    return res.status(200).json({ user: safeUser, token });
  } catch (err) {
    console.error('Login error:', err.message || err);
    return res.status(500).json({ error: 'Something went wrong during login' });
  }
}

function generateToken(user) {
  const secret = process.env.JWT_SECRET;
  if (typeof secret !== 'string' || secret.trim().length === 0) {
    throw new Error('JWT_SECRET is not configured');
  }

  return jwt.sign(
    { id: user._id, username: user.username, type: user.type },
    secret,
    {
      algorithm: 'HS256',
      expiresIn: process.env.JWT_EXPIRES_IN || '7d',
    }
  );
}

module.exports = { register, login, normalizeEmail };