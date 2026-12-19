// Like validateToken, but a missing or bad token is not an error: the request goes on
// without req.userId. For tools that are free without an account (ConvertIQ audits).
const jwt = require('jsonwebtoken');
const db = require('../db/database');

module.exports = async function optionalToken(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token || !process.env.JWT_SECRET) return next();
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const user = await db.getUserById(decoded.userId);
    if (user) { req.user = user; req.userId = user.id; }
  } catch (_) { /* expired or invalid: treat as signed out */ }
  next();
};
