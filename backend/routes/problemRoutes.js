const express = require('express');
const { requireAuth, requireRole } = require('../middleware/auth');
const {
  getAllProblems,
  getProblemById,
  createProblem,
  updateProblem,
  deleteProblem,
  addTestCase,
} = require('../controllers/problemController');
const { DEFAULT_BODY_LIMITS } = require('../config/env');

function createProblemRoutes(adminBodyLimit = DEFAULT_BODY_LIMITS.admin) {
  const router = express.Router();
  const adminJsonParser = express.json({ limit: adminBodyLimit });

  router.get('/problems', requireAuth, getAllProblems);
  router.get('/problems/:id', requireAuth, getProblemById);
  router.post('/problems', requireAuth, requireRole('problem_setter', 'admin'), adminJsonParser, createProblem);
  router.put('/problems/:id', requireAuth, requireRole('problem_setter', 'admin'), adminJsonParser, updateProblem);
  router.delete('/problems/:id', requireAuth, requireRole('problem_setter', 'admin'), deleteProblem);
  router.post('/problems/:id/testcases', requireAuth, requireRole('problem_setter', 'admin'), adminJsonParser, addTestCase);

  return router;
}

const defaultRouter = createProblemRoutes();

module.exports = defaultRouter;
module.exports.createProblemRoutes = createProblemRoutes;
