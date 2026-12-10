const express = require('express');
const { requireAuth } = require('../middleware/auth');
const {
  createSubmission,
  getSubmissionById,
  getSubmissions,
} = require('../controllers/submissionController');
const { DEFAULT_BODY_LIMITS } = require('../config/env');

function createSubmissionRoutes(bodyLimit = DEFAULT_BODY_LIMITS.execution) {
  const router = express.Router();
  const jsonParser = express.json({ limit: bodyLimit });

  router.post('/submissions', requireAuth, jsonParser, createSubmission);
  router.get('/submissions/:id', requireAuth, getSubmissionById);
  router.get('/submissions', requireAuth, getSubmissions);

  return router;
}

const defaultRouter = createSubmissionRoutes();

module.exports = defaultRouter;
module.exports.createSubmissionRoutes = createSubmissionRoutes;
