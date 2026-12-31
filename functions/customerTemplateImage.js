// Gambar template untuk web customer: GET /gambar/{orgId}/{templateId}/{jenis}-{sidik}.webp.
// Aslinya PNG 0,1–5 MB per gambar (±85 MB untuk semua template) tanpa izin CORS dan tanpa cache: terlalu berat untuk HP
// dan tidak bisa dipakai membuat unduhan. Di sini dikecilkan ke WebP; Firebase Hosting menyimpannya di CDN, jadi function
// ini hanya jalan untuk gambar yang belum pernah diminta. Gambar yang diganti punya sidik (alamat) baru.
const crypto = require('crypto');
const functions = require('firebase-functions');
const admin = require('firebase-admin');
const { getFirestore } = require('firebase-admin/firestore');

const REGION = 'asia-southeast2';
const DATABASE = 'default';
const SOURCE_PREFIX = 'https://firebasestorage.googleapis.com/v0/b/snapme-database.firebasestorage.app/o/';
const MAX_SOURCE_BYTES = 30 * 1024 * 1024;
const FETCH_MS = 20 * 1000;
/** Lebar bingkai = kanvas template, jadi unduhan customer tetap tajam. */
const KINDS = {
  bingkai: { width: 1200, webp: { quality: 90, alphaQuality: 100 } },
  contoh: { width: 480, webp: { quality: 80 } },
};
const PATH = /\/([A-Za-z0-9_-]{1,64})\/([A-Za-z0-9_-]{1,64})\/(bingkai|contoh)-([0-9a-f]{16})\.webp$/;

const digest = (src) => crypto.createHash('sha256').update(src).digest('hex').slice(0, 16);

/** Alamat gambar kecil; gambar yang tidak disimpan di Storage studio dikembalikan apa adanya. */
function smallImageUrl(orgId, templateId, kind, src) {
  if (typeof src !== 'string' || !src.startsWith(SOURCE_PREFIX)) return src || null;
  return `/gambar/${orgId}/${encodeURIComponent(templateId)}/${kind}-${digest(src)}.webp`;
}

/** Template bentuk HP (templateForPhone) dengan alamat gambar kecil. */
const withSmallImages = (orgId, template) => ({
  ...template,
  thumbnailUrl: smallImageUrl(orgId, template.id, 'contoh', template.thumbnailUrl),
  layers: template.layers.map((l) =>
    l.type === 'image' ? { ...l, src: smallImageUrl(orgId, template.id, 'bingkai', l.src) } : l,
  ),
});

/** Alamat asli yang sidiknya cocok. Hanya gambar milik template itu yang bisa diminta, bukan sembarang alamat. */
async function findSource(orgId, templateId, hash) {
  const snap = await getFirestore(admin.app(), DATABASE).doc(`organizations/${orgId}/templates/${templateId}`).get();
  const data = snap.data();
  if (!data) return null;
  const layers = Array.isArray(data.layers) ? data.layers : [];
  const sources = [data.thumbnailUrl, data.backgroundUrl, ...layers.map((l) => l?.src)];
  return sources.find((src) => typeof src === 'string' && src.startsWith(SOURCE_PREFIX) && digest(src) === hash) || null;
}

async function shrink(src, kind) {
  const response = await fetch(src, { signal: AbortSignal.timeout(FETCH_MS) });
  if (!response.ok) throw new Error(`Storage menjawab ${response.status}`);
  if (Number(response.headers.get('content-length')) > MAX_SOURCE_BYTES) throw new Error('Gambar asli terlalu besar');
  const input = Buffer.from(await response.arrayBuffer());
  const { width, webp } = KINDS[kind];
  // Dimuat di sini supaya function lain dari berkas index.js yang sama tidak ikut memuat sharp
  const sharp = require('sharp');
  sharp.cache(false);
  return sharp(input).resize({ width, withoutEnlargement: true }).webp(webp).toBuffer();
}

exports.withSmallImages = withSmallImages;
exports.customerTemplateImage = functions
  .region(REGION)
  .runWith({ timeoutSeconds: 60, memory: '512MB', maxInstances: 10 })
  .https.onRequest(async (req, res) => {
    const fail = (status) => res.set('Cache-Control', 'no-store').status(status).end();
    const match = PATH.exec(req.path);
    if (!['GET', 'HEAD'].includes(req.method) || !match) return fail(404);
    const [, orgId, templateId, kind, hash] = match;
    try {
      const src = await findSource(orgId, templateId, hash);
      if (!src) return fail(404);
      const image = await shrink(src, kind);
      return res
        .set({ 'Content-Type': 'image/webp', 'Cache-Control': 'public, max-age=31536000, s-maxage=31536000, immutable' })
        .send(image);
    } catch (err) {
      functions.logger.error('[customerTemplateImage] Gagal', { templateId, kind, error: err.message });
      return fail(502);
    }
  });
