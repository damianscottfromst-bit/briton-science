// ===== BRITON SCIENCE — Fonction serverless sécurisée (Cloudflare Pages) =====
// Ce fichier doit être placé dans le dossier functions/api/ du dépôt GitHub, sous le nom claude.js
// Il répond à l'URL /api/claude. La clé API reste cachée dans les variables Cloudflare.
// PROTECTION : seuls les comptes connectés (jeton Supabase valide) dont l'essai ou l'abonnement est actif
// peuvent l'utiliser. Plafond d'appels par jour et par compte si la requête SQL n° 4 est installée.
// ESSAI SANS INSCRIPTION : un visiteur sans compte (connexion anonyme Supabase) peut générer 1 cours.
// Plafond par visiteur + plafond pour tous les visiteurs réunis par jour (requête SQL n° 7).
// PLUS DE COURS GRATUIT SANS COMPTE (8 décembre 2026) : un visiteur sans compte est refusé avant tout appel à Claude.
// RÉSERVATION (requête SQL n° 21) : une génération réserve sa place dès son 1er appel (plusieurs générations lancées
//   en même temps ne dépassent plus la limite) ; la place est rendue si la génération échoue.
// JOURNAL (requête SQL n° 20) : chaque demande est notée (refus, erreur, réponse, jetons, durée) pour la fiche de l'inscrit.
// COMPTEUR SUR 24 H (requête SQL n° 19) : refus quand les générations de la tranche de 24 h sont épuisées.
// LONGUES RÉPONSES : si l'application le demande (stream: true), la réponse est envoyée au fil de l'eau,
// ce qui évite les coupures de connexion pendant les longues corrections.

const SUPABASE_URL = 'https://lkjijcjogbrzduihewjo.supabase.co';
// Clé publique « anon » (déjà visible dans index.html : ce n'est pas un secret)
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImxramlqY2pvZ2JyemR1aWhld2pvIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODMxODgzNDYsImV4cCI6MjA5ODc2NDM0Nn0.s70kFo3ppI4zI1ezns1SLdILoIHK-0TWM40pImmgp1Q';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json'
};

// Seuls ces modèles peuvent être utilisés (empêche l'appel de modèles très chers)
const ALLOWED_MODELS = ['claude-sonnet-4-6', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
const DEFAULT_MODEL = 'claude-sonnet-5-5';
const MAX_TOKENS_LIMIT = 12000;

// Mêmes limites que l'application (générations par tranche de 24 h)
const TRIAL_DAILY_LIMIT = 2;
const PAID_DAILY_LIMIT = { primaire: 2, college: 3, lycee: 6, superieur: 8, teacher: 12 }; // limites par 24 h (requête 28, 21 déc. 2026 : supérieur revenu à 8)
// Niveau qui fixe la limite : étudiants (université, grande école) = supérieur ; niveau inconnu = lycée
function niveauLimite(p) {
  if (p.role === 'university' || p.role === 'grande_ecole') return 'superieur';
  return PAID_DAILY_LIMIT[p.niveau] && p.niveau !== 'teacher' ? p.niveau : 'lycee';
}
// Une génération peut faire plusieurs appels (suite d'un long corrigé, nouvel essai réseau) : plafond large
const APPELS_PAR_GENERATION = 6;
const MARGE_APPELS = 10;

// Essai sans inscription (visiteurs anonymes)
const INVITE_APPELS_MAX = 4;          // par visiteur : 1 cours (1 à 2 appels) + une nouvelle tentative réseau
const INVITE_APPELS_JOUR_MAX = 80;    // pour TOUS les visiteurs sans compte réunis, par jour (protège le crédit)
const INVITE_MAX_TOKENS = 8000;

function repondre(status, obj) {
  return new Response(JSON.stringify(obj), { status, headers: CORS });
}

// 1) Qui appelle ? On vérifie le jeton auprès de Supabase.
async function verifierUtilisateur(request, env) {
  const url = env.SUPABASE_URL || SUPABASE_URL;
  const anon = env.SUPABASE_ANON_KEY || SUPABASE_ANON_KEY;
  const m = (request.headers.get('Authorization') || '').match(/^Bearer\s+(\S+)$/i);
  if (!m) return { refus: repondre(401, { error: '🔒 Connectez-vous à votre compte Briton Science pour utiliser cette fonction.', code: 'NON_CONNECTE' }) };
  const h = { apikey: anon, Authorization: 'Bearer ' + m[1] };
  let ru;
  try { ru = await fetch(url + '/auth/v1/user', { headers: h }); }
  catch (e) { return { refus: repondre(503, { error: 'Service de connexion momentanément indisponible. Réessayez dans un instant.', code: 'AUTH_INDISPONIBLE' }) }; }
  if (ru.status === 401 || ru.status === 403) return { refus: repondre(401, { error: '🔒 Votre session a expiré. Reconnectez-vous puis réessayez.', code: 'SESSION_EXPIREE' }) };
  if (!ru.ok) return { refus: repondre(503, { error: 'Service de connexion momentanément indisponible. Réessayez dans un instant.', code: 'AUTH_INDISPONIBLE' }) };
  const user = await ru.json().catch(() => null);
  if (!user || !user.id) return { refus: repondre(401, { error: '🔒 Votre session a expiré. Reconnectez-vous puis réessayez.', code: 'SESSION_EXPIREE' }) };
  // Visiteur sans compte (essai sans inscription) : pas de profil à lire
  if (user.is_anonymous === true) return { user, profil: null, invite: true, h, url };
  // Profil lu avec le jeton de l'utilisateur : il ne peut lire que le sien
  let profil = null;
  try {
    const rp = await fetch(url + '/rest/v1/profiles?select=*&id=eq.' + encodeURIComponent(user.id), { headers: h });
    if (rp.ok) { const a = await rp.json(); profil = Array.isArray(a) ? (a[0] || null) : null; }
  } catch (e) { /* profil illisible : traité comme un nouveau compte */ }
  return { user, profil, h, url };
}

// 2) Son essai ou son abonnement est-il actif ? (même règle que l'application)
function droits(p) {
  if (!p) return { ok: true, limite: TRIAL_DAILY_LIMIT, bonus: 0 };          // profil pas encore créé : accès d'essai
  if (p.role === 'admin') return { ok: true, admin: true };
  const maintenant = Date.now();
  // Générations offertes par le parrainage (requête 22) : en plus de la limite, et même après l'essai
  const bonus = Math.max(0, Math.floor(Number(p.bonus_generations) || 0));
  if (p.plan && p.plan !== 'free' && p.plan_expires_at && Date.parse(p.plan_expires_at) > maintenant) {
    const limite = p.role === 'teacher' ? PAID_DAILY_LIMIT.teacher : PAID_DAILY_LIMIT[niveauLimite(p)];
    return { ok: true, limite, bonus };
  }
  if (p.temp_access_expires_at && Date.parse(p.temp_access_expires_at) > maintenant) return { ok: true, limite: TRIAL_DAILY_LIMIT, bonus };
  if (bonus > 0) return { ok: true, limite: 0, bonus, offertSeulement: true };
  return { ok: false };
}

// 3) Compte l'appel du jour (fonction SQL « compter_appel_api »). null = requête SQL n° 4 pas encore installée.
async function compterAppel(ctx) {
  try {
    const r = await fetch(ctx.url + '/rest/v1/rpc/compter_appel_api', {
      method: 'POST', headers: { ...ctx.h, 'Content-Type': 'application/json' }, body: '{}'
    });
    if (!r.ok) return null;
    const n = parseInt(await r.text(), 10);
    return Number.isFinite(n) ? n : null;
  } catch (e) { return null; }
}

// 3 ter) Compteur sur 24 h de l'élève (fonction SQL « etat_quota »). null = requête SQL n° 19 pas encore installée.
async function etatQuota(ctx) {
  try {
    const r = await fetch(ctx.url + '/rest/v1/rpc/etat_quota', {
      method: 'POST', headers: { ...ctx.h, 'Content-Type': 'application/json' }, body: '{}'
    });
    if (!r.ok) return null;
    const j = await r.json();
    return (j && typeof j === 'object') ? j : null;
  } catch (e) { return null; }
}

// 3 quinquies) Réservation d'une génération (requête n° 21). null = fonction pas encore installée.
function gidValide(g) { return (typeof g === 'string' && /^[A-Za-z0-9_-]{6,80}$/.test(g)) ? g : ''; }
async function reserverGeneration(ctx, gid) {
  try {
    const r = await fetch(ctx.url + '/rest/v1/rpc/reserver_generation', {
      method: 'POST', headers: { ...ctx.h, 'Content-Type': 'application/json' }, body: JSON.stringify({ p_gid: gid })
    });
    if (!r.ok) return null;
    const j = await r.json();
    return (j && typeof j === 'object') ? j : null;
  } catch (e) { return null; }
}
async function libererGeneration(ctx, gid) {
  if (!gid) return;
  try {
    await fetch(ctx.url + '/rest/v1/rpc/liberer_generation', {
      method: 'POST', headers: { ...ctx.h, 'Content-Type': 'application/json' }, body: JSON.stringify({ p_gid: gid })
    });
  } catch (e) { /* la réservation expirera seule après 10 min */ }
}

// 3 quater) Journal de chaque demande à l'IA (fonction SQL « journal_requete_ia », requête n° 20)
function apercuDemande(payload) {
  try {
    const msgs = Array.isArray(payload && payload.messages) ? payload.messages : [];
    const dernier = msgs.slice().reverse().find(m => m && m.role === 'user');
    if (!dernier) return '';
    const c = dernier.content;
    if (typeof c === 'string') return c.slice(0, 300);
    if (Array.isArray(c)) {
      return c.map(b => !b ? '' : b.type === 'text' ? String(b.text || '') : b.type === 'image' ? '[image]' : b.type === 'document' ? '[PDF]' : '')
        .filter(Boolean).join(' ').slice(0, 300);
    }
  } catch (e) { /* rien */ }
  return '';
}
function infosDemande(payload) {
  const m = (payload && payload.meta && typeof payload.meta === 'object') ? payload.meta : {};
  const t = v => (typeof v === 'string' ? v.slice(0, 200) : '');
  return { type: t(m.type), matiere: t(m.matiere), classe: t(m.classe), lecon: t(m.lecon), apercu: apercuDemande(payload) };
}
async function journaliser(ctx, entree) {
  try {
    await fetch(ctx.url + '/rest/v1/rpc/journal_requete_ia', {
      method: 'POST', headers: { ...ctx.h, 'Content-Type': 'application/json' }, body: JSON.stringify({ p: entree })
    });
  } catch (e) { /* le journal ne bloque jamais l'élève */ }
}
function jetonsEntree(u) {
  u = u || {};
  return (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
}
function statutFin(stop, erreur) {
  if (erreur) return 'erreur';
  if (stop === 'max_tokens') return 'long';     // réponse coupée par la longueur : l'application demande la suite
  if (!stop) return 'interrompu';                // pas de fin de réponse : connexion coupée
  return 'ok';
}
// Lit une copie de la réponse envoyée au fil de l'eau pour noter les jetons et la fin de la réponse
async function lireUsageFlux(flux) {
  const lecteur = flux.getReader(), dec = new TextDecoder();
  let tampon = '', entree = 0, sortie = 0, stop = null, erreur = '';
  try {
    for (;;) {
      const { value, done } = await lecteur.read();
      if (done) break;
      tampon += dec.decode(value, { stream: true }).replace(/\r/g, '');
      let k;
      while ((k = tampon.indexOf('\n\n')) >= 0) {
        const bloc = tampon.slice(0, k); tampon = tampon.slice(k + 2);
        const ligne = bloc.split('\n').find(l => l.startsWith('data:'));
        if (!ligne) continue;
        let ev; try { ev = JSON.parse(ligne.slice(5).trim()); } catch (e) { continue; }
        if (ev.type === 'message_start' && ev.message) entree = jetonsEntree(ev.message.usage);
        else if (ev.type === 'message_delta') {
          if (ev.usage && ev.usage.output_tokens != null) sortie = ev.usage.output_tokens;
          if (ev.delta && ev.delta.stop_reason) stop = ev.delta.stop_reason;
        } else if (ev.type === 'error') erreur = String((ev.error && ev.error.message) || 'erreur du service IA');
      }
    }
  } catch (e) { if (!erreur) erreur = 'lecture interrompue'; }
  return { entree, sortie, stop, erreur };
}

// 3 bis) Visiteur sans compte : compte son appel et renvoie { appels, total } (fonction SQL « compter_appel_invite »).
// null = requête SQL n° 7 pas installée → l'essai sans compte est refusé (on ne laisse jamais un visiteur sans plafond).
async function compterAppelInvite(ctx) {
  try {
    const r = await fetch(ctx.url + '/rest/v1/rpc/compter_appel_invite', {
      method: 'POST', headers: { ...ctx.h, 'Content-Type': 'application/json' }, body: '{}'
    });
    if (!r.ok) return null;
    const j = await r.json();
    const appels = Number(j && j.appels), total = Number(j && j.total);
    return Number.isFinite(appels) && Number.isFinite(total) ? { appels, total } : null;
  } catch (e) { return null; }
}

export async function onRequestOptions() {
  return new Response('', { status: 200, headers: CORS });
}

export async function onRequestPost(context) {
  const API_KEY = context.env.ANTHROPIC_API_KEY;
  if (!API_KEY) {
    return repondre(500, { error: 'Clé API non configurée. Ajoutez ANTHROPIC_API_KEY dans les variables Cloudflare.' });
  }

  const debut = Date.now();
  let noter = null;   // note la demande dans le journal (requête n° 20)
  let libererSurErreur = null;   // rend la place réservée si le serveur plante (requête n° 21)
  try {
    // ---- Contrôle d'accès ----
    const ctx = await verifierUtilisateur(context.request, context.env || {});
    if (ctx.refus) return ctx.refus;
    if (ctx.invite) {
      return repondre(403, { error: '🎁 Crée ton compte gratuit pour générer ton cours : 3 jours gratuits, 2 cours, exercices ou corrigés par 24 h.', code: 'ESSAI_COMPTE_REQUIS' });
    }
    const payload = await context.request.json().catch(() => ({}));
    const infos = infosDemande(payload);
    noter = (e) => {
      const p = journaliser(ctx, { ...infos, duree_ms: Date.now() - debut, ...e });
      if (context.waitUntil) context.waitUntil(p);
      return p;
    };
    const gid = gidValide(payload && payload.meta && payload.meta.gid);
    let reserve = false;   // une place a été réservée (ou l'était déjà) pour cette génération
    const liberer = () => {
      if (!reserve) return;
      reserve = false;
      const p = libererGeneration(ctx, gid);
      if (context.waitUntil) context.waitUntil(p);
    };
    libererSurErreur = liberer;
    if (false) {   // ancien essai sans compte (désactivé)
      const c = await compterAppelInvite(ctx);
      if (!c) return repondre(503, { error: '🎁 L\'essai sans inscription est momentanément indisponible. Créez votre compte gratuit (3 jours) pour continuer.', code: 'ESSAI_INDISPONIBLE' });
      if (c.total > INVITE_APPELS_JOUR_MAX) return repondre(403, { error: '🎁 Beaucoup de visiteurs essaient Briton Science aujourd\'hui ! Créez votre compte gratuit (3 jours) pour générer votre cours.', code: 'ESSAI_INVITE_COMPLET' });
      if (c.appels > INVITE_APPELS_MAX) return repondre(403, { error: '🎁 Tu as utilisé ton cours gratuit. Crée ton compte gratuit pour continuer : 3 jours, jusqu\'à 2 cours par 24 h.', code: 'ESSAI_INVITE_FINI' });
    }
    const d = ctx.invite ? { ok: true, admin: false, invite: true } : droits(ctx.profil);
    if (!d.ok) {
      noter({ statut: 'refuse', code: 'ACCES_EXPIRE', detail: 'essai ou formule terminé : Claude pas appelé' });
      return repondre(403, { error: '⏳ Votre essai gratuit ou votre abonnement est terminé. Choisissez une formule pour continuer.', code: 'ACCES_EXPIRE' });
    }
    if (!d.admin && !d.invite) {
      const r = gid ? await reserverGeneration(ctx, gid) : null;
      // Essai et formule terminés, générations offertes utilisées entre-temps (autre onglet) : refus
      if ((r && r.ok === true && r.mode === 'aucun') || (r && r.ok === false && d.offertSeulement && !(Number(r.en_cours) > 0))) {
        noter({ statut: 'refuse', code: 'ACCES_EXPIRE', detail: 'générations offertes déjà utilisées : Claude pas appelé' });
        return repondre(403, { error: '⏳ Votre essai gratuit ou votre abonnement est terminé. Choisissez une formule, ou invitez un ami pour gagner des générations offertes.', code: 'ACCES_EXPIRE' });
      }
      if (r && r.ok === false) {
        if (r.total_atteint === true && !(Number(r.bonus) > 0)) {   // requête 24 : total de la formule atteint
          noter({ statut: 'refuse', code: 'TOTAL_FORMULE', detail: 'toutes les générations de la formule utilisées : Claude pas appelé' });
          return repondre(403, { error: '📚 Vous avez utilisé toutes les générations de votre formule. Reprenez une formule pour continuer : ses générations s\'ajoutent immédiatement.', code: 'TOTAL_FORMULE' });
        }
        if (Number(r.utilise) >= Number(r.limite) + (Number(r.bonus) || 0)) {
          noter({ statut: 'refuse', code: 'QUOTA_24H', detail: 'limite de ' + r.limite + ' générations par 24 h atteinte : Claude pas appelé' });
          return repondre(403, { error: '📚 Limite atteinte : ' + r.limite + ' générations par 24 h. Revenez à l\'heure indiquée ou reprenez une formule.', code: 'QUOTA_24H' });
        }
        noter({ statut: 'refuse', code: 'GENERATION_EN_COURS', detail: (Number(r.en_cours) || 0) + ' génération(s) déjà en cours, ' + r.utilise + ' faite(s) sur ' + r.limite + ' : Claude pas appelé' });
        return repondre(403, { error: '⏳ Une autre génération est déjà en cours sur ce compte. Attends qu\'elle se termine, puis réessaie.', code: 'GENERATION_EN_COURS' });
      }
      if (r && r.ok === true) reserve = true;
      const q = r ? null : await etatQuota(ctx);
      if (q && q.mode === 'aucun' && d.offertSeulement) {
        noter({ statut: 'refuse', code: 'ACCES_EXPIRE', detail: 'générations offertes déjà utilisées : Claude pas appelé' });
        return repondre(403, { error: '⏳ Votre essai gratuit ou votre abonnement est terminé. Choisissez une formule, ou invitez un ami pour gagner des générations offertes.', code: 'ACCES_EXPIRE' });
      }
      if (q && q.mode === 'paye' && q.total_atteint === true && !(Number(q.bonus) > 0)) {
        noter({ statut: 'refuse', code: 'TOTAL_FORMULE', detail: 'toutes les générations de la formule utilisées : Claude pas appelé' });
        return repondre(403, { error: '📚 Vous avez utilisé toutes les générations de votre formule. Reprenez une formule pour continuer : ses générations s\'ajoutent immédiatement.', code: 'TOTAL_FORMULE' });
      }
      if (q && (q.mode === 'essai' || q.mode === 'paye') && Number(q.utilise) >= Number(q.limite) + (Number(q.bonus) || 0)) {
        noter({ statut: 'refuse', code: 'QUOTA_24H', detail: 'limite de ' + q.limite + ' générations par 24 h atteinte : Claude pas appelé' });
        return repondre(403, { error: '📚 Limite atteinte : ' + q.limite + ' générations par 24 h. Revenez à l\'heure indiquée ou reprenez une formule.', code: 'QUOTA_24H' });
      }
      const appels = await compterAppel(ctx);
      const plafond = (d.limite + (d.bonus || 0)) * APPELS_PAR_GENERATION + MARGE_APPELS;
      if (appels !== null && appels > plafond) {
        liberer();
        noter({ statut: 'refuse', code: 'PLAFOND_JOUR', detail: 'trop d\'appels aujourd\'hui (' + appels + ') : Claude pas appelé' });
        return repondre(403, { error: '📚 Limite d\'utilisation du jour atteinte pour ce compte. Revenez demain.', code: 'PLAFOND_JOUR' });
      }
    }

    // ---- Appel à Claude ----
    const model = (!ctx.invite && ALLOWED_MODELS.includes(payload.model)) ? payload.model : DEFAULT_MODEL;
    const maxTokens = Math.min(Number(payload.max_tokens) || 2000, ctx.invite ? INVITE_MAX_TOKENS : MAX_TOKENS_LIMIT);

    const body = {
      model: model,
      max_tokens: maxTokens,
      system: payload.system || '',
      messages: payload.messages || []
    };
    // Les modèles récents « réfléchissent » par défaut, ce qui consomme la longueur de réponse.
    // On coupe cette réflexion préalable pour garder des cours complets et un coût bas.
    if (model === 'claude-haiku-5-5') body.thinking = { type: 'disabled' };
    if (model === 'claude-sonnet-5-5') body.thinking = { type: 'between_tools' };
    const auFilDeLEau = payload.stream === true;
    if (auFilDeLEau) body.stream = true;

    async function callAnthropic(b) {
      return fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': API_KEY,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify(b)
      });
    }

    let response = await callAnthropic(body);

    // Si le réglage de réflexion est refusé, réessayer une fois sans ce réglage
    if (response.status === 400 && body.thinking) {
      const errText = await response.clone().text();
      if (/thinking/i.test(errText)) {
        delete body.thinking;
        response = await callAnthropic(body);
      }
    }

    // Service surchargé : attendre puis réessayer (2 fois maximum)
    if ([429, 529, 503].includes(response.status)) {
      await new Promise(r => setTimeout(r, 1500));
      response = await callAnthropic(body);
      if ([429, 529, 503].includes(response.status)) {
        await new Promise(r => setTimeout(r, 3000));
        response = await callAnthropic(body);
      }
    }

    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      liberer();
      noter({ statut: 'erreur', modele: model, code: 'HTTP ' + response.status, detail: String(data?.error?.message || 'Erreur API') });
      return repondre(response.status, { error: data?.error?.message || 'Erreur API', status: response.status });
    }
    if (auFilDeLEau) {
      // Les morceaux de texte arrivent dès qu'ils sont écrits : la connexion ne reste jamais silencieuse
      const [versEleve, copie] = response.body.tee();
      const fin = lireUsageFlux(copie).then(u => {
        const st = statutFin(u.stop, u.erreur);
        if (st === 'erreur' || st === 'interrompu') liberer();
        return noter({ statut: st, modele: model, code: u.stop || '', detail: u.erreur || '',
                       tokens_entree: u.entree, tokens_sortie: u.sortie });
      });
      if (context.waitUntil) context.waitUntil(fin);
      return new Response(versEleve, {
        status: 200,
        headers: { ...CORS, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform' }
      });
    }
    const data = await response.json();
    noter({ statut: statutFin(data.stop_reason, ''), modele: model, code: data.stop_reason || '',
            tokens_entree: jetonsEntree(data.usage), tokens_sortie: (data.usage && data.usage.output_tokens) || 0 });
    return repondre(200, data);

  } catch (err) {
    if (libererSurErreur) libererSurErreur();
    if (noter) noter({ statut: 'erreur', code: 'SERVEUR', detail: String((err && err.message) || err) });
    return repondre(500, { error: 'Erreur serveur : ' + err.message });
  }
}

export async function onRequest(context) {
  if (context.request.method === 'OPTIONS') return onRequestOptions();
  if (context.request.method === 'POST') return onRequestPost(context);
  return new Response(
    JSON.stringify({ error: 'Méthode non autorisée' }),
    { status: 405, headers: CORS }
  );
}
