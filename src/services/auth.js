import { randomBytes, scryptSync, timingSafeEqual } from 'crypto';
import { q } from '../db.js';

export const hashPw = pw => {
  const salt = randomBytes(16).toString('hex');
  return salt + ':' + scryptSync(pw, salt, 64).toString('hex');
};
export const verifyPw = (pw, stored) => {
  const [salt, hash] = stored.split(':');
  const test = scryptSync(pw, salt, 64);
  return timingSafeEqual(Buffer.from(hash, 'hex'), test);
};

export async function createSession(userId) {
  const token = randomBytes(32).toString('hex');
  await q(`INSERT INTO sessions (token, user_id, expires_at) VALUES ($1,$2, now() + interval '30 days')`, [token, userId]);
  return token;
}

const cookie = (req, name) =>
  (req.headers.cookie || '').split(';').map(s => s.trim().split('=')).find(([k]) => k === name)?.[1];

const RANK = { employee: 0, readonly: 0, member: 1, admin: 2, owner: 3, accountant: 2 };

export function authMiddleware(publicPaths = []) {
  return async (req, res, next) => {
    if (publicPaths.some(p => req.path.startsWith(p)) || !req.path.startsWith('/api')) return next();
    const token = cookie(req, 'sid');
    if (!token) return res.status(401).json({ error: 'login required' });
    const row = (await q(`
      SELECT u.id, u.org_id, u.email, u.role FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token = $1 AND s.expires_at > now()`, [token])).rows[0];
    if (!row) return res.status(401).json({ error: 'session expired' });
    req.user = row;
    if (row.role === 'employee' && !req.path.startsWith('/api/my/') && !req.path.startsWith('/api/auth'))
      return res.status(403).json({ error: 'employee portal access only' });
    // readonly: GET only
    if (req.method !== 'GET' && RANK[row.role] < 1) return res.status(403).json({ error: 'readonly account' });
    next();
  };
}

export const requireRole = role => (req, res, next) =>
  RANK[req.user?.role] >= RANK[role] ? next() : res.status(403).json({ error: `${role} required` });

export const audit = (req, record, detail) =>
  q('INSERT INTO audit_log (org_id, user_id, action, record, detail) VALUES ($1,$2,$3,$4,$5)',
    [req.user.org_id, req.user.id, `${req.method} ${req.path}`, record, JSON.stringify(detail ?? null)])
  .catch(e => console.error('audit fail', e.message));
