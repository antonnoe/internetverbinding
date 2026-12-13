// Snelheden per adres uit de open data van ARCEP (Ma connexion internet).
// ARCEP stuurt geen CORS-headers mee, dus de browser kan de dienst niet zelf bevragen; deze functie doet dat namens de pagina.
// Aanroep: /api/snelheid?lat=49.9&lon=2.28  (WGS84). Zonder sleutel, zonder opslag.
const ARCEP = 'https://maconnexioninternet.arcep.fr';
const GEO = ARCEP + '/geoserver';
const TIJD = 12000;

let cache = { t: 0, werkruimte: null, klassen: null, technos: null };

async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(TIJD), headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error('ARCEP ' + r.status);
  return r.json();
}

function wfs(werk, laag, extra) {
  return `${GEO}/${werk}/wfs?service=WFS&version=1.1.0&request=GetFeature&typename=${werk}:${laag}&outputformat=application/json&srsName=EPSG:4326${extra || ''}`;
}

async function basis() {
  if (cache.werkruimte && Date.now() - cache.t < 6 * 3600 * 1000) return cache;
  const cfg = await getJson(ARCEP + '/config/config.json');
  const werk = cfg.dates[0].workspace;
  const [kl, te] = await Promise.all([
    getJson(wfs(werk, 'classe_debit')),
    getJson(wfs(werk, 'techno')),
  ]);
  const klassen = {}, technos = {};
  kl.features.forEach(f => { klassen[+f.id.split('.')[1]] = { code: f.properties.code, label: f.properties.designation, ordre: f.properties.ordre }; });
  te.features.forEach(f => { technos[+f.id.split('.')[1]] = { code: f.properties.code, naam: f.properties.nom }; });
  cache = { t: Date.now(), werkruimte: werk, kwartaal: cfg.dates[0].quarter, klassen, technos };
  return cache;
}

function afstand(lat1, lon1, lat2, lon2) {
  const R = 6371000, rad = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * rad / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin((lon2 - lon1) * rad / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

async function dichtstbijzijnd(werk, lat, lon) {
  for (const m of [60, 250]) {
    const dLat = m / 111000, dLon = m / (111000 * Math.cos(lat * Math.PI / 180));
    const bbox = `&maxFeatures=200&bbox=${lon - dLon},${lat - dLat},${lon + dLon},${lat + dLat},EPSG:4326`;
    const d = await getJson(wfs(werk, 'immeuble_filaire', bbox));
    let best = null;
    (d.features || []).forEach(f => {
      const [x, y] = f.geometry.coordinates;
      const af = afstand(lat, lon, y, x);
      if (!best || af < best.af) best = { af, p: f.properties };
    });
    if (best && best.af <= m) return best;
  }
  return null;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
  const lat = parseFloat(req.query.lat), lon = parseFloat(req.query.lon);
  if (!isFinite(lat) || !isFinite(lon) || lat < 41 || lat > 51.5 || lon < -5.5 || lon > 10) {
    res.status(400).json({ ok: false, reden: 'coordinaten' });
    return;
  }
  try {
    const b = await basis();
    const pand = await dichtstbijzijnd(b.werkruimte, lat, lon);
    if (!pand) { res.status(200).json({ ok: false, reden: 'geen-pand', kwartaal: b.kwartaal }); return; }
    const id = pand.p.immeuble_id;
    const el = await getJson(wfs(b.werkruimte, 'eligibilite', `&CQL_FILTER=immeuble_id=${id}`));
    const ids = [...new Set(el.features.map(f => f.properties.operateur_id))];
    const namen = {};
    if (ids.length) {
      const op = await getJson(wfs(b.werkruimte, 'operateur', `&CQL_FILTER=id IN (${ids.join(',')})`));
      op.features.forEach(f => { namen[f.properties.id != null ? f.properties.id : +f.id.split('.')[1]] = f.properties.nom; });
    }
    const techs = {};
    el.features.forEach(f => {
      const p = f.properties, t = b.technos[p.techno_id], k = b.klassen[p.classe_debit_descendant_id], u = b.klassen[p.classe_debit_montant_id];
      if (!t || !k) return;
      (techs[t.code] = techs[t.code] || { naam: t.naam, aanbieders: [] }).aanbieders.push({
        naam: namen[p.operateur_id] || 'Onbekend', neer: k.label, neerOrde: k.ordre, op: u ? u.label : null,
      });
    });
    Object.values(techs).forEach(t => t.aanbieders.sort((a, c) => a.neerOrde - c.neerOrde || a.naam.localeCompare(c.naam)));
    const maxK = b.klassen[pand.p.classe_debit_descendant_id];
    res.status(200).json({
      ok: true, bron: 'ARCEP, Ma connexion internet', kwartaal: b.kwartaal,
      adres: `${pand.p.adresse_affichage}, ${pand.p.commune_affichage}`, afstandM: Math.round(pand.af),
      maxVast: maxK ? maxK.label : null, techs,
    });
  } catch (e) {
    res.status(200).json({ ok: false, reden: 'bron' });
  }
};
