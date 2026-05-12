const express = require('express');
const router = express.Router();
const db = require('../db');
const { requireAuth } = require('../middleware/auth');

router.get('/', requireAuth, (req, res) => {
  const users = db.prepare(
    'SELECT * FROM users ORDER BY last_seen_at DESC'
  ).all();
  res.render('users', { users, admin: req.session.adminUsername });
});

module.exports = router;
