function requireAuth(req, res, next) {
  if (req.session && req.session.adminId) {
    return next();
  }
  const wantsJson = req.xhr
    || (req.headers.accept || '').includes('application/json')
    || req.method !== 'GET';
  if (wantsJson) {
    return res.status(401).json({ error: '未登录' });
  }
  res.redirect('/admin/login');
}

module.exports = { requireAuth };
