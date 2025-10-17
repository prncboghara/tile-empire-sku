import { Router } from 'express';

const router = Router();

function requireAuth(req, res, next) {
  if (req.session && req.session.user) return next();
  return res.redirect('/login');
}

router.get('/login', (req, res) => {
  if (req.session && req.session.user) return res.redirect('/main');
  res.render('login', { error: null });
});

router.post('/login', (req, res) => {
  const { username, password } = req.body;
  const validUser = process.env.LOGIN_USER;
  const validPass = process.env.LOGIN_PASS;

  if (username === validUser && password === validPass) {
    req.session.user = { username };
    return res.redirect('/main');
  }
  return res.status(401).render('login', { error: 'Invalid credentials' });
});

router.get('/logout', (req, res) => {
  req.session.destroy(() => {
    res.redirect('/login');
  });
});

router.get('/main', requireAuth, (req, res) => {
  res.render('main', { user: req.session.user });
});

export { requireAuth };
export default router;


