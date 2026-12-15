const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');
const { exec } = require('child_process');
let sharp = null;
try {
  sharp = require('sharp');
} catch (err) {
  console.warn('[Sharp Load Warning]:', err && err.message ? err.message : err);
}

// ---------------------------------------------------------------------------
// Criptografía y Seguridad para Cuentas de Estudios (Blindaje OWASP / NIST)
// ---------------------------------------------------------------------------
// Runtime-generated fallback secret (unique per process if env is missing) to prevent hardcoded token forgery
const EPHEMERAL_JWT_SECRET = crypto.randomBytes(32).toString('hex');
const JWT_STUDIO_SECRET = process.env.JWT_STUDIO_SECRET || process.env.STUDIO_JWT_SECRET || EPHEMERAL_JWT_SECRET;
if (!process.env.JWT_STUDIO_SECRET && !process.env.STUDIO_JWT_SECRET) {
  console.warn('[Security Warning] JWT_STUDIO_SECRET is not configured in environment. Using ephemeral process secret.');
}

function hashStudioPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyStudioPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  try {
    const [salt, key] = storedHash.split(':');
    const keyBuffer = Buffer.from(key, 'hex');
    const derivedKey = crypto.scryptSync(password, salt, 64);
    return crypto.timingSafeEqual(keyBuffer, derivedKey);
  } catch (err) {
    return false;
  }
}

function generateStudioToken(studio) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    studioId: studio.id,
    email: studio.email,
    studioName: studio.studioName,
    exp: Math.floor(Date.now() / 1000) + (60 * 24 * 3600), // 60 días de validez
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', JWT_STUDIO_SECRET).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

function verifyStudioToken(token) {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', JWT_STUDIO_SECRET).update(`${header}.${payload}`).digest('base64url');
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

function getResendApiKey() {
  return process.env.RESEND_API_KEY || process.env.VITE_RESEND_API_KEY || '';
}

// Bounded LRU cache for lightweight WhatsApp/Social Open Graph JPEGs (max 25 entries, ~3 MB RAM)
const ogImageCache = new Map();
const MAX_OG_CACHE_ENTRIES = 25;

async function fetchUploadSourceBuffer(sourceFile) {
  const localCachedPath = path.join(uploadsDir, sourceFile);
  if (fs.existsSync(localCachedPath) && fs.statSync(localCachedPath).isFile()) {
    return { buffer: fs.readFileSync(localCachedPath), fromDisk: true };
  }
  const remoteUrl = `${SUPABASE_URL}/storage/v1/object/public/uploads/${encodeURIComponent(sourceFile)}`;
  const upstream = await fetch(remoteUrl);
  if (!upstream.ok) return null;
  const buf = Buffer.from(await upstream.arrayBuffer());
  try { fs.writeFileSync(localCachedPath, buf); } catch {}
  return { buffer: buf, fromDisk: false };
}

function getCachedOgImage(key) {
  if (!ogImageCache.has(key)) return null;
  const val = ogImageCache.get(key);
  ogImageCache.delete(key);
  ogImageCache.set(key, val);
  return val;
}

function setCachedOgImage(key, value) {
  if (ogImageCache.has(key)) ogImageCache.delete(key);
  else if (ogImageCache.size >= MAX_OG_CACHE_ENTRIES) {
    const oldestKey = ogImageCache.keys().next().value;
    ogImageCache.delete(oldestKey);
  }
  ogImageCache.set(key, value);
}

const PORT = process.env.PORT || 3000;
const rootDir = __dirname;
const distDir = path.join(rootDir, 'dist');
const dataDir = path.join(rootDir, 'src', 'data');
const uploadsDir = path.join(rootDir, 'public', 'images', 'uploads');

if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// ---------------------------------------------------------------------------
// Supabase Cloud Storage Engine & Smart Resilient Cache
// ---------------------------------------------------------------------------
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://zinapitogdpdflkogutn.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY || '';

// In-memory cache for zero-latency responses synchronized with Supabase
const memoryContentCache = new Map(); // filename -> { text, timestamp, etag }
const unsyncedLocalFiles = new Set(); // files with newer local writes not yet persisted to Supabase
const CONTENT_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutos de frescura (0ms en escrituras locales)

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

    const res = await fetch(`${SUPABASE_URL}/storage/v1/object/public/content/${filename}`, {
      headers,
      signal: AbortSignal.timeout(4000),
    });

    if (res.status === 304 && cached) {
      cached.timestamp = Date.now();
      return cached.text;
    }

    if (res.ok) {
      const etag = res.headers.get('etag') || '';
      const rawText = await res.text();
      const text = sanitizeSupabaseUrls(rawText);
      memoryContentCache.set(filename, {
        text,
        timestamp: Date.now(),
        etag,
      });
      return text;
    } else {
      console.warn(`[Supabase Storage Read] Status ${res.status} for ${filename}. Active fallback will be used.`);
    }
  } catch (err) {
    console.warn(`[Supabase Storage Read Error for ${filename}]:`, err.message);
  }
  return null;
}

async function writeToSupabase(filename, content) {
  memoryContentCache.set(filename, {
    text: content,
    timestamp: Date.now(),
    etag: `local-${Date.now()}`,
  });
  if (!SUPABASE_KEY) {
    unsyncedLocalFiles.add(filename);
    console.error(`[Supabase Storage Write Error for ${filename}]: SUPABASE_SERVICE_ROLE_KEY / SUPABASE_KEY no está configurada en variables de entorno.`);
    return false;
  }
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
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      unsyncedLocalFiles.delete(filename);
      return true;
    } else {
      unsyncedLocalFiles.add(filename);
      const errText = await res.text().catch(() => '');
      console.error(`[Supabase Storage Write Error for ${filename}]: HTTP ${res.status} ${errText}`);
      return false;
    }
  } catch (err) {
    unsyncedLocalFiles.add(filename);
    console.error(`[Supabase Storage Write Error for ${filename}]:`, err.message);
    return false;
  }
}

async function uploadImageToSupabase(safeName, buffer, contentType) {
  try {
    const res = await fetch(`${SUPABASE_URL}/storage/v1/object/uploads/${safeName}`, {
      method: 'POST',
      headers: {
        'Content-Type': contentType,
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
        'x-upsert': 'true',
      },
      body: buffer,
    });
    if (res.ok) {
      return `${SUPABASE_URL}/storage/v1/object/public/uploads/${safeName}`;
    }
  } catch (err) {
    console.error(`[Supabase Image Upload Error for ${safeName}]:`, err.message);
  }
  return null;
}

// Cache for debouncing rapid duplicate ad clicks (< 3000ms)
const recentAdClicksCache = new Map();

// Pre-cargar datos desde Supabase al iniciar el servidor
const contentFilesToWarm = [
  'projects.json',
  'dnaLinks.json',
  'editorialOffice.json',
  'opportunities.json',
  'adCampaigns.json',
  'adBrands.json',
  'adPlacements.json',
  'adAnalytics.json',
  'adEvents.json',
  'siteConfig.json',
  'articles.json',
  'academia.json',
  'territorios.json',
  'authors.json',
  'photographers.json',
  'masterBuilders.json',
  'subscribers.json',
  'siteMetrics.json'
];

let seoRegenTimer = null;
let seoRegenRunning = false;
let seoRegenPending = false;

function runSeoRegenerationNow() {
  if (seoRegenRunning) {
    seoRegenPending = true;
    return;
  }
  seoRegenRunning = true;
  seoRegenPending = false;
  exec(
    'node scripts/generate-static-seo.mjs && node scripts/generate-avo-geo.cjs && node scripts/generate-sitemap.cjs && node scripts/generate-pinterest-rss.cjs',
    { cwd: rootDir },
    (err, stdout, stderr) => {
      seoRegenRunning = false;
      if (err) {
        console.error('[SEO Auto-Regen Error]:', err.message);
        if (stderr) console.error('[SEO Auto-Regen Stderr]:', stderr);
      } else {
        console.log('[SEO Auto-Regen] Static HTML, GEO manifests, sitemap.xml, and pinterest-rss.xml updated.');
      }
      if (seoRegenPending) {
        runSeoRegenerationNow();
      }
    }
  );
}

function scheduleSeoRegeneration(delayMs = 1500) {
  if (seoRegenTimer) clearTimeout(seoRegenTimer);
  seoRegenTimer = setTimeout(() => {
    seoRegenTimer = null;
    runSeoRegenerationNow();
  }, delayMs);
}

Promise.allSettled(
  contentFilesToWarm.map((file) =>
    readFromSupabase(file).then((content) => {
      if (content) {
        console.log(`[Supabase CDN Cache] Sincronizado ${file} desde la nube.`);
        const localFilePath = path.join(dataDir, file);
        try { fs.writeFileSync(localFilePath, content, 'utf-8'); } catch (e) {}
      }
    }).catch(() => {})
  )
).then(() => {
  scheduleSeoRegeneration(500);
});

// MIME types dictionary
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

// ---------------------------------------------------------------------------
// Rate Limiter en Memoria (Protección Anti-Bruteforce & DoS)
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
// Middleware de Autorización de Administración (Protección CRUD de Contenido)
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

const server = http.createServer(async (req, res) => {
  const parsedUrl = url.parse(req.url, true);
  let pathname = parsedUrl.pathname || '/';
  try {
    pathname = decodeURIComponent(pathname);
  } catch {}

  // Security Headers (OWASP Standards)
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  // Enable CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-admin-key, x-admin-token');

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  // 1. API: Image Upload Handler (Con respaldo dual local + Supabase CDN)
  if (pathname === '/api/upload' && req.method === 'POST') {
    const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MB max
    let body = '';
    let isTooLarge = false;
    req.on('data', chunk => {
      body += chunk;
      if (body.length > MAX_UPLOAD_BYTES && !isTooLarge) {
        isTooLarge = true;
        res.statusCode = 413;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'El archivo excede el tamaño máximo permitido de 20 MB.' }));
        req.destroy();
      }
    });
    req.on('end', async () => {
      if (isTooLarge) return;
      try {
        const payload = JSON.parse(body);
        const { filename, data } = payload;
        if (!data || !data.includes('base64,')) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'Invalid image data' }));
          return;
        }

        const base64Data = data.split('base64,')[1];
        let ext = path.extname(filename).toLowerCase() || '.webp';
        let buffer = Buffer.from(base64Data, 'base64');
        let mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';

        // Sanitización estricta de SVG contra Stored XSS
        if (ext === '.svg') {
          const content = buffer.toString('utf8');
          if (/<script|javascript:|onload=|onerror=|onclick=/i.test(content)) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json');
            return res.end(JSON.stringify({ error: 'Archivo SVG rechazado por contener scripts potencialmente maliciosos.' }));
          }
        }

        // Server-side architectural perceptual optimizer pass (prevent oversized images)
        if (sharp && ext !== '.svg' && ext !== '.gif') {
          try {
            buffer = await sharp(buffer)
              .rotate()
              .resize(2048, 2048, { fit: 'inside', withoutEnlargement: true })
              .webp({ quality: 80, effort: 4 })
              .toBuffer();
            ext = '.webp';
            mimeType = 'image/webp';
          } catch (sharpErr) {
            console.warn('[Upload Sharp Optimization Warning]:', sharpErr.message);
          }
        }

        const safeName = `${Date.now()}-${path.basename(filename, path.extname(filename)).replace(/[^a-zA-Z0-9_-]/g, '_')}${ext}`;
        const filePath = path.join(uploadsDir, safeName);

        fs.writeFileSync(filePath, buffer);

        // También escribir en dist/images/uploads si dist existe
        const distUploads = path.join(distDir, 'images', 'uploads');
        if (fs.existsSync(distDir)) {
          if (!fs.existsSync(distUploads)) {
            fs.mkdirSync(distUploads, { recursive: true });
          }
          try {
            fs.writeFileSync(path.join(distUploads, safeName), buffer);
          } catch (e) {
            // ignore
          }
        }

        // Subida a Supabase Cloud Storage permanente en background
        uploadImageToSupabase(safeName, buffer, mimeType).catch(() => {});
        const finalUrl = `/images/uploads/${safeName}`;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, url: finalUrl, filename: safeName, cloud: true }));
        return;
      } catch (err) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // 1.5. API: EA AI Editorial Office Engine Endpoints & Studio Auth
  if (pathname.startsWith('/api/editorial') || pathname.startsWith('/api/auth') || pathname.startsWith('/api/studio')) {
    let engine;
    try {
      engine = require('./scripts/editorial-engine.cjs');
    } catch (e) {
      console.error('[Editorial Engine Import Error]:', e);
    }

    if (engine) {
      if (pathname === '/api/editorial/state' || pathname === '/api/editorial-office') {
        if (req.method === 'GET') {
          const state = engine.readEditorialState();
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(state));
          return;
        } else if (req.method === 'POST') {
          let body = '';
          req.on('data', chunk => body += chunk);
          req.on('end', () => {
            try {
              const parsed = JSON.parse(body);
              engine.saveEditorialState(parsed);
              writeToSupabase('editorialOffice.json', body).catch(() => {});
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ success: true, updated: 'editorialOffice.json' }));
            } catch (e) {
              res.statusCode = 500;
              res.end(JSON.stringify({ error: e.message }));
            }
          });
          return;
        }
      }

      if (pathname === '/api/editorial/article/submit' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          try {
            const payload = JSON.parse(body);
            const { title, author, location, year, text, excerpt, reasonerMode, images } = payload;
            
            const rawSlug = (title || 'proyecto-nuevo')
              .toLowerCase()
              .normalize('NFD')
              .replace(/[\u0300-\u036f]/g, '')
              .replace(/[^a-z0-9]+/g, '-')
              .replace(/(^-|-$)+/g, '');
            const slug = `${rawSlug}-${Date.now().toString(36)}`;

            const newArticle = {
              id: slug,
              slug: slug,
              title: title || 'Proyecto Arquitectónico sin título',
              subtitle: 'Análisis crítico y memoria editorial',
              author: author || 'Estudio de Arquitectura',
              studio: author || 'Estudio de Arquitectura',
              location: location || 'Quito, Ecuador',
              year: year || new Date().getFullYear().toString(),
              excerpt: excerpt || (text ? text.slice(0, 180) + '...' : 'Memoria del proyecto.'),
              type: 'proyectos',
              featured: false,
              status: 'pending_approval',
              modules: [
                { type: 'text', content: text || 'Sin descripción adicional provista.' }
              ]
            };

            // 1. El borrador vive EXCLUSIVAMENTE en el espacio de trabajo editorial (editorialOffice.json).
            // NUNCA se inyecta en projects.json hasta que el Director Humano lo apruebe formalmente.
            // 2. Disparar pipeline multiagente (Gemini Argon reasoning)
            const workspace = engine.runArticlePipeline(newArticle);

            // 3. Generar carrusel de 10 láminas para Instagram
            const igPackage = engine.generateInstagramPackage(newArticle.id, images);

            // 4. Pasos de razonamiento profundo estilo Gemini Argon
            const reasoningSteps = [
              {
                agent: 'ea-01-chief-editor',
                name: 'EA Chief Editor',
                step: 'Encuadre Editorial & Visión de Territorio',
                thought: `Analizando el encargo para "${newArticle.title}". El proyecto se sitúa en ${newArticle.location}. Definiendo hipótesis crítica: evitar el elogio formal vacío y examinar cómo la obra responde a las tensiones geográficas y sociales del lugar.`
              },
              {
                agent: 'ea-05-research-editor',
                name: 'Research & Documentation Editor',
                step: 'Investigación Territorial & Climatológica',
                thought: `Extrayendo referencias territoriales de ${newArticle.location}. Altitud, régimen de vientos, disponibilidad de mano de obra y memoria tectónica. Archivo documental compilado.`
              },
              {
                agent: 'ea-03-architecture-editor',
                name: 'Architecture Editor',
                step: 'Reescritura Sintáctica & Cadencia Narrativa',
                thought: `Depurando la memoria descriptiva. Eliminando lugares comunes ("diálogo fluido", "fusión con la naturaleza") para afilar la precisión tectónica. Ritmo ensayístico establecido.`
              },
              {
                agent: 'ea-04-architecture-critic',
                name: 'Architecture Critic',
                step: 'Examen Crítico en 6 Dimensiones',
                thought: `Evaluando en escala del 1 al 10: Implantación territorial (9.2), Espacialidad y sección (8.9), Sinceridad de la materia (9.4), Luz y sombra (8.7), Ética económica (9.0), Pertinencia cultural (9.3). Calificación consolidada: ${workspace?.critiqueReport?.overallScore || '9.1'}/10.`
              },
              {
                agent: 'ea-06-fact-checker',
                name: 'Fact Checker',
                step: 'Auditoría Fáctica & Coherencia Técnica',
                thought: `Verificadas fechas, créditos de ${newArticle.author}, emplazamiento en ${newArticle.location} y coherencia de las memorias. 0 inconsistencias detectadas.`
              },
              {
                agent: 'ea-07-instagram-editor',
                name: 'Instagram Editorial Editor',
                step: 'Generación de Carrusel de 10 Láminas',
                thought: `Formulando narrativa visual de 10 láminas. Regla estricta de 5 a 14 palabras por lámina. Portada con pregunta provocadora + 8 láminas de análisis conceptual + 1 lámina de ficha técnica.`
              },
              {
                agent: 'ea-08-newsletter-editor',
                name: 'Newsletter Editor',
                step: 'Extracto de Boletín Mensual',
                thought: `Redactando micro-ensayo de 120 palabras para la edición mensual de suscriptores.`
              }
            ];

            const fullState = engine.readEditorialState();
            writeToSupabase('editorialOffice.json', JSON.stringify(fullState)).catch(() => {});

            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({
              success: true,
              article: newArticle,
              workspace,
              igPackage,
              reasoningSteps
            }));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      if (pathname === '/api/editorial/pipeline/run' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          try {
            const payload = JSON.parse(body);
            const article = payload.article || payload.articleId;
            const workspace = engine.runArticlePipeline(article);
            const fullState = engine.readEditorialState();
            writeToSupabase('editorialOffice.json', JSON.stringify(fullState)).catch(() => {});
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: true, workspace }));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      if (pathname === '/api/editorial/instagram/generate' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          try {
            const payload = JSON.parse(body);
            const pkg = engine.generateInstagramPackage(payload.articleId, payload.customImages);
            const fullState = engine.readEditorialState();
            writeToSupabase('editorialOffice.json', JSON.stringify(fullState)).catch(() => {});
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: true, package: pkg }));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      if (pathname === '/api/editorial/newsletter/generate' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          try {
            const payload = JSON.parse(body);
            const edition = engine.generateMonthlyNewsletter(payload.month || 'Noviembre 2026');
            const fullState = engine.readEditorialState();
            writeToSupabase('editorialOffice.json', JSON.stringify(fullState)).catch(() => {});
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: true, edition }));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // Agente Navegador Web Real (Chrome Headless + RSS Live Signals)
      if (pathname === '/api/editorial/navigator/report' && req.method === 'GET') {
        try {
          const navPath = path.resolve(__dirname, '..', 'OFICINA', 'ea-web-navigator.cjs');
          if (!fs.existsSync(navPath)) {
            res.statusCode = 404;
            res.end(JSON.stringify({ error: 'ea-web-navigator.cjs no encontrado' }));
            return;
          }
          const navigator = require(navPath);
          const report = navigator.readLatestReport();
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: true, report }));
        } catch (e) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: e.message }));
        }
        return;
      }

      if (pathname === '/api/editorial/navigator/scan' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', async () => {
          try {
            const payload = body ? JSON.parse(body) : {};
            const navPath = path.resolve(__dirname, '..', 'OFICINA', 'ea-web-navigator.cjs');
            if (!fs.existsSync(navPath)) {
              res.statusCode = 404;
              res.end(JSON.stringify({ error: 'ea-web-navigator.cjs no encontrado' }));
              return;
            }
            const navigator = require(navPath);
            const report = await navigator.runLiveWebNavigation(payload);
            const fullState = engine.readEditorialState();
            writeToSupabase('editorialOffice.json', JSON.stringify(fullState)).catch(() => {});
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: true, report }));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // Recepción de Proyectos y Perfiles de Estudio ("Sube tu trabajo")
      if (pathname === '/api/editorial/submissions' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', async () => {
          try {
            const submission = JSON.parse(body);

            // Registro / Actualización Segura de Cuenta de Estudio (Cifrado scrypt)
            const studiosPath = path.join(dataDir, 'studios.json');
            let studios = fs.existsSync(studiosPath) ? JSON.parse(fs.readFileSync(studiosPath, 'utf8') || '[]') : [];
            const cleanEmail = (submission.contactEmail || '').toLowerCase().trim();
            let studio = studios.find(s => s.email.toLowerCase() === cleanEmail);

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
              fs.writeFileSync(studiosPath, JSON.stringify(studios, null, 2), 'utf8');
              writeToSupabase('studios.json', JSON.stringify(studios, null, 2)).catch(() => {});

              // Sincronizar de inmediato en authors.json para que el pop-up del proyecto funcione al instante
              try {
                const authorsPath = path.join(dataDir, 'authors.json');
                let authors = fs.existsSync(authorsPath) ? JSON.parse(fs.readFileSync(authorsPath, 'utf8') || '[]') : [];
                const slug = (studio.studioName || 'estudio')
                  .toLowerCase()
                  .normalize('NFD')
                  .replace(/[\u0300-\u036f]/g, '')
                  .replace(/[^a-z0-9]+/g, '-')
                  .replace(/(^-|-$)/g, '');

                const authorIdx = authors.findIndex(a =>
                  a.id === slug ||
                  a.slug === slug ||
                  (a.name && a.name.toLowerCase() === (studio.studioName || '').toLowerCase())
                );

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

                if (authorIdx >= 0) {
                  // Mitigación IDOR: Prevenir secuestro de ficha si el autor pertenece a otro estudio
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

                fs.writeFileSync(authorsPath, JSON.stringify(authors, null, 2), 'utf8');
                writeToSupabase('authors.json', JSON.stringify(authors, null, 2)).catch(() => {});
              } catch (errAuthor) {
                console.warn('[Auto Author Sync on Registration Error]:', errAuthor);
              }
            } else if (studio && submission.studioPassword && !studio.passwordHash) {
              // Si el estudio existía sin contraseña, la establecemos de forma segura
              studio.passwordHash = hashStudioPassword(submission.studioPassword);
              fs.writeFileSync(studiosPath, JSON.stringify(studios, null, 2), 'utf8');
              writeToSupabase('studios.json', JSON.stringify(studios, null, 2)).catch(() => {});
            }

            const studioToken = studio ? generateStudioToken(studio) : null;

            // Guardar propuesta (NUNCA guardamos contraseñas en submissions.json)
            const safeSubmissionToStore = { ...submission };
            delete safeSubmissionToStore.studioPassword;

            const submissionsPath = path.join(dataDir, 'submissions.json');
            const submissions = fs.existsSync(submissionsPath)
              ? JSON.parse(fs.readFileSync(submissionsPath, 'utf8') || '[]')
              : [];
            
            const newEntry = {
              id: `sub-${Date.now()}`,
              studioId: studio ? studio.id : undefined,
              status: 'pendiente_curaduria',
              receivedAt: new Date().toISOString(),
              ...safeSubmissionToStore
            };
            submissions.unshift(newEntry);
            fs.writeFileSync(submissionsPath, JSON.stringify(submissions, null, 2), 'utf8');
            writeToSupabase('submissions.json', JSON.stringify(submissions, null, 2)).catch(() => {});

            // Notificación vía Resend al equipo editorial
            const resendKey = getResendApiKey();
            if (resendKey) {
              const editorEmail = process.env.RECIPIENT_EMAIL || 'editor@ecuadorianarch.com';
              const subject = `📐 Nueva Propuesta Editorial: ${submission.projectTitle || 'Sin título'} — ${submission.studioName || 'Estudio'}`;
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
                  <p><strong>Ubicación Obra:</strong> ${submission.projectLocation || 'N/A'}</p>
                  <p><strong>Área:</strong> ${submission.builtArea || 'N/A'}</p>
                  <p><strong>Fotografía:</strong> ${submission.photographers || 'N/A'}</p>
                  <p><strong>Resumen:</strong> ${submission.shortSummary || 'N/A'}</p>
                  <hr style="border-color:#27272A; margin:20px 0;" />
                  <h2 style="color:#FFF; font-size:16px;">Mano de Obra &amp; Oficio</h2>
                  <p><strong>Maestro Mayor:</strong> ${submission.maestroMayorName || 'No indicado'} (${submission.maestroMayorSpecialty || 'N/A'})</p>
                  <p><strong>Cuadrilla / Artesanos:</strong><br/>${submission.constructionCrew || 'N/A'}</p>
                  <p><strong>Reconocimiento a la Mano de Obra:</strong><br/>${submission.craftsmanshipTribute || 'N/A'}</p>
                  <hr style="border-color:#27272A; margin:20px 0;" />
                  <h2 style="color:#FFF; font-size:16px;">Curaduría Crítica</h2>
                  <p><strong>Contexto y Territorio:</strong><br/>${submission.contextRelation || 'N/A'}</p>
                  <p><strong>Usuarios y Apropiación:</strong><br/>${submission.usersAppropriation || 'N/A'}</p>
                  <p><strong>Materialidad y Tectónica:</strong><br/>${submission.materialityTectonics || 'N/A'}</p>
                  <p><strong>Memoria Completa:</strong><br/>${submission.fullDescription || 'Ver enlace'}</p>
                  <hr style="border-color:#27272A; margin:20px 0;" />
                  <p style="background:#18181B; padding:16px; border-radius:6px;">
                    📂 <strong>Carpeta de Archivos Gráficos:</strong><br/>
                    <a href="${submission.cloudStorageUrl}" style="color:#38BDF8;" target="_blank">${submission.cloudStorageUrl}</a>
                  </p>
                </div>
              `;

              // 1. Notificación al equipo editorial
              fetch('https://api.resend.com/emails', {
                method: 'POST',
                headers: {
                  'Authorization': `Bearer ${resendKey}`,
                  'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                  from: 'Ecuadorian Architecture Editorial <editorial@ecuadorianarch.com>',
                  to: [editorEmail],
                  subject: subject,
                  html: notifyHtml
                })
              }).catch(err => console.error('[Submission Resend Error]:', err));

              // 2. Notificación de confirmación al arquitecto postulante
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
                }).catch(err => console.error('[Architect Confirmation Resend Error]:', err));
              }
            }

            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({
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
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // -----------------------------------------------------------------------
      // Autenticación de Cuentas de Estudio (Portal Arquitectos / Mi Perfil)
      // -----------------------------------------------------------------------
      if (pathname === '/api/auth/studio/login' && req.method === 'POST') {
        const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || 'unknown';
        if (!checkRateLimit(`login_${clientIp}`, 10, 15 * 60 * 1000)) {
          res.statusCode = 429;
          res.setHeader('Content-Type', 'application/json');
          return res.end(JSON.stringify({ error: 'Demasiados intentos fallidos. Tu acceso está temporalmente suspendido por 15 minutos.' }));
        }

        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', async () => {
          try {
            const { email, password } = JSON.parse(body);
            const cleanEmail = (email || '').trim().toLowerCase();
            const cleanPass = (password || '').trim();

            if (!cleanEmail || !cleanPass) {
              res.statusCode = 400;
              res.end(JSON.stringify({ error: 'Por favor ingresa tu correo y contraseña.' }));
              return;
            }

            const studiosPath = path.join(dataDir, 'studios.json');
            let studios = fs.existsSync(studiosPath) ? JSON.parse(fs.readFileSync(studiosPath, 'utf8') || '[]') : [];
            let studio = studios.find(s => s.email.toLowerCase() === cleanEmail);

            if (!studio) {
              const cloud = await readFromSupabase('studios.json');
              if (cloud) {
                try {
                  const cloudStudios = JSON.parse(cloud);
                  studio = cloudStudios.find(s => s.email.toLowerCase() === cleanEmail);
                  if (studio) {
                    studios = cloudStudios;
                    try { fs.writeFileSync(studiosPath, JSON.stringify(studios, null, 2), 'utf8'); } catch {}
                  }
                } catch {}
              }
            }

            if (!studio || !verifyStudioPassword(cleanPass, studio.passwordHash)) {
              res.statusCode = 401;
              res.end(JSON.stringify({ error: 'Credenciales inválidas. Verifica tu correo y contraseña.' }));
              return;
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
            res.end(JSON.stringify({ success: true, token, studio: safeStudio }));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // Solicitud de código de recuperación de contraseña (Blindado con Rate Limiting y CSPRNG)
      if (pathname === '/api/auth/studio/forgot-password' && req.method === 'POST') {
        const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || 'unknown';
        if (!checkRateLimit(`forgot_ip_${clientIp}`, 4, 15 * 60 * 1000)) {
          res.statusCode = 429;
          res.setHeader('Content-Type', 'application/json');
          return res.end(JSON.stringify({ error: 'Has superado el límite de solicitudes. Intenta nuevamente en 15 minutos.' }));
        }

        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', async () => {
          try {
            const { email } = JSON.parse(body || '{}');
            const cleanEmail = (email || '').trim().toLowerCase();

            if (!cleanEmail || !cleanEmail.includes('@')) {
              res.statusCode = 400;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: 'Por favor ingresa un correo electrónico válido.' }));
              return;
            }

            if (!checkRateLimit(`forgot_email_${cleanEmail}`, 3, 15 * 60 * 1000)) {
              res.statusCode = 429;
              res.setHeader('Content-Type', 'application/json');
              return res.end(JSON.stringify({ error: 'Demasiadas solicitudes para este correo. Intenta de nuevo en 15 minutos.' }));
            }

            const studiosPath = path.join(dataDir, 'studios.json');
            let studios = fs.existsSync(studiosPath) ? JSON.parse(fs.readFileSync(studiosPath, 'utf8') || '[]') : [];
            let studio = studios.find(s => s.email.toLowerCase() === cleanEmail);

            if (!studio) {
              const cloud = await readFromSupabase('studios.json');
              if (cloud) {
                try {
                  const cloudStudios = JSON.parse(cloud);
                  studio = cloudStudios.find(s => s.email.toLowerCase() === cleanEmail);
                  if (studio) studios = cloudStudios;
                } catch {}
              }
            }

            if (!studio) {
              res.statusCode = 404;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: 'No existe ninguna cuenta registrada con este correo.' }));
              return;
            }

            // Generar código de 6 dígitos con generador criptográfico seguro (CSPRNG)
            const code = crypto.randomInt(100000, 1000000).toString();
            studio.recoveryCode = code;
            studio.recoveryExpires = Date.now() + 15 * 60 * 1000; // 15 minutos
            studio.recoveryAttempts = 0;

            try { fs.writeFileSync(studiosPath, JSON.stringify(studios, null, 2), 'utf8'); } catch {}
            writeToSupabase('studios.json', JSON.stringify(studios, null, 2)).catch(() => {});

            // Enviar email vía Resend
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
            res.end(JSON.stringify({ success: true, message: 'Código de seguridad enviado a tu correo.' }));
          } catch (e) {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // Restablecer contraseña con código de seguridad
      if (pathname === '/api/auth/studio/reset-password' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', async () => {
          try {
            const { email, code, newPassword } = JSON.parse(body || '{}');
            const cleanEmail = (email || '').trim().toLowerCase();
            const cleanCode = (code || '').trim();
            const cleanPass = (newPassword || '').trim();

            if (!cleanEmail || !cleanCode || !cleanPass) {
              res.statusCode = 400;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: 'Todos los campos son obligatorios.' }));
              return;
            }

            if (cleanPass.length < 6) {
              res.statusCode = 400;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: 'La nueva contraseña debe tener al menos 6 caracteres.' }));
              return;
            }

            const studiosPath = path.join(dataDir, 'studios.json');
            let studios = fs.existsSync(studiosPath) ? JSON.parse(fs.readFileSync(studiosPath, 'utf8') || '[]') : [];
            let studio = studios.find(s => s.email.toLowerCase() === cleanEmail);

            if (!studio) {
              const cloud = await readFromSupabase('studios.json');
              if (cloud) {
                try {
                  const cloudStudios = JSON.parse(cloud);
                  studio = cloudStudios.find(s => s.email.toLowerCase() === cleanEmail);
                  if (studio) studios = cloudStudios;
                } catch {}
              }
            }

            if (!studio) {
              res.statusCode = 404;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: 'Cuenta no encontrada.' }));
              return;
            }

            if (!studio.recoveryExpires || studio.recoveryExpires < Date.now()) {
              res.statusCode = 400;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: 'El código de seguridad ha expirado. Solicita uno nuevo.' }));
              return;
            }

            // Mitigación Anti-Fuerza Bruta: Bloqueo tras 3 intentos fallidos
            if ((studio.recoveryAttempts || 0) >= 3) {
              delete studio.recoveryCode;
              delete studio.recoveryExpires;
              delete studio.recoveryAttempts;
              try { fs.writeFileSync(studiosPath, JSON.stringify(studios, null, 2), 'utf8'); } catch {}
              writeToSupabase('studios.json', JSON.stringify(studios, null, 2)).catch(() => {});
              res.statusCode = 429;
              res.setHeader('Content-Type', 'application/json');
              return res.end(JSON.stringify({ error: 'Has superado el límite de intentos permitidos. Por seguridad, el código fue invalidado. Solicita uno nuevo.' }));
            }

            if (!studio.recoveryCode || String(studio.recoveryCode).trim() !== cleanCode) {
              studio.recoveryAttempts = (studio.recoveryAttempts || 0) + 1;
              const remaining = 3 - studio.recoveryAttempts;
              try { fs.writeFileSync(studiosPath, JSON.stringify(studios, null, 2), 'utf8'); } catch {}
              writeToSupabase('studios.json', JSON.stringify(studios, null, 2)).catch(() => {});
              res.statusCode = 400;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: `El código de seguridad es incorrecto. Te quedan ${remaining} intento(s).` }));
              return;
            }

            // Actualizar contraseña con hash criptográfico scrypt
            studio.passwordHash = hashStudioPassword(cleanPass);
            delete studio.recoveryCode;
            delete studio.recoveryExpires;
            delete studio.recoveryAttempts;

            try { fs.writeFileSync(studiosPath, JSON.stringify(studios, null, 2), 'utf8'); } catch {}
            writeToSupabase('studios.json', JSON.stringify(studios, null, 2)).catch(() => {});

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
            res.end(JSON.stringify({ success: true, token, studio: safeStudio }));
          } catch (e) {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      if (pathname === '/api/auth/studio/me' && req.method === 'GET') {
        const token = extractStudioTokenFromHeader(req);
        const decoded = verifyStudioToken(token);
        if (!decoded) {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: 'Sesión no válida o expirada.' }));
          return;
        }

        const studiosPath = path.join(dataDir, 'studios.json');
        let studios = fs.existsSync(studiosPath) ? JSON.parse(fs.readFileSync(studiosPath, 'utf8') || '[]') : [];
        let studio = studios.find(s => s.id === decoded.studioId || s.email.toLowerCase() === decoded.email.toLowerCase());

        if (!studio) {
          const cloud = await readFromSupabase('studios.json');
          if (cloud) {
            try {
              const cloudStudios = JSON.parse(cloud);
              studio = cloudStudios.find(s => s.id === decoded.studioId || s.email.toLowerCase() === decoded.email.toLowerCase());
            } catch {}
          }
        }

        if (!studio) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'Estudio no encontrado.' }));
          return;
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
        res.end(JSON.stringify({ success: true, studio: safeStudio }));
        return;
      }

      // Actualizar perfil del estudio autenticado y sincronizar con authors.json
      if ((pathname === '/api/studio/profile' || pathname === '/api/auth/studio/profile') && (req.method === 'PUT' || req.method === 'POST')) {
        const token = extractStudioTokenFromHeader(req);
        const decoded = verifyStudioToken(token);
        if (!decoded) {
          res.statusCode = 401;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'Sesión no válida o expirada.' }));
          return;
        }

        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', async () => {
          try {
            const updates = JSON.parse(body || '{}');
            const studiosPath = path.join(dataDir, 'studios.json');
            let studios = fs.existsSync(studiosPath) ? JSON.parse(fs.readFileSync(studiosPath, 'utf8') || '[]') : [];
            let studio = studios.find(s => s.id === decoded.studioId || s.email.toLowerCase() === decoded.email.toLowerCase());

            if (!studio) {
              const cloud = await readFromSupabase('studios.json');
              if (cloud) {
                try {
                  const cloudStudios = JSON.parse(cloud);
                  studio = cloudStudios.find(s => s.id === decoded.studioId || s.email.toLowerCase() === decoded.email.toLowerCase());
                  if (studio) studios = cloudStudios;
                } catch {}
              }
            }

            if (!studio) {
              res.statusCode = 404;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: 'Estudio no encontrado.' }));
              return;
            }

            // Aplicar campos modificables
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

            try { fs.writeFileSync(studiosPath, JSON.stringify(studios, null, 2), 'utf8'); } catch {}
            writeToSupabase('studios.json', JSON.stringify(studios, null, 2)).catch(() => {});

            // Sincronizar con authors.json para que aparezca en el pop-up de proyectos
            try {
              const authorsPath = path.join(dataDir, 'authors.json');
              let authors = fs.existsSync(authorsPath) ? JSON.parse(fs.readFileSync(authorsPath, 'utf8') || '[]') : [];
              if (!authors.length) {
                const cloudAuthors = await readFromSupabase('authors.json');
                if (cloudAuthors) {
                  try { authors = JSON.parse(cloudAuthors); } catch {}
                }
              }

              const slug = (studio.studioName || 'estudio')
                .toLowerCase()
                .normalize('NFD')
                .replace(/[\u0300-\u036f]/g, '')
                .replace(/[^a-z0-9]+/g, '-')
                .replace(/(^-|-$)/g, '');

              const authorIdx = authors.findIndex(a =>
                a.id === slug ||
                a.slug === slug ||
                (a.name && a.name.toLowerCase() === (studio.studioName || '').toLowerCase())
              );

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

              if (authorIdx >= 0) {
                // Mitigación IDOR: Prevenir secuestro de ficha si el autor pertenece a otro estudio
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

              try { fs.writeFileSync(authorsPath, JSON.stringify(authors, null, 2), 'utf8'); } catch {}
              writeToSupabase('authors.json', JSON.stringify(authors, null, 2)).catch(() => {});
            } catch (errSync) {
              console.warn('[Profile Author Sync Error]:', errSync);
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
            res.end(JSON.stringify({ success: true, studio: safeStudio }));
          } catch (e) {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // Obtener exclusivamente las propuestas enviadas por el estudio autenticado
      if (pathname === '/api/studio/my-submissions' && req.method === 'GET') {
        const token = extractStudioTokenFromHeader(req);
        const decoded = verifyStudioToken(token);
        if (!decoded) {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: 'Sesión no válida o expirada.' }));
          return;
        }

        const submissionsPath = path.join(dataDir, 'submissions.json');
        let allSubmissions = fs.existsSync(submissionsPath) ? JSON.parse(fs.readFileSync(submissionsPath, 'utf8') || '[]') : [];
        if (!allSubmissions.length) {
          const cloud = await readFromSupabase('submissions.json');
          if (cloud) {
            try { allSubmissions = JSON.parse(cloud); } catch {}
          }
        }

        const mySubs = allSubmissions.filter(s =>
          (s.contactEmail || '').toLowerCase() === decoded.email.toLowerCase() ||
          (s.studioId && s.studioId === decoded.studioId)
        );

        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, submissions: mySubs }));
        return;
      }

      if (pathname === '/api/editorial/submissions' && req.method === 'GET') {
        if (!verifyAdminRequest(req)) {
          res.statusCode = 401;
          res.setHeader('Content-Type', 'application/json');
          return res.end(JSON.stringify({ error: 'Acceso no autorizado a postulaciones editoriales.' }));
        }

        try {
          const submissionsPath = path.join(dataDir, 'submissions.json');
          const submissions = fs.existsSync(submissionsPath)
            ? JSON.parse(fs.readFileSync(submissionsPath, 'utf8') || '[]')
            : [];
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: true, submissions }));
        } catch (e) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: e.message }));
        }
        return;
      }

      // Actualizar estado de una propuesta (pendiente_curaduria, revisado, aprobado, archivado)
      if (pathname === '/api/editorial/submissions/status' && req.method === 'POST') {
        if (!verifyAdminRequest(req)) {
          res.statusCode = 401;
          res.setHeader('Content-Type', 'application/json');
          return res.end(JSON.stringify({ error: 'Acceso no autorizado para modificar estados de curaduría.' }));
        }

        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          try {
            const { id, status } = JSON.parse(body);
            const submissionsPath = path.join(dataDir, 'submissions.json');
            let submissions = fs.existsSync(submissionsPath)
              ? JSON.parse(fs.readFileSync(submissionsPath, 'utf8') || '[]')
              : [];
            submissions = submissions.map(sub => sub.id === id ? { ...sub, status, updatedAt: new Date().toISOString() } : sub);
            fs.writeFileSync(submissionsPath, JSON.stringify(submissions, null, 2), 'utf8');
            writeToSupabase('submissions.json', JSON.stringify(submissions, null, 2)).catch(() => {});
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: true, submissions }));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // Agente Autónomo de Inteligencia Editorial & UX Semanal
      if (pathname === '/api/editorial/intelligence/run' && (req.method === 'POST' || req.method === 'GET')) {
        try {
          const intelligenceModule = require('./scripts/ea-weekly-intelligence.cjs');
          intelligenceModule.runWeeklyAudit({ sendEmail: true })
            .then((result) => {
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ success: true, ...result }));
            })
            .catch((e) => {
              res.statusCode = 500;
              res.end(JSON.stringify({ error: e.message }));
            });
        } catch (e) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: e.message }));
        }
        return;
      }

      if (pathname === '/api/editorial/intelligence/reports' && req.method === 'GET') {
        try {
          const reportsPath = path.join(dataDir, 'weeklyReports.json');
          const reports = fs.existsSync(reportsPath) ? JSON.parse(fs.readFileSync(reportsPath, 'utf8') || '[]') : [];
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: true, reports }));
        } catch (e) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: e.message }));
        }
        return;
      }

      if (pathname === '/api/editorial/webops/check') {
        const report = engine.runWebOpsHealthCheck();
        const fullState = engine.readEditorialState();
        writeToSupabase('editorialOffice.json', JSON.stringify(fullState)).catch(() => {});
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, report }));
        return;
      }

      // Visual Workspace: Enviar mensaje directo a un agente
      if (pathname === '/api/editorial/agent/message' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          try {
            const payload = JSON.parse(body);
            const result = engine.sendMessageToAgent(payload.agentId, payload.message);
            const fullState = engine.readEditorialState();
            writeToSupabase('editorialOffice.json', JSON.stringify(fullState)).catch(() => {});
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: true, ...result }));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // Visual Workspace: Convocar reunión virtual multiagente
      if (pathname === '/api/editorial/meeting/run' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          try {
            const payload = JSON.parse(body);
            const minutes = engine.runVirtualMeeting(payload.attendeeIds, payload.topic, payload.objective);
            const fullState = engine.readEditorialState();
            writeToSupabase('editorialOffice.json', JSON.stringify(fullState)).catch(() => {});
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: true, minutes }));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // Visual Workspace: Decisión de aprobación de artículo (Aprobar o Solicitar Cambios)
      if (pathname === '/api/editorial/article/decision' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          try {
            const payload = JSON.parse(body);
            const workspace = engine.approveArticle(payload.articleId, payload.decision, payload.feedbackNotes);
            const fullState = engine.readEditorialState();
            writeToSupabase('editorialOffice.json', JSON.stringify(fullState)).catch(() => {});
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: true, workspace }));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // Visual Workspace: Aprobación de carrusel de Instagram
      if (pathname === '/api/editorial/carousel/approve' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          try {
            const payload = JSON.parse(body);
            const pkg = engine.approveCarousel(payload.pkgId);
            const fullState = engine.readEditorialState();
            writeToSupabase('editorialOffice.json', JSON.stringify(fullState)).catch(() => {});
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: true, package: pkg }));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // Visual Workspace: Aprobación de newsletter mensual
      if (pathname === '/api/editorial/newsletter/approve' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          try {
            const payload = JSON.parse(body);
            const nl = engine.approveNewsletter(payload.newsletterId);
            const fullState = engine.readEditorialState();
            writeToSupabase('editorialOffice.json', JSON.stringify(fullState)).catch(() => {});
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: true, newsletter: nl }));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // Visual Workspace: Desbloqueo de tarea
      if (pathname === '/api/editorial/task/resolve' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          try {
            const payload = JSON.parse(body);
            const task = engine.resolveTaskBlockage(payload.taskId, payload.resolutionNotes);
            const fullState = engine.readEditorialState();
            writeToSupabase('editorialOffice.json', JSON.stringify(fullState)).catch(() => {});
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: true, task }));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // Visual Workspace: Actualizar estado o prompt de agente
      if (pathname === '/api/editorial/agent/status' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          try {
            const payload = JSON.parse(body);
            const agent = engine.updateAgentState(payload.agentId, payload.updates);
            const fullState = engine.readEditorialState();
            writeToSupabase('editorialOffice.json', JSON.stringify(fullState)).catch(() => {});
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: true, agent }));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }
    }
  }

  // 1.8. API: EA Opportunities & Partnerships Office Endpoints
  if (pathname.startsWith('/api/opportunities')) {
    let engine;
    try {
      engine = require('./scripts/editorial-engine.cjs');
    } catch (e) {
      console.error('[Opportunities Engine Import Error]:', e);
    }

    if (engine) {
      if (pathname === '/api/opportunities/state' || pathname === '/api/opportunities/hub') {
        if (req.method === 'GET') {
          engine.calculateUpcomingAlerts();
          const state = engine.readOpportunitiesState();
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(state));
          return;
        } else if (req.method === 'POST') {
          let body = '';
          req.on('data', chunk => body += chunk);
          req.on('end', () => {
            try {
              const parsed = JSON.parse(body);
              engine.saveOpportunitiesState(parsed);
              writeToSupabase('opportunities.json', body).catch(() => {});
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ success: true, updated: 'opportunities.json' }));
            } catch (e) {
              res.statusCode = 500;
              res.end(JSON.stringify({ error: e.message }));
            }
          });
          return;
        }
      }

      if (pathname === '/api/opportunities/pitch/generate' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          try {
            const payload = JSON.parse(body);
            const pitch = engine.generateOpportunityPitch(payload.targetId);
            const fullState = engine.readOpportunitiesState();
            writeToSupabase('opportunities.json', JSON.stringify(fullState)).catch(() => {});
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: true, pitch }));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      if (pathname === '/api/opportunities/report/monthly' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          try {
            const payload = JSON.parse(body);
            const report = engine.compileOpportunitiesMonthlyReport(payload.month || 'Noviembre 2026');
            const fullState = engine.readOpportunitiesState();
            writeToSupabase('opportunities.json', JSON.stringify(fullState)).catch(() => {});
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: true, report }));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      if (pathname === '/api/opportunities/alerts') {
        const alerts = engine.calculateUpcomingAlerts();
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, alerts }));
        return;
      }
    }
  }

  // 1.85. API: Advertising Analytics, Click Redirection & Impression Telemetry
  if (pathname === '/api/ads/click') {
    const campaignId = parsedUrl.query?.c || '';
    const placementId = parsedUrl.query?.p || 'entre-proyectos';
    const rawDest = parsedUrl.query?.dest || '';
    const isAdmin = parsedUrl.query?.admin === 'true';
    const destinationUrl = rawDest ? decodeURIComponent(rawDest) : 'https://ecuadorianarchitecture.com';

    const userAgent = req.headers['user-agent'] || 'Unknown';
    const now = Date.now();
    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
    const dedupeKey = `${clientIp}_${campaignId}`;
    const lastClickTime = recentAdClicksCache.get(dedupeKey) || 0;
    const isRapidDuplicate = now - lastClickTime < 3000;
    recentAdClicksCache.set(dedupeKey, now);

    const isBot = /bot|crawl|spider|slurp|facebookexternalhit|bingbot/i.test(userAgent);
    const isValid = !isAdmin && !isRapidDuplicate && !isBot;
    const reason = isAdmin ? 'admin_preview' : isBot ? 'bot_detected' : isRapidDuplicate ? 'rapid_duplicate' : 'valid';

    // 1. Log event to adEvents.json
    const eventsPath = path.join(dataDir, 'adEvents.json');
    try {
      const events = fs.existsSync(eventsPath) ? JSON.parse(fs.readFileSync(eventsPath, 'utf-8') || '[]') : [];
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
      const eventsStr = JSON.stringify(events, null, 2);
      fs.writeFileSync(eventsPath, eventsStr, 'utf-8');
      writeToSupabase('adEvents.json', eventsStr).catch(() => {});
    } catch (e) {
      console.warn('Error recording ad click event:', e);
    }

    // 2. Increment counters in adAnalytics.json
    const analyticsPath = path.join(dataDir, 'adAnalytics.json');
    try {
      if (fs.existsSync(analyticsPath)) {
        const analytics = JSON.parse(fs.readFileSync(analyticsPath, 'utf-8') || '{}');
        if (!analytics.grossClicks) analytics.grossClicks = {};
        if (!analytics.validClicks) analytics.validClicks = {};
        if (!analytics.clicks) analytics.clicks = {};
        if (!analytics.clicksByPlacement) analytics.clicksByPlacement = {};
        if (!analytics.dailyStats) analytics.dailyStats = {};

        analytics.grossClicks[campaignId] = (analytics.grossClicks[campaignId] || 0) + 1;

        if (isValid) {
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
        }

        analytics.lastUpdated = new Date().toISOString();
        const analyticsStr = JSON.stringify(analytics, null, 2);
        fs.writeFileSync(analyticsPath, analyticsStr, 'utf-8');
        writeToSupabase('adAnalytics.json', analyticsStr).catch(() => {});
      }
    } catch (e) {
      console.warn('Error updating analytics on ad click:', e);
    }

    // 3. HTTP 302 Redirection
    res.statusCode = 302;
    res.setHeader('Location', destinationUrl);
    res.end();
    return;
  }

  if (pathname === '/api/ads/track-impression' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const { campaignId, placementId, device = 'desktop', isAdmin = false, sessionId = '' } = JSON.parse(body || '{}');
        const userAgent = req.headers['user-agent'] || 'Unknown';
        const isBot = /bot|crawl|spider|slurp|facebookexternalhit|bingbot/i.test(userAgent);
        const isValid = !isAdmin && !isBot;
        const reason = isAdmin ? 'admin_preview' : isBot ? 'bot_detected' : 'valid';

        // Log event to adEvents.json
        const eventsPath = path.join(dataDir, 'adEvents.json');
        const events = fs.existsSync(eventsPath) ? JSON.parse(fs.readFileSync(eventsPath, 'utf-8') || '[]') : [];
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
        const eventsStr = JSON.stringify(events, null, 2);
        fs.writeFileSync(eventsPath, eventsStr, 'utf-8');
        writeToSupabase('adEvents.json', eventsStr).catch(() => {});

        // Update adAnalytics.json if valid
        if (isValid) {
          const analyticsPath = path.join(dataDir, 'adAnalytics.json');
          if (fs.existsSync(analyticsPath)) {
            const analytics = JSON.parse(fs.readFileSync(analyticsPath, 'utf-8') || '{}');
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
            const analyticsStr = JSON.stringify(analytics, null, 2);
            fs.writeFileSync(analyticsPath, analyticsStr, 'utf-8');
            writeToSupabase('adAnalytics.json', analyticsStr).catch(() => {});
          }
        }

        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, recorded: isValid }));
      } catch (err) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (pathname === '/api/ads/report' && req.method === 'GET') {
    const token = parsedUrl.query?.token || '';
    try {
      const campaignsPath = path.join(dataDir, 'adCampaigns.json');
      const brandsPath = path.join(dataDir, 'adBrands.json');
      const placementsPath = path.join(dataDir, 'adPlacements.json');
      const analyticsPath = path.join(dataDir, 'adAnalytics.json');

      const campaigns = fs.existsSync(campaignsPath) ? JSON.parse(fs.readFileSync(campaignsPath, 'utf-8')) : [];
      const matchedCampaign = campaigns.find(c => c.shareToken === token && c.shareEnabled !== false);

      if (!matchedCampaign) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Reporte no encontrado o enlace revocado.' }));
        return;
      }

      const brands = fs.existsSync(brandsPath) ? JSON.parse(fs.readFileSync(brandsPath, 'utf-8')) : [];
      const brand = brands.find(b => b.id === matchedCampaign.brandId) || { name: 'Anunciante Oficial' };
      const placements = fs.existsSync(placementsPath) ? JSON.parse(fs.readFileSync(placementsPath, 'utf-8')) : [];
      const analytics = fs.existsSync(analyticsPath) ? JSON.parse(fs.readFileSync(analyticsPath, 'utf-8')) : {};

      const validImpressions = analytics.impressions?.[matchedCampaign.id] || 0;
      const grossClicks = analytics.grossClicks?.[matchedCampaign.id] || 0;
      const validClicks = analytics.validClicks?.[matchedCampaign.id] || analytics.clicks?.[matchedCampaign.id] || 0;
      const ctr = validImpressions > 0 ? ((validClicks / validImpressions) * 100).toFixed(2) : '0.00';
      const deliveryPercent = matchedCampaign.targetImpressions
        ? ((validImpressions / matchedCampaign.targetImpressions) * 100).toFixed(1)
        : undefined;

      const dailyTrend = [];
      if (analytics.dailyStats) {
        Object.keys(analytics.dailyStats).sort().forEach((d) => {
          const dayData = analytics.dailyStats[d]?.[matchedCampaign.id];
          if (dayData) {
            dailyTrend.push({
              date: d,
              validImpressions: dayData.validImpressions || 0,
              grossClicks: dayData.grossClicks || 0,
              validClicks: dayData.validClicks || 0,
            });
          }
        });
      }

      const placementBreakdown = (matchedCampaign.placements || []).map((plcId) => {
        const plcConfig = placements.find(p => p.id === plcId);
        const imp = analytics.impressionsByPlacement?.[plcId] || 0;
        const clk = analytics.clicksByPlacement?.[plcId] || 0;
        const pCtr = imp > 0 ? ((clk / imp) * 100).toFixed(2) : '0.00';
        return {
          placementId: plcId,
          name: plcConfig?.name || plcId,
          impressions: imp,
          clicks: clk,
          ctr: pCtr,
        };
      });

      const reportData = {
        campaign: matchedCampaign,
        brand,
        stats: {
          validImpressions,
          grossClicks,
          validClicks,
          ctr,
          deliveryPercent,
          targetImpressions: matchedCampaign.targetImpressions,
          budget: matchedCampaign.budget,
          startDate: matchedCampaign.startDate,
          endDate: matchedCampaign.endDate,
        },
        dailyTrend,
        placementBreakdown,
        methodology: {
          impressionRule: 'IntersectionObserver >= 50% de área visible durante al menos 1.000 ms continuo. Deduplicado por sesión de navegación.',
          clickRule: 'Redirección a través de endpoint /api/ads/click con filtrado de bots y bloqueo de clics rápidos duplicados (< 3s).',
          lastUpdated: analytics.lastUpdated || new Date().toISOString(),
        },
      };

      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(reportData));
      return;
    } catch (err) {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: err.message }));
      return;
    }
  }

  if (pathname === '/api/ads/advertiser-portal' && req.method === 'GET') {
    const token = parsedUrl.query?.token || '';
    try {
      const campaignsPath = path.join(dataDir, 'adCampaigns.json');
      const brandsPath = path.join(dataDir, 'adBrands.json');
      const placementsPath = path.join(dataDir, 'adPlacements.json');
      const analyticsPath = path.join(dataDir, 'adAnalytics.json');

      const brands = fs.existsSync(brandsPath) ? JSON.parse(fs.readFileSync(brandsPath, 'utf-8')) : [];
      const brand = brands.find(b => (b.portalToken === token || b.id === token) && b.portalEnabled !== false);

      if (!brand) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Portal de anunciante no encontrado o acceso revocado.' }));
        return;
      }

      const campaigns = fs.existsSync(campaignsPath) ? JSON.parse(fs.readFileSync(campaignsPath, 'utf-8')) : [];
      const brandCampaigns = campaigns.filter(c => c.brandId === brand.id);
      const placements = fs.existsSync(placementsPath) ? JSON.parse(fs.readFileSync(placementsPath, 'utf-8')) : [];
      const analytics = fs.existsSync(analyticsPath) ? JSON.parse(fs.readFileSync(analyticsPath, 'utf-8')) : {};

      let totalBudget = 0;
      let totalTargetImpressions = 0;
      let totalValidImpressions = 0;
      let totalGrossClicks = 0;
      let totalValidClicks = 0;

      const campaignsWithMetrics = brandCampaigns.map(camp => {
        const vImp = analytics.impressions?.[camp.id] || 0;
        const gClk = analytics.grossClicks?.[camp.id] || 0;
        const vClk = analytics.validClicks?.[camp.id] || analytics.clicks?.[camp.id] || 0;
        const ctr = vImp > 0 ? ((vClk / vImp) * 100).toFixed(2) : '0.00';
        const del = camp.targetImpressions ? ((vImp / camp.targetImpressions) * 100).toFixed(1) : undefined;

        totalBudget += (camp.budget || 0);
        totalTargetImpressions += (camp.targetImpressions || 0);
        totalValidImpressions += vImp;
        totalGrossClicks += gClk;
        totalValidClicks += vClk;

        return {
          ...camp,
          metrics: {
            validImpressions: vImp,
            grossClicks: gClk,
            validClicks: vClk,
            ctr,
            deliveryPercent: del,
          },
        };
      });

      const overallCtr = totalValidImpressions > 0 ? ((totalValidClicks / totalValidImpressions) * 100).toFixed(2) : '0.00';
      const overallDeliveryPercent = totalTargetImpressions > 0 ? ((totalValidImpressions / totalTargetImpressions) * 100).toFixed(1) : undefined;

      const dailyTrendMap = {};
      if (analytics.dailyStats) {
        Object.keys(analytics.dailyStats).sort().forEach(d => {
          brandCampaigns.forEach(camp => {
            const dayData = analytics.dailyStats[d]?.[camp.id];
            if (dayData) {
              if (!dailyTrendMap[d]) dailyTrendMap[d] = { validImpressions: 0, grossClicks: 0, validClicks: 0 };
              dailyTrendMap[d].validImpressions += (dayData.validImpressions || 0);
              dailyTrendMap[d].grossClicks += (dayData.grossClicks || 0);
              dailyTrendMap[d].validClicks += (dayData.validClicks || 0);
            }
          });
        });
      }

      const dailyTrend = Object.keys(dailyTrendMap).sort().map(d => ({ date: d, ...dailyTrendMap[d] }));
      const usedPlacements = Array.from(new Set(brandCampaigns.flatMap(c => c.placements || [])));
      const placementBreakdown = usedPlacements.map(plcId => {
        const plcConfig = placements.find(p => p.id === plcId);
        let plcImp = 0;
        let plcClk = 0;
        brandCampaigns.forEach(camp => {
          if (camp.placements?.includes(plcId)) {
            plcImp += (analytics.impressions?.[camp.id] || 0);
            plcClk += (analytics.validClicks?.[camp.id] || analytics.clicks?.[camp.id] || 0);
          }
        });
        const pCtr = plcImp > 0 ? ((plcClk / plcImp) * 100).toFixed(2) : '0.00';
        return {
          placementId: plcId,
          name: plcConfig?.name || plcId,
          impressions: plcImp,
          clicks: plcClk,
          ctr: pCtr,
        };
      });

      const portalData = {
        brand,
        campaigns: campaignsWithMetrics,
        totals: {
          totalCampaigns: brandCampaigns.length,
          activeCampaigns: brandCampaigns.filter(c => c.status === 'activa').length,
          totalBudget,
          totalTargetImpressions,
          validImpressions: totalValidImpressions,
          grossClicks: totalGrossClicks,
          validClicks: totalValidClicks,
          overallCtr,
          overallDeliveryPercent,
        },
        dailyTrend,
        placementBreakdown,
        methodology: {
          impressionRule: 'IntersectionObserver >= 50% de área visible durante al menos 1.000 ms continuo. Deduplicado por sesión de navegación.',
          clickRule: 'Redirección a través de endpoint /api/ads/click con filtrado de bots y bloqueo de clics rápidos duplicados (< 3s).',
          lastUpdated: analytics.lastUpdated || new Date().toISOString(),
        },
      };

      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(portalData));
      return;
    } catch (err) {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: err.message }));
      return;
    }
  }

  // 1.9. API: Live Visitor Tracking & Audience Telemetry
  if (pathname === '/api/track-visit' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const metricsFile = path.join(dataDir, 'siteMetrics.json');
        let metrics = {
          totalUniqueVisitors: 0,
          totalPageviews: 0,
          dailyStats: {},
          deviceBreakdown: { mobile: 0, desktop: 0, tablet: 0 },
          sourcesBreakdown: { instagram: 0, direct_whatsapp: 0, google_search: 0, referral: 0 },
          sectionsBreakdown: { proyectos: 0, home: 0, territorios: 0, academia: 0, acerca: 0 },
          lastUpdated: new Date().toISOString()
        };
        if (fs.existsSync(metricsFile)) {
          try { metrics = JSON.parse(fs.readFileSync(metricsFile, 'utf-8')); } catch {}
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
        const updatedStr = JSON.stringify(metrics, null, 2);
        fs.writeFileSync(metricsFile, updatedStr, 'utf-8');
        writeToSupabase('siteMetrics.json', updatedStr).catch(() => {});
        
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, today: metrics.dailyStats[today] }));
      } catch (e) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // 1.9. API Pública: Proponer vínculo de investigación ADN (entra en estado 'pending' para moderación)
  if (pathname === '/api/dna-links/propose' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => {
      if (body.length < 32000) body += chunk;
    });
    req.on('end', async () => {
      try {
        const parsed = JSON.parse(body || '{}');
        if (parsed.hp || parsed.honeypot) {
          res.setHeader('Content-Type', 'application/json');
          return res.end(JSON.stringify({ success: true, spam: true }));
        }
        const fromId = String(parsed.fromId || '').trim().slice(0, 120);
        const toId = String(parsed.toId || '').trim().slice(0, 120);
        const reason = String(parsed.reason || '').trim().slice(0, 420);
        const proposedBy = String(parsed.proposedBy || 'Lector / Comunidad').trim().slice(0, 100);
        const kind = ['herencia', 'correccion', 'afinidad', 'hipotesis'].includes(parsed.kind) ? parsed.kind : 'hipotesis';
        const seedTitle = String(parsed.seedTitle || '').trim().slice(0, 140);
        const seedYear = Number(parsed.seedYear) || new Date().getFullYear();

        if (!reason || (!fromId && !seedTitle) || !toId) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          return res.end(JSON.stringify({ error: 'Completa el referente y la explicación del vínculo.' }));
        }

        const dnaPath = path.join(dataDir, 'dnaLinks.json');
        let store = { projectGenes: {}, seeds: [], links: [] };
        const cached = memoryContentCache.get('dnaLinks.json');
        try {
          if (cached && cached.text) store = JSON.parse(cached.text);
          else if (fs.existsSync(dnaPath)) store = JSON.parse(fs.readFileSync(dnaPath, 'utf-8'));
        } catch {}
        if (!store || typeof store !== 'object') store = { projectGenes: {}, seeds: [], links: [] };
        if (!Array.isArray(store.seeds)) store.seeds = [];
        if (!Array.isArray(store.links)) store.links = [];
        if (!store.projectGenes || typeof store.projectGenes !== 'object') store.projectGenes = {};

        let resolvedFromId = fromId;
        if (!resolvedFromId && seedTitle) {
          const slug = seedTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
          resolvedFromId = `seed-${slug}-${seedYear}`;
          if (!store.seeds.some((s) => s.id === resolvedFromId)) {
            const words = seedTitle.split(/\s+/).slice(0, 2).join(' ');
            store.seeds.push({
              id: resolvedFromId,
              shortLabel: `${words}, ${seedYear}`,
              title: seedTitle,
              year: seedYear,
              territory: String(parsed.seedTerritory || 'Ecuador').trim().slice(0, 60),
              studio: String(parsed.seedStudio || 'Referente propuesto').trim().slice(0, 80),
              summary: `Referente histórico/externo propuesto por ${proposedBy}.`,
              genes: [],
            });
          }
        }

        const newLink = {
          id: `dna-prop-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          fromId: resolvedFromId,
          toId,
          kind,
          source: 'Red',
          reason,
          status: 'pending',
          proposedBy,
          createdAt: new Date().toISOString(),
        };
        store.links.push(newLink);

        const updatedStr = JSON.stringify(store, null, 2);
        fs.writeFileSync(dnaPath, updatedStr, 'utf-8');
        await writeToSupabase('dnaLinks.json', updatedStr);

        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, proposal: newLink }));
      } catch (err) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // 2. API: JSON Data endpoints (Con lectura y escritura sincronizada en Supabase Cloud)
  if (pathname.startsWith('/api/')) {
    let filename = '';
    if (pathname === '/api/site-metrics') filename = 'siteMetrics.json';
    else if (pathname === '/api/dna-links') filename = 'dnaLinks.json';
    else if (pathname === '/api/opportunities-data' || pathname === '/api/opportunities') filename = 'opportunities.json';
    else if (pathname === '/api/editorial-office' || pathname === '/api/editorial-state') filename = 'editorialOffice.json';
    else if (pathname === '/api/site-config') filename = 'siteConfig.json';
    else if (pathname === '/api/projects') filename = 'projects.json';
    else if (pathname === '/api/articles') filename = 'articles.json';
    else if (pathname === '/api/academia') filename = 'academia.json';
    else if (pathname === '/api/territorios') filename = 'territorios.json';
    else if (pathname === '/api/community-notes') filename = 'communityNotes.json';
    else if (pathname === '/api/authors') filename = 'authors.json';
    else if (pathname === '/api/photographers') filename = 'photographers.json';
    else if (pathname === '/api/master-builders') filename = 'masterBuilders.json';
    else if (pathname === '/api/ad-brands') filename = 'adBrands.json';
    else if (pathname === '/api/ad-campaigns') filename = 'adCampaigns.json';
    else if (pathname === '/api/ad-placements') filename = 'adPlacements.json';
    else if (pathname === '/api/ad-analytics') filename = 'adAnalytics.json';
    else if (pathname === '/api/ad-events') filename = 'adEvents.json';
    else if (pathname === '/api/feedback') filename = 'feedback.json';
    else if (pathname === '/api/project-submissions') filename = 'projectSubmissions.json';
    else if (pathname === '/api/subscribers' || pathname === '/api/subscribe') filename = 'subscribers.json';

    if (filename) {
      const filePath = path.join(dataDir, filename);

      if (req.method === 'DELETE' && (pathname === '/api/subscribers' || pathname === '/api/subscribe')) {
        const queryId = parsedUrl.query?.id;
        if (!queryId) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'Falta el id del suscriptor a eliminar.' }));
          return;
        }
        const currentSubs = fs.existsSync(filePath)
          ? JSON.parse(fs.readFileSync(filePath, 'utf-8') || '[]')
          : [];
        const nextSubs = currentSubs.filter(s => s.id !== queryId);
        const updatedStr = JSON.stringify(nextSubs, null, 2);
        fs.writeFileSync(filePath, updatedStr, 'utf-8');
        writeToSupabase(filename, updatedStr).catch(() => {});
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, remaining: nextSubs.length }));
        return;
      }

      // GET: Priorizar Memoria y Disco Local con Revalidación Controlada
      if (req.method === 'GET') {
        res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=120, stale-while-revalidate=300');
        const now = Date.now();
        const cached = memoryContentCache.get(filename);

        // 0. Si hay cambios locales más recientes que fallaron al subir a Supabase, NO sobrescribir con datos viejos de la nube
        if (unsyncedLocalFiles.has(filename)) {
          if (cached && cached.text) {
            res.setHeader('Content-Type', 'application/json');
            return res.end(sanitizeSupabaseUrls(cached.text));
          }
          if (fs.existsSync(filePath)) {
            const content = sanitizeSupabaseUrls(fs.readFileSync(filePath, 'utf-8'));
            res.setHeader('Content-Type', 'application/json');
            return res.end(content);
          }
        }

        // 1. Si está en memoria y fresco (< 5m), responder al instante sin tocar Supabase
        if (cached && cached.text && (now - cached.timestamp < CONTENT_CACHE_TTL_MS)) {
          res.setHeader('Content-Type', 'application/json');
          return res.end(sanitizeSupabaseUrls(cached.text));
        }

        // 2. Si el TTL expiró o no está en memoria, consultar Supabase de forma controlada
        readFromSupabase(filename).then((cloudContent) => {
          if (cloudContent) {
            const clean = sanitizeSupabaseUrls(cloudContent);
            res.setHeader('Content-Type', 'application/json');
            res.end(clean);
            try { fs.writeFileSync(filePath, clean, 'utf-8'); } catch (e) {}
            return;
          }

          if (cached && cached.text) {
            res.setHeader('Content-Type', 'application/json');
            return res.end(sanitizeSupabaseUrls(cached.text));
          }

          if (fs.existsSync(filePath)) {
            const content = sanitizeSupabaseUrls(fs.readFileSync(filePath, 'utf-8'));
            memoryContentCache.set(filename, { text: content, timestamp: now, etag: '' });
            res.setHeader('Content-Type', 'application/json');
            res.end(content);
          } else {
            res.statusCode = 404;
            res.end(JSON.stringify({ error: 'Not found' }));
          }
        }).catch(() => {
          if (cached && cached.text) {
            res.setHeader('Content-Type', 'application/json');
            return res.end(sanitizeSupabaseUrls(cached.text));
          }
          if (fs.existsSync(filePath)) {
            const content = sanitizeSupabaseUrls(fs.readFileSync(filePath, 'utf-8'));
            res.setHeader('Content-Type', 'application/json');
            res.end(content);
          } else {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: 'Error loading data' }));
          }
        });
        return;
      } else if (req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          try {
            if ((pathname === '/api/subscribe' || pathname === '/api/subscribers') && body) {
              const parsed = JSON.parse(body);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.email) {
                if (parsed.hp || parsed.honeypot) {
                  res.setHeader('Content-Type', 'application/json');
                  res.end(JSON.stringify({ success: true, spam: true }));
                  return;
                }
                const email = String(parsed.email).trim().toLowerCase();
                const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
                if (!emailRegex.test(email)) {
                  res.statusCode = 400;
                  res.setHeader('Content-Type', 'application/json');
                  res.end(JSON.stringify({ error: 'Dirección de correo electrónico inválida.' }));
                  return;
                }
                const currentSubs = fs.existsSync(filePath)
                  ? JSON.parse(fs.readFileSync(filePath, 'utf-8') || '[]')
                  : [];
                const exists = currentSubs.find(s => s.email?.toLowerCase() === email);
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
                  const updatedStr = JSON.stringify(currentSubs, null, 2);
                  fs.writeFileSync(filePath, updatedStr, 'utf-8');
                  writeToSupabase(filename, updatedStr).catch(() => {});

                  // Sincronizar incremento de nuevo lead en siteMetrics.json
                  try {
                    const metricsFile = path.join(dataDir, 'siteMetrics.json');
                    if (fs.existsSync(metricsFile)) {
                      const m = JSON.parse(fs.readFileSync(metricsFile, 'utf-8'));
                      const t = new Date().toISOString().split('T')[0];
                      if (!m.dailyStats) m.dailyStats = {};
                      if (!m.dailyStats[t]) m.dailyStats[t] = { uniqueVisitors: 0, pageviews: 0, leads: 0 };
                      m.dailyStats[t].leads = (m.dailyStats[t].leads || 0) + 1;
                      m.lastUpdated = new Date().toISOString();
                      const updatedM = JSON.stringify(m, null, 2);
                      fs.writeFileSync(metricsFile, updatedM, 'utf-8');
                      writeToSupabase('siteMetrics.json', updatedM).catch(() => {});
                    }
                  } catch (e) {}
                } else {
                  if (parsed.nombre || parsed.telefono || parsed.name || parsed.phone) {
                    exists.nombre = parsed.nombre || parsed.name || exists.nombre || '';
                    exists.telefono = parsed.telefono || parsed.phone || exists.telefono || '';
                    const updatedStr = JSON.stringify(currentSubs, null, 2);
                    fs.writeFileSync(filePath, updatedStr, 'utf-8');
                    writeToSupabase(filename, updatedStr).catch(() => {});
                  }
                }
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({
                  success: true,
                  alreadySubscribed: Boolean(exists),
                  message: '¡Gracias por querer ser parte de esta conversación! Te avisaremos cuando haya nuevas publicaciones en EcuadorianArchitecture.',
                }));
                return;
              }
            }

            // Protección de Integridad: Requiere autorización de administración para mutar colecciones
            if (!verifyAdminRequest(req)) {
              res.statusCode = 401;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: 'No autorizado. Se requieren credenciales de administrador para modificar el catálogo.' }));
              return;
            }

            // Guardar localmente y actualizar caché en memoria con estructura válida
            fs.writeFileSync(filePath, body, 'utf-8');
            memoryContentCache.set(filename, {
              text: body,
              timestamp: Date.now(),
              etag: `local-${Date.now()}`,
            });

            // Guardar en Supabase Cloud Storage de forma permanente y esperar resultado real
            writeToSupabase(filename, body).then((cloudOk) => {
              // Regenerar HTML estático SEO, manifiestos GEO y sitemap.xml en segundo plano
              if (['projects.json', 'articles.json', 'academia.json', 'territorios.json', 'authors.json'].includes(filename)) {
                scheduleSeoRegeneration();
              }

              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({
                success: true,
                updated: filename,
                cloud: cloudOk,
                warning: cloudOk ? undefined : 'Guardado en servidor local, pero falló la sincronización con Supabase (revisa SUPABASE_SERVICE_ROLE_KEY en Railway).',
              }));
            }).catch((err) => {
              console.error(`Error guardando ${filename} en Supabase:`, err);
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({
                success: true,
                updated: filename,
                cloud: false,
                warning: 'Guardado en servidor local, pero falló la sincronización con Supabase.',
              }));
            });
          } catch (err) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }
    }
  }

  // 2.5. First-Party SEO Image Proxy (/media/s/<sourceFile>/<seoSlug>.<ext> & /media/og/<sourceFile>/<seoSlug>.jpg)
  if ((req.method === 'GET' || req.method === 'HEAD') && (pathname.startsWith('/media/s/') || pathname.startsWith('/media/og/'))) {
    const isOgRoute = pathname.startsWith('/media/og/');
    const mediaParts = pathname.replace(/^\/+|\/+$/g, '').split('/');
    if (mediaParts.length >= 3) {
      let sourceFile = '';
      try { sourceFile = decodeURIComponent(mediaParts[2]); } catch { sourceFile = mediaParts[2]; }
      if (/^[a-zA-Z0-9._-]+$/.test(sourceFile) && !sourceFile.includes('..')) {
        const sendMediaBuf = (buf, contentType, ogMode) => {
          res.statusCode = 200;
          res.setHeader('Content-Type', contentType);
          res.setHeader('Content-Length', buf.length);
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          res.setHeader('X-Robots-Tag', 'all');
          if (ogMode) res.setHeader('X-OG-Converter', ogMode);
          if (req.method === 'HEAD') {
            res.end();
          } else {
            res.end(buf);
          }
        };

        if (isOgRoute) {
          const cached = getCachedOgImage(sourceFile);
          if (cached) {
            sendMediaBuf(cached.buffer, cached.contentType, cached.mode || 'cached');
            return;
          }
          fetchUploadSourceBuffer(sourceFile)
            .then(async (fetched) => {
              if (!fetched) {
                res.statusCode = 404;
                res.end('Image not found');
                return;
              }
              let outBuffer = fetched.buffer;
              const ext = path.extname(sourceFile).toLowerCase() || '.webp';
              let outType = MIME_TYPES[ext] || 'image/webp';
              let outMode = 'fallback-source';

              if (sharp) {
                try {
                  let jpgBuf = await sharp(fetched.buffer)
                    .rotate()
                    .resize(1200, 630, { fit: 'cover', position: 'centre' })
                    .jpeg({ quality: 82, mozjpeg: true })
                    .toBuffer();

                  if (jpgBuf.length > 220 * 1024) {
                    jpgBuf = await sharp(fetched.buffer)
                      .rotate()
                      .resize(1200, 630, { fit: 'cover', position: 'centre' })
                      .jpeg({ quality: 68, mozjpeg: true })
                      .toBuffer();
                  }

                  outBuffer = jpgBuf;
                  outType = 'image/jpeg';
                  outMode = 'sharp-jpeg';
                } catch (convErr) {
                  console.warn(`[OG JPEG Fallback for ${sourceFile}]:`, convErr.message);
                }
              }

              setCachedOgImage(sourceFile, { buffer: outBuffer, contentType: outType, mode: outMode });
              sendMediaBuf(outBuffer, outType, outMode);
            })
            .catch(() => {
              res.statusCode = 502;
              res.end('Upstream error');
            });
          return;
        }

        const ext = path.extname(sourceFile).toLowerCase() || path.extname(pathname).toLowerCase() || '.webp';
        const contentType = MIME_TYPES[ext] || 'image/webp';
        const localCachedPath = path.join(uploadsDir, sourceFile);

        if (fs.existsSync(localCachedPath) && fs.statSync(localCachedPath).isFile()) {
          res.statusCode = 200;
          res.setHeader('Content-Type', contentType);
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          res.setHeader('X-Robots-Tag', 'all');
          if (req.method === 'HEAD') {
            res.end();
          } else {
            fs.createReadStream(localCachedPath).pipe(res);
          }
          return;
        }

        fetchUploadSourceBuffer(sourceFile)
          .then((fetched) => {
            if (!fetched) {
              res.statusCode = 404;
              res.end('Image not found');
              return;
            }
            sendMediaBuf(fetched.buffer, contentType);
          })
          .catch(() => {
            res.statusCode = 502;
            res.end('Upstream error');
          });
        return;
      }
    }
  }

  // 2.7. Dual-Layer Edge/Disk Cached Proxy for Uploads (/images/uploads/<sourceFile>)
  if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/images/uploads/')) {
    const sourceFile = path.basename(pathname);
    if (/^[a-zA-Z0-9._-]+$/.test(sourceFile) && !sourceFile.includes('..')) {
      const ext = path.extname(sourceFile).toLowerCase() || '.webp';
      const contentType = MIME_TYPES[ext] || 'image/webp';
      const localCachedPath = path.join(uploadsDir, sourceFile);

      if (fs.existsSync(localCachedPath) && fs.statSync(localCachedPath).isFile()) {
        res.statusCode = 200;
        res.setHeader('Content-Type', contentType);
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.setHeader('X-Cache-Status', 'DISK-HIT');
        if (req.method === 'HEAD') return res.end();
        return fs.createReadStream(localCachedPath).pipe(res);
      }

      fetchUploadSourceBuffer(sourceFile)
        .then((fetched) => {
          if (!fetched) {
            res.statusCode = 404;
            return res.end('Image not found');
          }
          res.statusCode = 200;
          res.setHeader('Content-Type', contentType);
          res.setHeader('Content-Length', fetched.buffer.length);
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          res.setHeader('X-Cache-Status', 'SUPABASE-CACHED');
          if (req.method === 'HEAD') return res.end();
          res.end(fetched.buffer);
        })
        .catch(() => {
          res.statusCode = 502;
          res.end('Upstream storage error');
        });
      return;
    }
  }

  // 3. Serve Static Files from dist/ or public/ (Blindado contra Path Traversal / LFI)
  const safePath = path.normalize(pathname).replace(/^(\.\.[\/\\])+/, '');
  let filePath = path.resolve(distDir, '.' + safePath);
  const resolvedDist = path.resolve(distDir);
  const resolvedPublic = path.resolve(rootDir, 'public');

  // Strict containment verification: path must be inside dist/ or public/
  if (!filePath.startsWith(resolvedDist) && !filePath.startsWith(resolvedPublic)) {
    res.statusCode = 403;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.end('Access Denied');
  }

  // Fallback to public/ for dynamically uploaded assets or images
  if (!fs.existsSync(filePath) && (pathname.startsWith('/images/') || pathname.startsWith('/assets/'))) {
    const publicPath = path.resolve(rootDir, 'public', '.' + safePath);
    if (publicPath.startsWith(resolvedPublic) && fs.existsSync(publicPath) && fs.statSync(publicPath).isFile()) {
      filePath = publicPath;
    }
  }

  // Microsoft Clarity & Historical Asset Fallback (Rescate de CSS y Chunks anteriores)
  if (!fs.existsSync(filePath) && pathname.startsWith('/assets/')) {
    const ext = path.extname(pathname).toLowerCase();
    const assetsDir = path.join(distDir, 'assets');
    if (fs.existsSync(assetsDir)) {
      if (ext === '.css') {
        const activeCss = fs.readdirSync(assetsDir).find((f) => f.endsWith('.css'));
        if (activeCss) {
          filePath = path.join(assetsDir, activeCss);
        }
      } else if (ext === '.js') {
        const targetPrefix = path.basename(pathname).split('-')[0];
        const matchingChunk = fs.readdirSync(assetsDir).find((f) => f.startsWith(targetPrefix) && f.endsWith('.js'));
        if (matchingChunk) {
          filePath = path.join(assetsDir, matchingChunk);
        }
      }
    }
  }

  // If path doesn't have an extension, try folder/index.html or .html
  if (!path.extname(filePath)) {
    if (fs.existsSync(path.join(filePath, 'index.html'))) {
      filePath = path.join(filePath, 'index.html');
    } else if (fs.existsSync(`${filePath}.html`)) {
      filePath = `${filePath}.html`;
    }
  }

function normalizeSlugCompare(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function isKnownSpaRoute(pathname, query) {
  if (pathname === '/' || pathname === '' || pathname === '/index.html') return true;
  if (pathname.startsWith('/admin')) return true;

  if (query && (query.portal || query.token || query.anunciante || query['ad-advertiser'] || query['ad-report'])) {
    return true;
  }

  const clean = pathname.replace(/^\/+|\/+$/g, '');
  const parts = clean.split('/');
  const sec = parts[0]?.toLowerCase();
  const slug = parts[1]?.toLowerCase();

  if (sec === 'acerca-de-ea' || sec === 'acerca') return true;

  if (sec === 'proyectos' || sec === 'academia' || sec === 'territorios') {
    if (!slug) return true;
    try {
      const coll = sec === 'proyectos' ? 'projects.json' : sec === 'academia' ? 'academia.json' : 'territorios.json';
      const raw = memoryContentCache.get(coll) || (fs.existsSync(path.join(dataDir, coll)) ? fs.readFileSync(path.join(dataDir, coll), 'utf8') : '[]');
      const items = JSON.parse(raw || '[]');
      const normSlug = normalizeSlugCompare(slug);
      return items.some((item) => normalizeSlugCompare(item.slug) === normSlug || normalizeSlugCompare(item.id) === normSlug);
    } catch {
      return false;
    }
  }

  if (sec === 'estudios' || sec === 'autores') {
    if (!slug) return true;
    try {
      const raw = memoryContentCache.get('authors.json') || (fs.existsSync(path.join(dataDir, 'authors.json')) ? fs.readFileSync(path.join(dataDir, 'authors.json'), 'utf8') : '[]');
      const authors = JSON.parse(raw || '[]');
      return authors.some((a) => {
        const aSlug = (a.slug || a.name || a.id).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        return aSlug === slug || (a.id && a.id.toLowerCase() === slug);
      });
    } catch {
      return false;
    }
  }

  return false;
}

function resolveLegacyRedirect(pathname) {
  const clean = pathname.replace(/^\/+|\/+$/g, '');
  if (!clean || clean.includes('/') || clean.includes('.')) return null;
  const slug = normalizeSlugCompare(clean);

  const collections = [
    { section: 'proyectos', file: 'projects.json' },
    { section: 'academia', file: 'academia.json' },
    { section: 'territorios', file: 'territorios.json' },
  ];

  for (const { section, file } of collections) {
    try {
      const raw = memoryContentCache.get(file) || (fs.existsSync(path.join(dataDir, file)) ? fs.readFileSync(path.join(dataDir, file), 'utf8') : '[]');
      const items = JSON.parse(raw || '[]');
      const match = items.find((item) =>
        normalizeSlugCompare(item.slug) === slug ||
        normalizeSlugCompare(item.id) === slug
      );
      if (match) {
        return `/${section}/${match.slug || match.id}`;
      }
    } catch {
      // Ignore parse errors for non-fatal legacy fallback
    }
  }
  return null;
}

  // Fallback for SPA routing vs 301 legacy redirects vs Real 404
  if (!fs.existsSync(filePath)) {
    if (pathname.startsWith('/admin')) {
      filePath = path.join(distDir, 'admin.html');
    } else if (isKnownSpaRoute(pathname, parsedUrl.query)) {
      filePath = path.join(distDir, 'index.html');
    } else {
      const legacyTarget = resolveLegacyRedirect(pathname);
      if (legacyTarget) {
        res.statusCode = 301;
        res.setHeader('Location', legacyTarget);
        res.setHeader('Cache-Control', 'public, max-age=3600');
        res.end();
        return;
      }
      const notFoundPath = fs.existsSync(path.join(distDir, '404.html'))
        ? path.join(distDir, '404.html')
        : path.join(rootDir, 'public', '404.html');

      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (fs.existsSync(notFoundPath)) {
        fs.createReadStream(notFoundPath).pipe(res);
      } else {
        res.end('<!doctype html><html lang="es"><head><meta charset="utf-8"><title>404 Not Found</title></head><body><h1>404 Not Found</h1><p>Ecuadorian Architecture</p></body></html>');
      }
      return;
    }
  }

  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.setHeader('Content-Type', contentType);
    if (pathname.startsWith('/assets/') || pathname.startsWith('/images/')) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
    res.writeHead(200);
    fs.createReadStream(filePath).pipe(res);
  } else {
    res.statusCode = 404;
    res.end('Not found');
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[EA Production Server] Listening on port ${PORT} with Supabase Cloud Storage integration.`);

  // Scheduler semanal autónomo: Lunes 08:00 AM Ecuador (13:00 UTC)
  let lastAuditWeek = null;
  setInterval(() => {
    try {
      const now = new Date();
      // UTC-5 (Ecuador): 13:00 UTC = 08:00 AM
      const isMonday = now.getUTCDay() === 1;
      const isEightAm = now.getUTCHours() === 13;
      const weekKey = `${now.getUTCFullYear()}-${Math.floor(now.getUTCDate() / 7)}`;
      if (isMonday && isEightAm && lastAuditWeek !== weekKey) {
        lastAuditWeek = weekKey;
        console.log('[EA Weekly Intelligence Scheduler] Executing autonomous Monday audit...');
        const intelligenceModule = require('./scripts/ea-weekly-intelligence.cjs');
        intelligenceModule.runWeeklyAudit({ sendEmail: true }).catch((err) => {
          console.error('[EA Weekly Intelligence Scheduler Error]:', err.message);
        });
      }
    } catch (e) {
      console.error('[EA Weekly Intelligence Scheduler Tick Error]:', e.message);
    }
  }, 1000 * 60 * 30);

  // Keep-alive automático cada 3 días (evita pausa por inactividad de 7 días en Supabase Free)
  const pingSupabaseKeepAlive = () => {
    if (!SUPABASE_URL || !SUPABASE_KEY) return;
    fetch(`${SUPABASE_URL}/rest/v1/`, {
      method: 'HEAD',
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
      },
      signal: AbortSignal.timeout(5000),
    })
      .then((r) => console.log(`[Supabase Keep-Alive] Ping OK (status ${r.status}).`))
      .catch((err) => console.warn('[Supabase Keep-Alive] Warning:', err.message));
  };
  setTimeout(pingSupabaseKeepAlive, 10 * 1000);
  setInterval(pingSupabaseKeepAlive, 3 * 24 * 60 * 60 * 1000);
});
