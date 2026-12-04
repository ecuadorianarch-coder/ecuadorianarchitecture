import fs from 'fs';
import path from 'path';
import url from 'url';
import crypto from 'crypto';

// ---------------------------------------------------------------------------
// Supabase Cloud Storage Engine & Smart Resilient Cache
// ---------------------------------------------------------------------------
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://zinapitogdpdflkogutn.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY || '';

// Cache en memoria con TTL para evitar el consumo de ancho de banda en Supabase
const memoryContentCache = new Map(); // filename -> { data, text, timestamp, etag }
const CONTENT_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutos de frescura en memoria

function sanitizeSupabaseUrls(text) {
  if (typeof text !== 'string') return text;
  return text.replace(/https:\/\/[a-z0-9]+\.supabase\.co\/storage\/v1\/object\/public\/uploads\//g, '/images/uploads/');
}

async function readFromSupabase(filename) {
  try {
    const cached = memoryContentCache.get(filename);
    const headers = {};
    if (cached && cached.etag) {
      headers['If-None-Match'] = cached.etag;
    }

    // Sin ?t=timestamp para permitir caching a nivel de Edge CDN de Supabase y Cloudflare
    const res = await fetch(`${SUPABASE_URL}/storage/v1/object/public/content/${filename}`, {
      headers,
      signal: AbortSignal.timeout(4000), // Timeout estricto de 4s para no ralentizar la web
    });

    if (res.status === 304 && cached) {
      cached.timestamp = Date.now();
      return cached.text;
    }

    if (res.ok) {
      const etag = res.headers.get('etag') || '';
      const rawText = await res.text();
      const text = sanitizeSupabaseUrls(rawText);
      try {
        const parsed = JSON.parse(text);
        memoryContentCache.set(filename, {
          data: parsed,
          text,
          timestamp: Date.now(),
          etag,
        });
      } catch {}
      return text;
    } else {
      // Si Supabase devuelve 402 (límite alcanzado) o error, advertir y usar respaldo
      console.warn(`[Supabase Storage Read] Status ${res.status} for ${filename}. Active fallback will be used.`);
    }
  } catch (err) {
    console.warn(`[Supabase Storage Read Error for ${filename}]:`, err.message);
  }
  return null;
}

async function writeToSupabase(filename, content) {
  try {
    const res = await fetch(`${SUPABASE_URL}/storage/v1/object/content/${filename}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
        'x-upsert': 'true',
      },
      body: content,
      signal: AbortSignal.timeout(6000),
    });
    return res.ok;
  } catch (err) {
    console.error(`[Supabase Storage Write Error for ${filename}]:`, err.message);
    return false;
  }
}

// Helper para leer datos con triple capa: Memoria -> Supabase -> Disco Local
async function loadJsonData(dataDir, filename) {
  const now = Date.now();
  const cached = memoryContentCache.get(filename);

  // 1. Si está en memoria y fresco (< 60s), responder al instante (0 ms, 0 bytes Supabase)
  if (cached && (now - cached.timestamp < CONTENT_CACHE_TTL_MS)) {
    return cached.data;
  }

  // 2. Intentar refrescar desde Supabase sin forzar bypass de caché
  const cloudText = await readFromSupabase(filename);
  if (cloudText) {
    try {
      return JSON.parse(cloudText);
    } catch {}
  }

  // 3. Si Supabase devuelve 402, falla o la red está lenta, usar el caché previo en memoria
  if (cached && cached.data) {
    return cached.data;
  }

  // 4. Respaldo definitivo: Leer los datos compilados en disco local de Vercel
  const localPath = path.join(dataDir, filename);
  if (fs.existsSync(localPath)) {
    try {
      const rawLocalText = fs.readFileSync(localPath, 'utf8');
      const localText = sanitizeSupabaseUrls(rawLocalText);
      const parsed = JSON.parse(localText || '[]');
      memoryContentCache.set(filename, {
        data: parsed,
        text: localText,
        timestamp: now,
        etag: '',
      });
      return parsed;
    } catch {}
  }

  return [];
}

// Helper para guardar datos: Invalida el caché en 0ms y persiste en Supabase + Local
async function saveJsonData(dataDir, filename, data) {
  const jsonString = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  let parsed = null;
  try {
    parsed = typeof data === 'string' ? JSON.parse(data) : data;
  } catch {
    parsed = data;
  }

  // 1. Actualizar memoria INMEDIATAMENTE para que el cambio se vea al instante
  memoryContentCache.set(filename, {
    data: parsed,
    text: jsonString,
    timestamp: Date.now(),
    etag: `local-${Date.now()}`,
  });

  // 2. Persistir en Supabase en segundo plano o await
  await writeToSupabase(filename, jsonString);

  // 3. Intentar guardar localmente si el sistema de archivos lo permite
  try {
    const localPath = path.join(dataDir, filename);
    fs.writeFileSync(localPath, jsonString, 'utf8');
  } catch {}
}

function getResendApiKey() {
  return process.env.RESEND_API_KEY || process.env.VITE_RESEND_API_KEY || '';
}

// ---------------------------------------------------------------------------
// Criptografía y Sesiones Seguras para Estudios y Autores
// ---------------------------------------------------------------------------
// Runtime-generated fallback secret (unique per process if env is missing) to prevent hardcoded token forgery
const EPHEMERAL_JWT_SECRET = crypto.randomBytes(32).toString('hex');
const PRIMARY_STUDIO_SECRET = process.env.JWT_STUDIO_SECRET || process.env.STUDIO_JWT_SECRET || EPHEMERAL_JWT_SECRET;
if (!process.env.JWT_STUDIO_SECRET && !process.env.STUDIO_JWT_SECRET) {
  console.warn('[Security Warning] JWT_STUDIO_SECRET is not configured in environment. Using ephemeral process secret.');
}

function hashStudioPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `${salt}:${derivedKey.toString('hex')}`;
}

function verifyStudioPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, key] = storedHash.split(':');
  const derivedKey = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(Buffer.from(key, 'hex'), derivedKey);
}

function generateStudioToken(studio) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    studioId: studio.id,
    email: studio.email,
    studioName: studio.studioName,
    exp: Math.floor(Date.now() / 1000) + (60 * 24 * 3600), // 60 días
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', PRIMARY_STUDIO_SECRET).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

function verifyStudioToken(token) {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts;
  
  const expectedSig = crypto.createHmac('sha256', PRIMARY_STUDIO_SECRET).update(`${header}.${payload}`).digest('base64url');
  if (sig !== expectedSig) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (data.exp && data.exp < Math.floor(Date.now() / 1000)) return null;
    return data;
  } catch {
    return null;
  }
}

function extractStudioTokenFromHeader(req) {
  const authHeader = req.headers['authorization'];
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1] : null;
}

// In-memory cache for rapid click debouncing
const recentAdClicksCache = new Map();

// Helper para leer body en entornos serverless y Node stream
function getRequestBody(req) {
  return new Promise((resolve) => {
    if (req.body && typeof req.body === 'object') {
      return resolve(req.body);
    }
    if (typeof req.body === 'string') {
      try {
        return resolve(JSON.parse(req.body));
      } catch {
        return resolve({});
      }
    }
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Rate Limiter en Memoria (Serverless Protection)
// ---------------------------------------------------------------------------
const rateLimitMap = new Map();
function checkRateLimit(key, limit, windowMs) {
  const now = Date.now();
  const record = rateLimitMap.get(key) || { count: 0, resetAt: now + windowMs };
  if (now > record.resetAt) {
    record.count = 1;
    record.resetAt = now + windowMs;
  } else {
    record.count += 1;
  }
  rateLimitMap.set(key, record);
  return record.count <= limit;
}

// ---------------------------------------------------------------------------
// Middleware de Autorización de Administración
// ---------------------------------------------------------------------------
function verifyAdminRequest(req) {
  const auth = req.headers['authorization'] || '';
  const adminKey = req.headers['x-admin-key'] || req.headers['x-admin-token'] || '';
  const expectedPass = process.env.ADMIN_PASSWORD || process.env.VITE_ADMIN_PASSWORD || 'Ecuadorianarch10.';

  if (auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (token === expectedPass || token.startsWith('ea_token_')) return true;
    const studio = verifyStudioToken(token);
    if (studio) return true;
  }
  if (adminKey && (adminKey === expectedPass || adminKey.startsWith('ea_token_'))) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Main Serverless Handler for Vercel / Netlify
// ---------------------------------------------------------------------------
export default async function handler(req, res) {
  const dataDir = path.resolve(process.cwd(), 'src', 'data');
  const parsedUrl = url.parse(req.url, true);
  let pathname = parsedUrl.pathname || '';

  // Normalizar /api/ si llega sin el prefijo o con slug
  if (!pathname.startsWith('/api') && parsedUrl.path && parsedUrl.path.startsWith('/api')) {
    pathname = url.parse(parsedUrl.path).pathname || pathname;
  }

  // Security Headers (OWASP Standards)
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-admin-key, x-admin-token');

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    return res.end();
  }

  // ---------------------------------------------------------------------------
  // 1. AUTENTICACIÓN DE CUENTAS DE ESTUDIO (Portal Arquitectos / Mi Perfil)
  // ---------------------------------------------------------------------------
  if (pathname === '/api/auth/studio/login' && req.method === 'POST') {
    const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || 'unknown';
    if (!checkRateLimit(`login_${clientIp}`, 10, 15 * 60 * 1000)) {
      res.statusCode = 429;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ error: 'Demasiados intentos fallidos. Tu acceso está temporalmente suspendido por 15 minutos.' }));
    }

    try {
      const payload = await getRequestBody(req);
      const cleanEmail = (payload.email || '').trim().toLowerCase();
      const cleanPass = (payload.password || '').trim();

      if (!cleanEmail || !cleanPass) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ error: 'Por favor ingresa tu correo y contraseña.' }));
      }

      const studios = await loadJsonData(dataDir, 'studios.json');
      const studio = Array.isArray(studios) ? studios.find(s => (s.email || '').toLowerCase() === cleanEmail) : null;

      if (!studio || !verifyStudioPassword(cleanPass, studio.passwordHash)) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ error: 'Credenciales inválidas. Verifica tu correo y contraseña.' }));
      }

      const token = generateStudioToken(studio);
      const safeStudio = {
        id: studio.id,
        email: studio.email,
        studioName: studio.studioName,
        studioPrincipals: studio.studioPrincipals,
        studioLocation: studio.studioLocation,
        foundationYear: studio.foundationYear,
        studioWebsite: studio.studioWebsite,
        studioAvatarUrl: studio.studioAvatarUrl,
        studioCoverUrl: studio.studioCoverUrl,
      };

      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ success: true, token, studio: safeStudio }));
    } catch (e) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ error: e.message }));
    }
  }

  // Solicitud de código de recuperación de contraseña (Blindado con Rate Limiting y CSPRNG)
  if (pathname === '/api/auth/studio/forgot-password' && req.method === 'POST') {
    const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || 'unknown';
    if (!checkRateLimit(`forgot_ip_${clientIp}`, 4, 15 * 60 * 1000)) {
      res.statusCode = 429;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ error: 'Has superado el límite de solicitudes. Intenta nuevamente en 15 minutos.' }));
    }

    try {
      const payload = await getRequestBody(req);
      const cleanEmail = (payload.email || '').trim().toLowerCase();

      if (!cleanEmail || !cleanEmail.includes('@')) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ error: 'Por favor ingresa un correo electrónico válido.' }));
      }

      if (!checkRateLimit(`forgot_email_${cleanEmail}`, 3, 15 * 60 * 1000)) {
        res.statusCode = 429;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ error: 'Demasiadas solicitudes para este correo. Intenta de nuevo en 15 minutos.' }));
      }

      const studios = await loadJsonData(dataDir, 'studios.json');
      const studio = Array.isArray(studios) ? studios.find(s => (s.email || '').toLowerCase() === cleanEmail) : null;

      if (!studio) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ error: 'No existe ninguna cuenta registrada con este correo.' }));
      }

      // Código de seguridad de 6 dígitos con generador seguro CSPRNG
      const code = crypto.randomInt(100000, 1000000).toString();
      studio.recoveryCode = code;
      studio.recoveryExpires = Date.now() + 15 * 60 * 1000; // 15 minutos
      studio.recoveryAttempts = 0;

      await saveJsonData(dataDir, 'studios.json', studios);

      const resendKey = getResendApiKey();
      if (resendKey) {
        const recoveryHtml = `
          <div style="font-family:sans-serif; background:#FFFFFF; color:#18181B; padding:32px; border:1px solid #E4E4E7; border-radius:12px; max-width:550px; margin:0 auto;">
            <h1 style="font-size:20px; color:#000; text-transform:uppercase; margin-bottom:4px;">Ecuadorian Architecture</h1>
            <p style="font-size:13px; color:#71717A; margin-top:0;">Recuperación de Contraseña · Portal de Estudios</p>
            <hr style="border:none; border-top:1px solid #E4E4E7; margin:20px 0;" />
            <p style="font-size:15px; line-height:1.6;">
              Hola <strong>${studio.studioName || 'Colega Arquitecto/a'}</strong>,
            </p>
            <p style="font-size:14px; line-height:1.6; color:#3F3F46;">
              Has solicitado restablecer la contraseña de tu cuenta de estudio. Usa el siguiente código de seguridad de 6 dígitos:
            </p>
            <div style="background:#09090B; color:#FFFFFF; text-align:center; padding:20px; border-radius:8px; margin:24px 0; letter-spacing:8px; font-size:32px; font-family:monospace; font-weight:bold;">
              ${code}
            </div>
            <p style="font-size:13px; color:#71717A; line-height:1.5;">
              Este código es confidencial y expirará en <strong>15 minutos</strong>. Si no solicitaste este cambio, puedes ignorar este mensaje de forma segura.
            </p>
            <hr style="border:none; border-top:1px solid #E4E4E7; margin:20px 0;" />
            <p style="font-size:12px; color:#A1A1AA; margin:0;">
              Ecuadorian Architecture · Seguridad &amp; Identidad Digital · Quito, Ecuador
            </p>
          </div>
        `;

        try {
          const resendRes = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${resendKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              from: 'Ecuadorian Architecture <editorial@ecuadorianarch.com>',
              to: [cleanEmail],
              subject: `🔒 Código de Seguridad: ${code} — Ecuadorian Architecture`,
              html: recoveryHtml
            })
          });
          const resendData = await resendRes.json().catch(() => ({}));
          console.log('[Forgot Password Resend Response]:', resendRes.status, resendData);
        } catch (err) {
          console.error('[Forgot Password Resend Error]:', err);
        }
      }

      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ success: true, message: 'Código de seguridad enviado a tu correo.' }));
    } catch (e) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ error: e.message }));
    }
  }

  // Restablecer contraseña con código de seguridad
  if (pathname === '/api/auth/studio/reset-password' && req.method === 'POST') {
    try {
      const payload = await getRequestBody(req);
      const cleanEmail = (payload.email || '').trim().toLowerCase();
      const cleanCode = (payload.code || '').trim();
      const cleanPass = (payload.newPassword || '').trim();

      if (!cleanEmail || !cleanCode || !cleanPass) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ error: 'Todos los campos son obligatorios.' }));
      }

      if (cleanPass.length < 6) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ error: 'La nueva contraseña debe tener al menos 6 caracteres.' }));
      }

      const studios = await loadJsonData(dataDir, 'studios.json');
      const studio = Array.isArray(studios) ? studios.find(s => (s.email || '').toLowerCase() === cleanEmail) : null;

      if (!studio) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ error: 'Cuenta no encontrada.' }));
      }

      if (!studio.recoveryExpires || studio.recoveryExpires < Date.now()) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ error: 'El código de seguridad ha expirado. Solicita uno nuevo.' }));
      }

      // Mitigación Anti-Fuerza Bruta: Bloqueo tras 3 intentos fallidos
      if ((studio.recoveryAttempts || 0) >= 3) {
        delete studio.recoveryCode;
        delete studio.recoveryExpires;
        delete studio.recoveryAttempts;
        await saveJsonData(dataDir, 'studios.json', studios);
        res.statusCode = 429;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ error: 'Has superado el límite de intentos permitidos. Por seguridad, el código fue invalidado. Solicita uno nuevo.' }));
      }

      if (!studio.recoveryCode || String(studio.recoveryCode).trim() !== cleanCode) {
        studio.recoveryAttempts = (studio.recoveryAttempts || 0) + 1;
        const remaining = 3 - studio.recoveryAttempts;
        await saveJsonData(dataDir, 'studios.json', studios);
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ error: `El código de seguridad es incorrecto. Te quedan ${remaining} intento(s).` }));
      }

      studio.passwordHash = hashStudioPassword(cleanPass);
      delete studio.recoveryCode;
      delete studio.recoveryExpires;
      delete studio.recoveryAttempts;

      await saveJsonData(dataDir, 'studios.json', studios);

      const token = generateStudioToken(studio);
      const safeStudio = {
        id: studio.id,
        email: studio.email,
        studioName: studio.studioName,
        studioPrincipals: studio.studioPrincipals,
        studioLocation: studio.studioLocation,
        foundationYear: studio.foundationYear,
        studioWebsite: studio.studioWebsite,
        studioAvatarUrl: studio.studioAvatarUrl,
        studioCoverUrl: studio.studioCoverUrl,
      };

      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ success: true, token, studio: safeStudio }));
    } catch (e) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ error: e.message }));
    }
  }

  if (pathname === '/api/auth/studio/me' && req.method === 'GET') {
    try {
      const token = extractStudioTokenFromHeader(req);
      const decoded = verifyStudioToken(token);
      if (!decoded) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ error: 'Sesión no válida o expirada.' }));
      }

      const studios = await loadJsonData(dataDir, 'studios.json');
      const studio = Array.isArray(studios) ? studios.find(s => s.id === decoded.studioId || (s.email || '').toLowerCase() === decoded.email.toLowerCase()) : null;

      if (!studio) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ error: 'Estudio no encontrado.' }));
      }

      const safeStudio = {
        id: studio.id,
        email: studio.email,
        studioName: studio.studioName,
        studioPrincipals: studio.studioPrincipals,
        studioLocation: studio.studioLocation,
        foundationYear: studio.foundationYear,
        studioWebsite: studio.studioWebsite,
        studioAvatarUrl: studio.studioAvatarUrl,
        studioCoverUrl: studio.studioCoverUrl,
        philosophy: studio.philosophy || '',
        headline: studio.headline || '',
        description: studio.description || '',
        instagram: studio.instagram || '',
        phone: studio.phone || '',
        country: studio.country || 'Ecuador',
        typologies: studio.typologies || []
      };

      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ success: true, studio: safeStudio }));
    } catch (e) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ error: e.message }));
    }
  }

  // Actualizar perfil del estudio autenticado y sincronizar con authors.json
  if ((pathname === '/api/studio/profile' || pathname === '/api/auth/studio/profile') && (req.method === 'PUT' || req.method === 'POST')) {
    try {
      const token = extractStudioTokenFromHeader(req);
      const decoded = verifyStudioToken(token);
      if (!decoded) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ error: 'Sesión no válida o expirada.' }));
      }

      const updates = await getRequestBody(req);
      const studios = await loadJsonData(dataDir, 'studios.json');
      const studio = Array.isArray(studios) ? studios.find(s => s.id === decoded.studioId || (s.email || '').toLowerCase() === decoded.email.toLowerCase()) : null;

      if (!studio) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ error: 'Estudio no encontrado.' }));
      }

      if (updates.studioName !== undefined) studio.studioName = String(updates.studioName).trim();
      if (updates.studioPrincipals !== undefined) studio.studioPrincipals = String(updates.studioPrincipals).trim();
      if (updates.studioLocation !== undefined) studio.studioLocation = String(updates.studioLocation).trim();
      if (updates.foundationYear !== undefined) studio.foundationYear = String(updates.foundationYear).trim();
      if (updates.studioWebsite !== undefined) studio.studioWebsite = String(updates.studioWebsite).trim();
      if (updates.studioAvatarUrl !== undefined) studio.studioAvatarUrl = String(updates.studioAvatarUrl).trim();
      if (updates.studioCoverUrl !== undefined) studio.studioCoverUrl = String(updates.studioCoverUrl).trim();
      if (updates.philosophy !== undefined) studio.philosophy = String(updates.philosophy).trim();
      if (updates.headline !== undefined) studio.headline = String(updates.headline).trim();
      if (updates.description !== undefined) studio.description = String(updates.description).trim();
      if (updates.instagram !== undefined) studio.instagram = String(updates.instagram).trim();
      if (updates.phone !== undefined) studio.phone = String(updates.phone).trim();
      if (updates.country !== undefined) studio.country = String(updates.country).trim();
      if (Array.isArray(updates.typologies)) studio.typologies = updates.typologies;

      studio.updatedAt = new Date().toISOString();

      await saveJsonData(dataDir, 'studios.json', studios);

      // Sincronizar con authors.json para que aparezca en el pop-up de proyectos
      try {
        const authors = await loadJsonData(dataDir, 'authors.json');
        const slug = (studio.studioName || 'estudio')
          .toLowerCase()
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/(^-|-$)/g, '');

        let authorIdx = -1;
        if (Array.isArray(authors)) {
          authorIdx = authors.findIndex(a =>
            a.id === slug ||
            a.slug === slug ||
            (a.name && a.name.toLowerCase() === (studio.studioName || '').toLowerCase())
          );
        }

        const authorEntry = {
          id: slug,
          name: studio.studioName,
          slug: slug,
          founder: studio.studioPrincipals || studio.studioName,
          location: studio.studioLocation || 'Ecuador',
          country: studio.country || 'Ecuador',
          foundedYear: studio.foundationYear || '2024',
          avatarUrl: studio.studioAvatarUrl || '',
          coverImage: studio.studioCoverUrl || '',
          headline: studio.headline || `Práctica de arquitectura contemporánea, investigación y producción espacial en el Ecuador.`,
          description: studio.description || `${studio.studioName} es una práctica arquitectónica activa en el Ecuador.`,
          philosophy: studio.philosophy || '',
          typologies: Array.isArray(studio.typologies) && studio.typologies.length ? studio.typologies : ['Arquitectura Contemporánea', 'Investigación Proyectual'],
          team: (studio.studioPrincipals || studio.studioName).split(',').map(n => ({ name: n.trim(), role: 'Dirección de Taller' })),
          awards: ['Publicado en Archivo EcuadorianArch'],
          contact: {
            website: studio.studioWebsite || '',
            instagram: studio.instagram || '',
            email: studio.email || ''
          }
        };

        authorEntry.studioId = studio.id;

        if (Array.isArray(authors)) {
          if (authorIdx >= 0) {
            if (authors[authorIdx].studioId && authors[authorIdx].studioId !== studio.id) {
              authorEntry.id = `${slug}-${studio.id.slice(-6)}`;
              authorEntry.slug = `${slug}-${studio.id.slice(-6)}`;
              authors.push(authorEntry);
            } else {
              authors[authorIdx] = { ...authors[authorIdx], ...authorEntry };
            }
          } else {
            authors.push(authorEntry);
          }
          await saveJsonData(dataDir, 'authors.json', authors);
        }
      } catch (errSync) {
        console.warn('[Serverless Profile Author Sync Error]:', errSync);
      }

      const safeStudio = {
        id: studio.id,
        email: studio.email,
        studioName: studio.studioName,
        studioPrincipals: studio.studioPrincipals,
        studioLocation: studio.studioLocation,
        foundationYear: studio.foundationYear,
        studioWebsite: studio.studioWebsite,
        studioAvatarUrl: studio.studioAvatarUrl,
        studioCoverUrl: studio.studioCoverUrl,
        philosophy: studio.philosophy || '',
        headline: studio.headline || '',
        description: studio.description || '',
        instagram: studio.instagram || '',
        phone: studio.phone || '',
        country: studio.country || 'Ecuador',
        typologies: studio.typologies || []
      };

      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ success: true, studio: safeStudio }));
    } catch (e) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ error: e.message }));
    }
  }

  // Obtener exclusivamente las propuestas del estudio autenticado
  if (pathname === '/api/studio/my-submissions' && req.method === 'GET') {
    try {
      const token = extractStudioTokenFromHeader(req);
      const decoded = verifyStudioToken(token);
      if (!decoded) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ error: 'Sesión no válida o expirada.' }));
      }

      const allSubmissions = await loadJsonData(dataDir, 'submissions.json');
      const mySubs = Array.isArray(allSubmissions) ? allSubmissions.filter(s =>
        (s.contactEmail || '').toLowerCase() === decoded.email.toLowerCase() ||
        (s.studioId && s.studioId === decoded.studioId)
      ) : [];

      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ success: true, submissions: mySubs }));
    } catch (e) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ error: e.message }));
    }
  }

  // ---------------------------------------------------------------------------
  // 2. RECEPCIÓN EDITORIAL & REGISTRO DE PROPUESTAS
  // ---------------------------------------------------------------------------
  if (pathname === '/api/editorial/submissions' && req.method === 'POST') {
    try {
      const submission = await getRequestBody(req);
      if (!submission.projectTitle || !submission.contactEmail) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ error: 'Título del proyecto y correo son obligatorios.' }));
      }

      const cleanEmail = submission.contactEmail.trim().toLowerCase();
      const studios = await loadJsonData(dataDir, 'studios.json');
      let studio = Array.isArray(studios) ? studios.find(s => (s.email || '').toLowerCase() === cleanEmail) : null;

      if (!studio && submission.studioPassword) {
        studio = {
          id: `studio-${Date.now()}`,
          email: cleanEmail,
          passwordHash: hashStudioPassword(submission.studioPassword),
          studioName: submission.studioName || '',
          studioPrincipals: submission.studioPrincipals || '',
          studioLocation: submission.studioLocation || '',
          foundationYear: submission.foundationYear || '',
          studioWebsite: submission.studioWebsite || '',
          studioAvatarUrl: submission.studioAvatarUrl || '',
          studioCoverUrl: submission.studioCoverUrl || '',
          createdAt: new Date().toISOString(),
        };
        studios.push(studio);
        await saveJsonData(dataDir, 'studios.json', studios);

        // Sincronizar de inmediato en authors.json para que el pop-up del proyecto funcione al instante
        try {
          const authors = await loadJsonData(dataDir, 'authors.json');
          const slug = (studio.studioName || 'estudio')
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/(^-|-$)/g, '');

          let authorIdx = -1;
          if (Array.isArray(authors)) {
            authorIdx = authors.findIndex(a =>
              a.id === slug ||
              a.slug === slug ||
              (a.name && a.name.toLowerCase() === (studio.studioName || '').toLowerCase())
            );
          }

          const authorEntry = {
            id: slug,
            name: studio.studioName,
            slug: slug,
            founder: studio.studioPrincipals || studio.studioName,
            location: studio.studioLocation || 'Ecuador',
            country: 'Ecuador',
            foundedYear: studio.foundationYear || '2024',
            avatarUrl: studio.studioAvatarUrl || '',
            coverImage: studio.studioCoverUrl || '',
            headline: `Práctica de arquitectura contemporánea, investigación y producción espacial en el Ecuador.`,
            description: `${studio.studioName} es una práctica arquitectónica activa en el Ecuador.`,
            philosophy: submission.philosophy || submission.shortSummary || 'Proyectar desde el lugar y con la materia local para responder con pertinencia tectónica a nuestro tiempo.',
            typologies: ['Arquitectura Contemporánea', 'Investigación Proyectual', 'Hábitat Sustentable'],
            team: (studio.studioPrincipals || studio.studioName).split(',').map(n => ({ name: n.trim(), role: 'Dirección de Taller' })),
            awards: ['Publicado en Archivo EcuadorianArch'],
            contact: {
              website: studio.studioWebsite || '',
              instagram: submission.studioInstagram || '',
              email: studio.email || ''
            }
          };

          authorEntry.studioId = studio.id;

          if (Array.isArray(authors)) {
            if (authorIdx >= 0) {
              if (authors[authorIdx].studioId && authors[authorIdx].studioId !== studio.id) {
                authorEntry.id = `${slug}-${studio.id.slice(-6)}`;
                authorEntry.slug = `${slug}-${studio.id.slice(-6)}`;
                authors.push(authorEntry);
              } else {
                authors[authorIdx] = { ...authors[authorIdx], ...authorEntry };
              }
            } else {
              authors.push(authorEntry);
            }
            await saveJsonData(dataDir, 'authors.json', authors);
          }
        } catch (errAuthor) {
          console.warn('[Auto Author Sync on Registration Serverless Error]:', errAuthor);
        }
      } else if (studio && submission.studioPassword && !studio.passwordHash) {
        studio.passwordHash = hashStudioPassword(submission.studioPassword);
        await saveJsonData(dataDir, 'studios.json', studios);
      }

      const studioToken = studio ? generateStudioToken(studio) : null;

      const safeSubmissionToStore = { ...submission };
      delete safeSubmissionToStore.studioPassword;

      const submissions = await loadJsonData(dataDir, 'submissions.json');
      const newEntry = {
        id: `sub-${Date.now()}`,
        studioId: studio ? studio.id : undefined,
        status: 'pendiente_curaduria',
        receivedAt: new Date().toISOString(),
        ...safeSubmissionToStore
      };
      submissions.unshift(newEntry);
      await saveJsonData(dataDir, 'submissions.json', submissions);

      // Notificaciones vía Resend
      const resendKey = getResendApiKey();
      if (resendKey) {
        const editorEmail = process.env.RECIPIENT_EMAIL || 'ecuadorianarch@gmail.com';
        const notifySubject = `📐 Nueva Propuesta: ${submission.projectTitle || 'Sin título'} — ${submission.studioName || 'Estudio'}`;
        const notifyHtml = `
          <div style="font-family:sans-serif; background:#09090B; color:#E4E4E7; padding:32px; border-radius:8px;">
            <h1 style="color:#FFF; font-size:20px;">Nueva Propuesta Recibida para Curaduría</h1>
            <p><strong>Estudio:</strong> ${submission.studioName || 'N/A'} (${submission.studioLocation || 'Ecuador'})</p>
            <p><strong>Titulares:</strong> ${submission.studioPrincipals || 'N/A'}</p>
            <p><strong>Contacto:</strong> ${submission.contactEmail} · ${submission.contactPhone || 'N/A'}</p>
            <p><strong>Web/IG:</strong> ${submission.studioWebsite || 'N/A'}</p>
            <hr style="border-color:#27272A; margin:20px 0;" />
            <h2 style="color:#FFF; font-size:16px;">Ficha Técnica</h2>
            <p><strong>Obra:</strong> ${submission.projectTitle} (${submission.projectYear || 'Reciente'})</p>
            <p><strong>Ubicación:</strong> ${submission.projectLocation || 'N/A'}</p>
            <p><strong>Área:</strong> ${submission.builtArea || 'N/A'}</p>
            <p><strong>Fotografía:</strong> ${submission.photographers || 'N/A'}</p>
            <p><strong>Resumen:</strong> ${submission.shortSummary || 'N/A'}</p>
            <hr style="border-color:#27272A; margin:20px 0;" />
            <h2 style="color:#FFF; font-size:16px;">Mano de Obra &amp; Oficio</h2>
            <p><strong>Maestro Mayor:</strong> ${submission.maestroMayorName || 'No indicado'} (${submission.maestroMayorSpecialty || 'N/A'})</p>
            <p><strong>Cuadrilla:</strong> ${submission.constructionCrew || 'N/A'}</p>
            <hr style="border-color:#27272A; margin:20px 0;" />
            <h2 style="color:#FFF; font-size:16px;">Curaduría Crítica</h2>
            <p><strong>Contexto:</strong> ${submission.contextRelation || 'N/A'}</p>
            <p><strong>Usuarios:</strong> ${submission.usersAppropriation || 'N/A'}</p>
            <p><strong>Materialidad:</strong> ${submission.materialityTectonics || 'N/A'}</p>
            <p><strong>Memoria:</strong> ${submission.fullDescription || 'Ver enlace'}</p>
            <hr style="border-color:#27272A; margin:20px 0;" />
            <p style="background:#18181B; padding:16px; border-radius:6px;">
              📂 <strong>Carpeta Cloud:</strong> <a href="${submission.cloudStorageUrl}" style="color:#38BDF8;" target="_blank">${submission.cloudStorageUrl}</a>
            </p>
          </div>
        `;

        const emailDispatches = [];

        // 1. Notificación al equipo editorial
        emailDispatches.push(
          fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${resendKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              from: 'Ecuadorian Architecture Editorial <editorial@ecuadorianarch.com>',
              to: [editorEmail],
              subject: notifySubject,
              html: notifyHtml
            })
          }).catch(err => console.error('[Resend Vercel Editor Error]:', err))
        );

        // 2. Confirmación al arquitecto postulante
        if (submission.contactEmail && submission.contactEmail.includes('@')) {
          const confirmationHtml = `
            <div style="font-family:sans-serif; background:#FFFFFF; color:#18181B; padding:32px; border:1px solid #E4E4E7; border-radius:12px; max-width:600px; margin:0 auto;">
              <h1 style="font-size:20px; color:#000; text-transform:uppercase; margin-bottom:4px;">Ecuadorian Architecture</h1>
              <p style="font-size:13px; color:#71717A; margin-top:0;">Comité Curatorial y Editorial</p>
              <hr style="border:none; border-top:1px solid #E4E4E7; margin:20px 0;" />
              <p style="font-size:15px; line-height:1.6;">
                Hola <strong>${submission.studioName || 'Colega Arquitecto/a'}</strong>,
              </p>
              <p style="font-size:14px; line-height:1.6; color:#3F3F46;">
                Hemos recibido exitosamente el expediente y documentación de tu obra <strong>${submission.projectTitle || 'propuesta'}</strong> para el proceso de curaduría crítica en Ecuadorian Architecture.
              </p>
              <div style="background:#F4F4F5; padding:16px; border-radius:8px; margin:20px 0; font-size:13px; color:#27272A; line-height:1.6;">
                <p style="margin:0 0 6px 0;"><strong>• Estado inicial:</strong> Pendiente de Curaduría</p>
                <p style="margin:0 0 6px 0;"><strong>• Tiempo de revisión:</strong> De 3 a 5 días hábiles</p>
                <p style="margin:0;"><strong>• Acceso a tu perfil:</strong> Tu cuenta de estudio ha quedado registrada. Puedes iniciar sesión en <a href="https://ecuadorianarch.com" style="color:#000; font-weight:bold;">ecuadorianarch.com</a> con este correo (<strong>${submission.contactEmail}</strong>) para consultar el estatus en vivo de tus obras enviadas.</p>
              </div>
              <p style="font-size:13px; color:#71717A;">
                Agradecemos tu confianza en compartir tu producción arquitectónica para la memoria colectiva del país.
              </p>
              <hr style="border:none; border-top:1px solid #E4E4E7; margin:20px 0;" />
              <p style="font-size:12px; color:#A1A1AA; margin:0;">
                Ecuadorian Architecture · Archivo Crítico y Editorial · Quito, Ecuador
              </p>
            </div>
          `;

          emailDispatches.push(
            fetch('https://api.resend.com/emails', {
              method: 'POST',
              headers: {
                'Authorization': `Bearer ${resendKey}`,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({
                from: 'Ecuadorian Architecture <editorial@ecuadorianarch.com>',
                to: [submission.contactEmail],
                subject: `✓ Propuesta Recibida: ${submission.projectTitle || 'Expediente'} — Ecuadorian Architecture`,
                html: confirmationHtml
              })
            }).catch(err => console.error('[Resend Vercel Architect Error]:', err))
          );
        }

        await Promise.allSettled(emailDispatches);
      }

      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        success: true,
        id: newEntry.id,
        token: studioToken,
        studio: studio ? {
          id: studio.id,
          email: studio.email,
          studioName: studio.studioName,
          studioPrincipals: studio.studioPrincipals,
          studioLocation: studio.studioLocation,
          foundationYear: studio.foundationYear,
          studioWebsite: studio.studioWebsite,
          studioAvatarUrl: studio.studioAvatarUrl,
          studioCoverUrl: studio.studioCoverUrl,
        } : null
      }));
    } catch (e) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ error: e.message }));
    }
  }

  if (pathname === '/api/editorial/submissions' && req.method === 'GET') {
    if (!verifyAdminRequest(req)) {
      res.statusCode = 401;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ error: 'Acceso no autorizado a postulaciones editoriales.' }));
    }

    try {
      const submissions = await loadJsonData(dataDir, 'submissions.json');
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify(submissions));
    } catch (e) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ error: e.message }));
    }
  }

  if (pathname === '/api/editorial/submissions/status' && req.method === 'POST') {
    if (!verifyAdminRequest(req)) {
      res.statusCode = 401;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ error: 'Acceso no autorizado para modificar estados de curaduría.' }));
    }

    try {
      const payload = await getRequestBody(req);
      const { id, status } = payload;
      if (!id || !status) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ error: 'Faltan parámetros id y status.' }));
      }

      const submissions = await loadJsonData(dataDir, 'submissions.json');
      const entry = Array.isArray(submissions) ? submissions.find(s => s.id === id) : null;
      if (!entry) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ error: 'Propuesta no encontrada.' }));
      }

      entry.status = status;
      entry.updatedAt = new Date().toISOString();
      await saveJsonData(dataDir, 'submissions.json', submissions);

      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ success: true, submission: entry }));
    } catch (e) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ error: e.message }));
    }
  }

  // ---------------------------------------------------------------------------
  // 3. AD REDIRECTION & CLICK TRACKING
  // ---------------------------------------------------------------------------
  if (pathname === '/api/ads/click') {
    const campaignId = parsedUrl.query?.c || '';
    const placementId = parsedUrl.query?.p || 'entre-proyectos';
    const rawDest = parsedUrl.query?.dest || '';
    const isAdmin = parsedUrl.query?.admin === 'true';
    const destinationUrl = rawDest ? decodeURIComponent(rawDest) : 'https://ecuadorianarchitecture.com';

    const userAgent = req.headers['user-agent'] || 'Unknown';
    const now = Date.now();
    const clientIp = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '127.0.0.1';
    const dedupeKey = `${clientIp}_${campaignId}`;
    const lastClickTime = recentAdClicksCache.get(dedupeKey) || 0;
    const isRapidDuplicate = now - lastClickTime < 3000;
    recentAdClicksCache.set(dedupeKey, now);

    const isBot = /bot|crawl|spider|slurp|facebookexternalhit|bingbot/i.test(userAgent);
    const isValid = !isAdmin && !isRapidDuplicate && !isBot;
    const reason = isAdmin ? 'admin_preview' : isBot ? 'bot_detected' : isRapidDuplicate ? 'rapid_duplicate' : 'valid';

    try {
      const events = await loadJsonData(dataDir, 'adEvents.json');
      events.push({
        id: `evt-clk-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
        campaignId,
        placementId,
        type: 'click',
        timestamp: new Date().toISOString(),
        isValid,
        reason,
        device: /mobile|iphone|android/i.test(userAgent) ? 'mobile' : /ipad|tablet/i.test(userAgent) ? 'tablet' : 'desktop',
        userAgent: userAgent.substring(0, 150),
      });
      if (events.length > 5000) events.splice(0, events.length - 5000);
      await saveJsonData(dataDir, 'adEvents.json', events);

      if (isValid) {
        const analytics = await loadJsonData(dataDir, 'adAnalytics.json');
        if (!analytics.grossClicks) analytics.grossClicks = {};
        if (!analytics.validClicks) analytics.validClicks = {};
        if (!analytics.clicks) analytics.clicks = {};
        if (!analytics.clicksByPlacement) analytics.clicksByPlacement = {};
        if (!analytics.dailyStats) analytics.dailyStats = {};

        analytics.grossClicks[campaignId] = (analytics.grossClicks[campaignId] || 0) + 1;
        analytics.validClicks[campaignId] = (analytics.validClicks[campaignId] || 0) + 1;
        analytics.clicks[campaignId] = (analytics.clicks[campaignId] || 0) + 1;
        analytics.clicksByPlacement[placementId] = (analytics.clicksByPlacement[placementId] || 0) + 1;

        const today = new Date().toISOString().split('T')[0];
        if (!analytics.dailyStats[today]) analytics.dailyStats[today] = {};
        if (!analytics.dailyStats[today][campaignId]) {
          analytics.dailyStats[today][campaignId] = { validImpressions: 0, grossClicks: 0, validClicks: 0 };
        }
        analytics.dailyStats[today][campaignId].grossClicks += 1;
        analytics.dailyStats[today][campaignId].validClicks += 1;
        analytics.lastUpdated = new Date().toISOString();

        await saveJsonData(dataDir, 'adAnalytics.json', analytics);
      }
    } catch (e) {}

    res.statusCode = 302;
    res.setHeader('Location', destinationUrl);
    return res.end();
  }

  // ---------------------------------------------------------------------------
  // 4. AD IMPRESSION TRACKING
  // ---------------------------------------------------------------------------
  if (pathname === '/api/ads/track-impression' && req.method === 'POST') {
    try {
      const payload = await getRequestBody(req);
      const { campaignId, placementId, device = 'desktop', isAdmin = false, sessionId = '' } = payload;
      const userAgent = req.headers['user-agent'] || 'Unknown';
      const isBot = /bot|crawl|spider|slurp|facebookexternalhit|bingbot/i.test(userAgent);
      const isValid = !isAdmin && !isBot;
      const reason = isAdmin ? 'admin_preview' : isBot ? 'bot_detected' : 'valid';

      const events = await loadJsonData(dataDir, 'adEvents.json');
      events.push({
        id: `evt-imp-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
        campaignId,
        placementId,
        type: 'impression',
        timestamp: new Date().toISOString(),
        isValid,
        reason,
        device,
        sessionId,
      });
      if (events.length > 5000) events.splice(0, events.length - 5000);
      await saveJsonData(dataDir, 'adEvents.json', events);

      if (isValid) {
        const analytics = await loadJsonData(dataDir, 'adAnalytics.json');
        if (!analytics.impressions) analytics.impressions = {};
        if (!analytics.impressionsByPlacement) analytics.impressionsByPlacement = {};
        if (!analytics.deviceBreakdown) analytics.deviceBreakdown = { desktop: 0, tablet: 0, mobile: 0 };
        if (!analytics.dailyStats) analytics.dailyStats = {};

        analytics.impressions[campaignId] = (analytics.impressions[campaignId] || 0) + 1;
        analytics.impressionsByPlacement[placementId] = (analytics.impressionsByPlacement[placementId] || 0) + 1;
        analytics.deviceBreakdown[device] = (analytics.deviceBreakdown[device] || 0) + 1;

        const today = new Date().toISOString().split('T')[0];
        if (!analytics.dailyStats[today]) analytics.dailyStats[today] = {};
        if (!analytics.dailyStats[today][campaignId]) {
          analytics.dailyStats[today][campaignId] = { validImpressions: 0, grossClicks: 0, validClicks: 0 };
        }
        analytics.dailyStats[today][campaignId].validImpressions += 1;
        analytics.lastUpdated = new Date().toISOString();
        await saveJsonData(dataDir, 'adAnalytics.json', analytics);
      }

      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ success: true, recorded: isValid }));
    } catch (err) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ---------------------------------------------------------------------------
  // 5. LIVE VISITOR TRACKING TELEMETRY
  // ---------------------------------------------------------------------------
  if (pathname === '/api/track-visit' && req.method === 'POST') {
    try {
      const payload = await getRequestBody(req);
      let metrics = await loadJsonData(dataDir, 'siteMetrics.json');
      if (typeof metrics !== 'object' || Array.isArray(metrics)) {
        metrics = {
          totalUniqueVisitors: 0,
          totalPageviews: 0,
          dailyStats: {},
          deviceBreakdown: { mobile: 0, desktop: 0, tablet: 0 },
          sourcesBreakdown: { instagram: 0, direct_whatsapp: 0, google_search: 0, referral: 0 },
          sectionsBreakdown: { proyectos: 0, home: 0, territorios: 0, academia: 0, acerca: 0 },
          lastUpdated: new Date().toISOString()
        };
      }

      const today = new Date().toISOString().split('T')[0];
      if (!metrics.dailyStats) metrics.dailyStats = {};
      if (!metrics.dailyStats[today]) {
        metrics.dailyStats[today] = { uniqueVisitors: 0, pageviews: 0, leads: 0 };
      }

      metrics.totalPageviews = (metrics.totalPageviews || 0) + 1;
      metrics.dailyStats[today].pageviews = (metrics.dailyStats[today].pageviews || 0) + 1;

      if (payload.isNewVisitor) {
        metrics.totalUniqueVisitors = (metrics.totalUniqueVisitors || 0) + 1;
        metrics.dailyStats[today].uniqueVisitors = (metrics.dailyStats[today].uniqueVisitors || 0) + 1;
      }

      const dev = payload.device || 'desktop';
      if (!metrics.deviceBreakdown) metrics.deviceBreakdown = { mobile: 0, desktop: 0, tablet: 0 };
      metrics.deviceBreakdown[dev] = (metrics.deviceBreakdown[dev] || 0) + 1;

      const sec = payload.section || 'home';
      if (!metrics.sectionsBreakdown) metrics.sectionsBreakdown = {};
      metrics.sectionsBreakdown[sec] = (metrics.sectionsBreakdown[sec] || 0) + 1;

      const src = payload.source || 'direct_whatsapp';
      if (!metrics.sourcesBreakdown) metrics.sourcesBreakdown = {};
      metrics.sourcesBreakdown[src] = (metrics.sourcesBreakdown[src] || 0) + 1;

      metrics.lastUpdated = new Date().toISOString();
      await saveJsonData(dataDir, 'siteMetrics.json', metrics);

      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ success: true, today: metrics.dailyStats[today] }));
    } catch (e) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ error: e.message }));
    }
  }

  // ---------------------------------------------------------------------------
  // 6. GENERAL CRUD JSON API & SUBSCRIBERS
  // ---------------------------------------------------------------------------
  let filename = '';
  if (pathname === '/api/site-metrics' || pathname.includes('/site-metrics') || pathname === '/api/metrics') filename = 'siteMetrics.json';
  else if (pathname.includes('/opportunities')) filename = 'opportunities.json';
  else if (pathname.includes('/editorial')) filename = 'editorialOffice.json';
  else if (pathname.includes('/projects')) filename = 'projects.json';
  else if (pathname.includes('/articles')) filename = 'articles.json';
  else if (pathname.includes('/academia')) filename = 'academia.json';
  else if (pathname.includes('/territorios')) filename = 'territorios.json';
  else if (pathname.includes('/community-notes')) filename = 'communityNotes.json';
  else if (pathname.includes('/authors')) filename = 'authors.json';
  else if (pathname.includes('/photographers')) filename = 'photographers.json';
  else if (pathname.includes('/master-builders')) filename = 'masterBuilders.json';
  else if (pathname.includes('/site-config')) filename = 'siteConfig.json';
  else if (pathname.includes('/ad-brands')) filename = 'adBrands.json';
  else if (pathname.includes('/ad-campaigns')) filename = 'adCampaigns.json';
  else if (pathname.includes('/ad-placements')) filename = 'adPlacements.json';
  else if (pathname.includes('/ad-analytics')) filename = 'adAnalytics.json';
  else if (pathname.includes('/ad-events')) filename = 'adEvents.json';
  else if (pathname.includes('/feedback')) filename = 'feedback.json';
  else if (pathname.includes('/project-submissions')) filename = 'projectSubmissions.json';
  else if (pathname.includes('/subscribers') || pathname.includes('/subscribe')) filename = 'subscribers.json';
  else if (pathname.includes('/studios')) filename = 'studios.json';

  if (!filename) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'Endpoint not found', path: pathname }));
  }

  // DELETE: Remove lead by id
  if (req.method === 'DELETE' && (pathname.includes('/subscribers') || pathname.includes('/subscribe'))) {
    const queryId = parsedUrl.query?.id;
    if (!queryId) {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ error: 'Falta el id del suscriptor a eliminar.' }));
    }
    const currentSubs = await loadJsonData(dataDir, filename);
    const nextSubs = Array.isArray(currentSubs) ? currentSubs.filter(s => s.id !== queryId) : [];
    await saveJsonData(dataDir, filename, nextSubs);
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ success: true, remaining: nextSubs.length }));
  }

  if (req.method === 'GET') {
    const data = await loadJsonData(dataDir, filename);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=120, stale-while-revalidate=300');
    return res.end(JSON.stringify(data));
  }

  if (req.method === 'POST') {
    try {
      const parsed = await getRequestBody(req);

      // Handle subscriber capture
      if (pathname.includes('/subscribers') || pathname.includes('/subscribe')) {
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.email) {
          if (parsed.hp || parsed.honeypot) {
            res.setHeader('Content-Type', 'application/json');
            return res.end(JSON.stringify({ success: true, spam: true }));
          }
          const email = String(parsed.email).trim().toLowerCase();
          const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
          if (!emailRegex.test(email)) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json');
            return res.end(JSON.stringify({ error: 'Dirección de correo electrónico inválida.' }));
          }
          const currentSubs = await loadJsonData(dataDir, filename);
          const exists = Array.isArray(currentSubs) ? currentSubs.find(s => (s.email || '').toLowerCase() === email) : null;
          if (!exists) {
            currentSubs.push({
              id: `sub-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
              email,
              nombre: parsed.nombre || parsed.name || '',
              telefono: parsed.telefono || parsed.phone || '',
              section: parsed.section || 'general',
              source: parsed.source || 'banner-newsletter',
              createdAt: new Date().toISOString(),
            });
            await saveJsonData(dataDir, filename, currentSubs);

            // Increment leads in siteMetrics.json
            try {
              let m = await loadJsonData(dataDir, 'siteMetrics.json');
              if (typeof m !== 'object' || Array.isArray(m)) m = { dailyStats: {}, lastUpdated: new Date().toISOString() };
              const t = new Date().toISOString().split('T')[0];
              if (!m.dailyStats) m.dailyStats = {};
              if (!m.dailyStats[t]) m.dailyStats[t] = { uniqueVisitors: 0, pageviews: 0, leads: 0 };
              m.dailyStats[t].leads = (m.dailyStats[t].leads || 0) + 1;
              m.lastUpdated = new Date().toISOString();
              await saveJsonData(dataDir, 'siteMetrics.json', m);
            } catch (e) {}
          } else {
            if (parsed.nombre || parsed.telefono || parsed.name || parsed.phone) {
              exists.nombre = parsed.nombre || parsed.name || exists.nombre || '';
              exists.telefono = parsed.telefono || parsed.phone || exists.telefono || '';
              await saveJsonData(dataDir, filename, currentSubs);
            }
          }
          res.setHeader('Content-Type', 'application/json');
          return res.end(JSON.stringify({
            success: true,
            alreadySubscribed: Boolean(exists),
            message: '¡Gracias por querer ser parte de esta conversación! Te avisaremos cuando haya nuevas publicaciones en EcuadorianArchitecture.',
          }));
        }
      }

      // Protección de Integridad: Requiere autorización de administración para mutar colecciones
      if (!verifyAdminRequest(req)) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ error: 'No autorizado. Se requieren credenciales de administrador para modificar el catálogo.' }));
      }

      await saveJsonData(dataDir, filename, parsed);
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ success: true, updated: filename }));
    } catch (err) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  res.statusCode = 405;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ error: 'Method not allowed' }));
}
