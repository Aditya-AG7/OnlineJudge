const express = require('express');
const { requireAuth } = require('../middleware/auth');
const {
  createSubmission,
  getSubmissionById,
  getSubmissions,
} = require('../controllers/submissionController');
const { DEFAULT_BODY_LIMITS } = require('../config/env');

function createSubmissionRoutes(
  submitLimiter,
  bodyLimit = DEFAULT_BODY_LIMITS.execution,
  handlers = {}
) {
  const router = express.Router();
  const limitMiddleware = submitLimiter ? [submitLimiter] : [];
  const jsonParser = express.json({ limit: bodyLimit });

  const createHandler = handlers.createSubmission || createSubmission;
  const getByIdHandler = handlers.getSubmissionById || getSubmissionById;
  const getListHandler = handlers.getSubmissions || getSubmissions;

  // Authentication and user-scoped rate limiting execute before JSON body parsing
  router.post('/submissions', requireAuth, ...limitMiddleware, jsonParser, createHandler);
  router.get('/submissions/:id', requireAuth, getByIdHandler);
  router.get('/submissions', requireAuth, getListHandler);

  return router;
}

const defaultRouter = createSubmissionRoutes();

module.exports = defaultRouter;
module.exports.createSubmissionRoutes = createSubmissionRoutes;
