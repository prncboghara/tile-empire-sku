import express from 'express';
import session from 'express-session';
import path from 'path';
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

// View engine setup
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Static files
app.use('/public', express.static(path.join(__dirname, 'public')));

// Body parsing
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// Session
app.use(
  session({
    secret: process.env.SESSION_SECRET || 'change-me',
    name: 'sid',
    resave: false,
    saveUninitialized: false,
    rolling: false,
    cookie: {
      maxAge: 1000 * 60 * 60 * 8,
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
    },
  })
);

// Routes
import authRouter from './routes/auth.js';
import uploadRouter from './routes/upload.js';
import generateSkuRouter from './routes/generateSku.js';
import removeVisualizationRouter from './routes/removeVisualization.js';

app.use('/', authRouter);
app.use('/', uploadRouter);
app.use('/', generateSkuRouter);
app.use('/', removeVisualizationRouter);

// Root redirect
app.get('/', (req, res) => {
  if (req.session && req.session.user) return res.redirect('/main');
  return res.redirect('/login');
});

// Error handler
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  if (res.headersSent) return;
  res.status(500).send('Internal Server Error');
});

const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log(`Server running on http://localhost:${port}`);
});


