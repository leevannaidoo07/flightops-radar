// ==========================================================================
// 1. Map setup — dark sci-fi cartography centered over South African airspace
// ==========================================================================
const map = L.map('map', {
    zoomControl: false
}).setView([-29.0, 25.0], 6);

L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
    attribution: '&copy; OpenStreetMap contributors &copy; CARTO',
    subdomains: 'abcd',
    maxZoom: 19
}).addTo(map);

// ==========================================================================
// 2. Reference airports
// ==========================================================================
const airports = {
    "JNB": { name: "O.R. Tambo Intl", coords: [-26.139, 28.246] },
    "CPT": { name: "Cape Town Intl", coords: [-33.964, 18.601] },
    "DUR": { name: "King Shaka Intl", coords: [-29.614, 31.119] },
    "PLZ": { name: "Gqeberha Intl", coords: [-33.985, 25.617] },
    "BFN": { name: "Bram Fischer Intl", coords: [-29.093, 26.302] },
    "PZB": { name: "Pietermaritzburg", coords: [-29.649, 30.398] }
};

for (const code in airports) {
    L.circleMarker(airports[code].coords, {
        color: '#6b7280',
        fillColor: '#0c1020',
        fillOpacity: 1,
        radius: 5,
        weight: 1.5
    }).addTo(map).bindPopup(() => buildAirportPopupHtml(code));
}

// South African airspace bounding box, used for the live OpenSky query
const SA_BBOX = { lamin: -35, lomin: 14, lamax: -20, lomax: 34 };

// ==========================================================================
// 3. Geo helpers
// ==========================================================================
const R_EARTH_KM = 6371;

function toRad(deg) { return deg * Math.PI / 180; }
function toDeg(rad) { return rad * 180 / Math.PI; }

function haversineKm(a, b) {
    const dLat = toRad(b[0] - a[0]);
    const dLng = toRad(b[1] - a[1]);
    const lat1 = toRad(a[0]);
    const lat2 = toRad(b[0]);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
    return 2 * R_EARTH_KM * Math.asin(Math.sqrt(h));
}

function bearingDeg(a, b) {
    const lat1 = toRad(a[0]), lat2 = toRad(b[0]);
    const dLng = toRad(b[1] - a[1]);
    const y = Math.sin(dLng) * Math.cos(lat2);
    const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
    return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

function interpolateCoords(start, end, progress) {
    const lat = start[0] + (end[0] - start[0]) * progress;
    const lng = start[1] + (end[1] - start[1]) * progress;
    return [lat, lng];
}

// ==========================================================================
// 4. Altitude bands (color coding) — shared by both data sources
// ==========================================================================
function altitudeColor(alt) {
    if (alt < 5000) return '#9ca3af';   // ground / taxi / approach
    if (alt < 20000) return '#f59e0b';  // climbing / descending
    return '#10b981';                    // cruise
}

// ==========================================================================
// 4b. Routing inference — estimate origin/destination for live tracks,
//     which carry a position + heading but no flight-plan data
// ==========================================================================
function angularDiff(a, b) {
    const d = Math.abs(a - b) % 360;
    return d > 180 ? 360 - d : d;
}

function inferRouting(flight) {
    const pos = currentPositionOf(flight);
    let best = { code: null, diff: 999 };
    let origin = { code: null, diff: 999 };

    for (const code in airports) {
        const distanceKm = haversineKm(pos, airports[code].coords);
        if (distanceKm > 700) continue; // too far to be a meaningful candidate
        const bearingToAirport = bearingDeg(pos, airports[code].coords);
        const diff = angularDiff(flight.heading, bearingToAirport);

        if (diff < 35 && diff < best.diff) best = { code, diff, distanceKm };
        const oppositeDiff = 180 - diff;
        if (oppositeDiff < 35 && oppositeDiff < origin.diff) origin = { code, diff: oppositeDiff, distanceKm };
    }

    return {
        likelyDestination: best.code,
        likelyOrigin: origin.code
    };
}

// ==========================================================================
// 4c. Per-airport live traffic — nearby aircraft, roughly split inbound/outbound
// ==========================================================================
function airportTraffic(code) {
    const coords = airports[code].coords;
    const fleet = getActiveFleet();
    const nearby = fleet
        .map(f => ({ f, distanceKm: haversineKm(currentPositionOf(f), coords) }))
        .filter(({ distanceKm }) => distanceKm <= 60);

    let inbound = 0, outbound = 0;
    nearby.forEach(({ f, distanceKm }) => {
        const bearingToAirport = bearingDeg(currentPositionOf(f), coords);
        const diff = angularDiff(f.heading, bearingToAirport);
        if (diff < 90) inbound++; else outbound++;
    });

    return { total: nearby.length, inbound, outbound };
}

function buildAirportPopupHtml(code) {
    const traffic = airportTraffic(code);
    return `<b>AIRPORT: ${code}</b><br>${airports[code].name}<br>
        <span style="font-size:11px;color:#9ca3af;">WITHIN 60KM: ${traffic.total} &middot; IN ${traffic.inbound} / OUT ${traffic.outbound}</span>`;
}

// ==========================================================================
// 5. Simulated fleet — synthetic tracks with a real origin/destination path
// ==========================================================================
let nextFlightUid = 1;

function makeFlight({ id, model, origin, dest, speed, alt, progress = 0 }) {
    const startCoords = airports[origin].coords;
    const endCoords = airports[dest].coords;
    const distanceKm = haversineKm(startCoords, endCoords);
    const heading = bearingDeg(startCoords, endCoords);
    return {
        uid: `sim-${nextFlightUid++}`,
        isLive: false,
        id, model, origin, dest,
        startCoords, endCoords,
        distanceKm,
        heading,
        speed, alt, progress,
        trail: []
    };
}

const flightFleet = [
    makeFlight({ id: "SA023", model: "Boeing 737-800", origin: "JNB", dest: "CPT", speed: 840, alt: 34000, progress: 0.1 }),
    makeFlight({ id: "MN405", model: "Airbus A320", origin: "DUR", dest: "JNB", speed: 790, alt: 28000, progress: 0.4 }),
    makeFlight({ id: "FA112", model: "Embraer E190", origin: "CPT", dest: "DUR", speed: 810, alt: 31000, progress: 0.6 }),
    makeFlight({ id: "SA891", model: "Airbus A321", origin: "JNB", dest: "BFN", speed: 720, alt: 6000, progress: 0.85 }),
    makeFlight({ id: "CE207", model: "Bombardier CRJ200", origin: "PZB", dest: "JNB", speed: 640, alt: 15000, progress: 0.25 })
];

// ==========================================================================
// 6. Live fleet — real ADS-B snapshots from OpenSky Network
// ==========================================================================
let liveFleet = [];
const liveTrails = new Map(); // icao24 -> array of [lat,lng]
let liveStatus = 'idle';       // idle | loading | ok | error
let liveFetchInFlight = false;
const LIVE_POLL_MS = 30000;    // respects OpenSky's anonymous rate limit
let liveTimer = null;

function openSkyUrl() {
    const { lamin, lomin, lamax, lomax } = SA_BBOX;
    return `https://opensky-network.org/api/states/all?lamin=${lamin}&lomin=${lomin}&lamax=${lamax}&lomax=${lomax}`;
}

function toLiveFlight(state) {
    // OpenSky state vector indices: 0 icao24, 1 callsign, 2 origin_country,
    // 5 lon, 6 lat, 7 baro_altitude, 8 on_ground, 9 velocity, 10 true_track,
    // 11 vertical_rate, 13 geo_altitude, 14 squawk
    const icao24 = state[0];
    const callsign = (state[1] || '').trim() || icao24.toUpperCase();
    const lng = state[5];
    const lat = state[6];
    const altMeters = state[13] != null ? state[13] : state[7];
    const squawk = state[14] || null;
    return {
        uid: `live-${icao24}`,
        isLive: true,
        id: callsign,
        model: state[2] || 'UNKNOWN ORIGIN',
        lat, lng,
        heading: state[10] || 0,
        speed: Math.round((state[9] || 0) * 3.6),      // m/s -> km/h
        alt: Math.round((altMeters || 0) * 3.28084),    // m -> ft
        onGround: !!state[8],
        verticalRate: state[11],
        lastContact: state[4],
        squawk,
        isEmergency: EMERGENCY_SQUAWKS.has(squawk)
    };
}

// Standard emergency squawk codes: 7500 hijack, 7600 radio failure, 7700 general emergency
const EMERGENCY_SQUAWKS = new Set(['7500', '7600', '7700']);

async function fetchLiveStates() {
    if (liveFetchInFlight) return;
    liveFetchInFlight = true;
    liveStatus = 'loading';
    renderLiveStatus();
    try {
        const res = await fetch(openSkyUrl());
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const states = (data.states || []).filter(s => s[5] != null && s[6] != null && !s[8]);
        liveFleet = states.map(toLiveFlight);

        const seenUids = new Set(liveFleet.map(f => f.uid));
        for (const key of liveTrails.keys()) {
            if (!seenUids.has(key)) liveTrails.delete(key);
        }

        liveStatus = 'ok';
    } catch (err) {
        liveStatus = 'error';
        console.error('OpenSky fetch failed:', err);
    } finally {
        liveFetchInFlight = false;
        renderLiveStatus();
        if (mode === 'live') updateRadarGrid();
    }
}

function renderLiveStatus() {
    const el = document.getElementById('live-status');
    if (mode !== 'live') { el.textContent = ''; el.className = 'dim-text feed-note'; return; }
    const messages = {
        idle: 'Connecting to OpenSky Network…',
        loading: 'Fetching live positions…',
        ok: `Live feed OK · ${liveFleet.length} aircraft over South Africa`,
        error: 'Live feed unavailable (network/CORS/rate limit). Try again shortly or switch to Simulated.'
    };
    el.textContent = messages[liveStatus];
    el.className = 'dim-text feed-note ' + liveStatus;
}

// ==========================================================================
// 7. Mode switching
// ==========================================================================
let mode = 'simulated'; // 'simulated' | 'live'

function setMode(newMode) {
    if (newMode === mode) return;
    mode = newMode;
    selectedUid = null;

    document.querySelectorAll('.mode-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
    document.getElementById('time-control-section').classList.toggle('hidden', mode === 'live');
    document.getElementById('add-flight-section').classList.toggle('hidden', mode === 'live');

    if (mode === 'live') {
        if (liveTimer) clearInterval(liveTimer);
        fetchLiveStates();
        liveTimer = setInterval(fetchLiveStates, LIVE_POLL_MS);
    } else {
        if (liveTimer) clearInterval(liveTimer);
        liveTimer = null;
    }
    renderLiveStatus();
    updateRadarGrid();
}

function getActiveFleet() {
    return mode === 'live' ? liveFleet : flightFleet;
}

// ==========================================================================
// 8. Simulation state — time controls (simulated mode only)
// ==========================================================================
let paused = false;
let speedMultiplier = 1;
let selectedUid = flightFleet[0].uid;
let searchTerm = '';

const TICK_SECONDS = 1;      // real seconds between simulated ticks
const TRAIL_LENGTH = 14;     // trail points retained per track

let activeMarkers = [];
let activeTrails = [];

// ==========================================================================
// 9. Aircraft icon — heading-aware chevron, colored by altitude band
// ==========================================================================
function buildAircraftIcon(flight) {
    const isEmergency = !!flight.isEmergency;
    const color = isEmergency ? '#ef4444' : altitudeColor(flight.alt);
    const isSelected = flight.uid === selectedUid;
    const size = isSelected ? 26 : (isEmergency ? 24 : 20);
    const html = `
        <svg width="${size}" height="${size}" viewBox="0 0 24 24" class="aircraft-icon${isEmergency ? ' emergency-icon' : ''}"
             style="color:${color}; transform: rotate(${flight.heading}deg);">
            <path d="M12 1 L16 12 L23 15 L23 17 L16 15.5 L14 22 L17 23.5 L17 24.5 L12 23 L7 24.5 L7 23.5 L10 22 L8 15.5 L1 17 L1 15 L8 12 Z"
                  fill="currentColor" stroke="${isSelected || isEmergency ? '#ffffff' : 'none'}" stroke-width="0.5" />
        </svg>`;
    return L.divIcon({
        html,
        className: '',
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2]
    });
}

// ==========================================================================
// 10. Position + trail resolution (works for both data sources)
// ==========================================================================
function currentPositionOf(flight) {
    return flight.isLive ? [flight.lat, flight.lng] : interpolateCoords(flight.startCoords, flight.endCoords, flight.progress);
}

function pushTrailPoint(flight, pos) {
    if (flight.isLive) {
        const trail = liveTrails.get(flight.uid) || [];
        trail.push(pos);
        if (trail.length > TRAIL_LENGTH) trail.shift();
        liveTrails.set(flight.uid, trail);
        flight.trail = trail;
    } else {
        flight.trail.push(pos);
        if (flight.trail.length > TRAIL_LENGTH) flight.trail.shift();
    }
}

// ==========================================================================
// 11. Render loop
// ==========================================================================
function formatTime(date) {
    return date.toTimeString().slice(0, 8);
}

function etaMinutes(flight) {
    const remainingKm = flight.distanceKm * (1 - flight.progress);
    return Math.max(0, Math.round((remainingKm / flight.speed) * 60));
}

function updateRadarGrid() {
    activeMarkers.forEach(m => map.removeLayer(m));
    activeTrails.forEach(t => map.removeLayer(t));
    activeMarkers = [];
    activeTrails = [];

    const fleet = getActiveFleet();

    fleet.forEach(flight => {
        if (!flight.isLive && !paused) {
            const durationHours = flight.distanceKm / flight.speed;
            const incPerSecond = durationHours > 0 ? 1 / (durationHours * 3600) : 0.01;
            flight.progress += incPerSecond * TICK_SECONDS * speedMultiplier;
            if (flight.progress > 1) flight.progress = 0; // loop route
        }

        const currentPos = currentPositionOf(flight);
        pushTrailPoint(flight, currentPos);

        if (flight.trail.length > 1) {
            for (let i = 1; i < flight.trail.length; i++) {
                const segOpacity = (i / flight.trail.length) * 0.5;
                const seg = L.polyline([flight.trail[i - 1], flight.trail[i]], {
                    color: altitudeColor(flight.alt),
                    weight: 2,
                    opacity: segOpacity
                }).addTo(map);
                activeTrails.push(seg);
            }
        }

        const marker = L.marker(currentPos, { icon: buildAircraftIcon(flight) }).addTo(map);
        marker.bindPopup(`<b>TRGT: ${flight.id}</b><br>MODE: ${flight.isLive ? 'LIVE ADS-B' : 'EN-ROUTE (SIM)'}`);
        marker.on('click', () => selectFlight(flight.uid));
        activeMarkers.push(marker);
    });

    document.getElementById('track-count').textContent = fleet.length;

    const feedLabel = document.getElementById('feed-label');
    if (mode === 'live') {
        feedLabel.innerHTML = `LIVE OPENSKY FEED &middot; LAST SYNC <span id="last-updated">${formatTime(new Date())}</span>`;
    } else {
        feedLabel.innerHTML = `SIMULATED ADS-B FEED &middot; LAST SYNC <span id="last-updated">${formatTime(new Date())}</span>`;
    }

    updateStats(fleet);
    renderFlightList(fleet);
    renderTelemetry(getFlightByUid(selectedUid, fleet));
    renderEmergencyAlerts(fleet);
    maybeRecordHistory(fleet);
}

// ==========================================================================
// 11b. Emergency squawk alerts
// ==========================================================================
function renderEmergencyAlerts(fleet) {
    const el = document.getElementById('emergency-banner');
    const emergencies = fleet.filter(f => f.isEmergency);
    if (emergencies.length === 0) {
        el.classList.add('hidden');
        el.innerHTML = '';
        return;
    }
    el.classList.remove('hidden');
    el.innerHTML = emergencies
        .map(f => `&#9888; ${f.id} SQUAWKING ${f.squawk}`)
        .join(' &middot; ');
}

// ==========================================================================
// 12. Stats bar
// ==========================================================================
function updateStats(fleet) {
    if (fleet.length === 0) {
        document.getElementById('avg-alt').textContent = '--';
        document.getElementById('busiest-route').textContent = '--';
        return;
    }
    const avgAlt = Math.round(fleet.reduce((sum, f) => sum + f.alt, 0) / fleet.length);
    document.getElementById('avg-alt').textContent = `${avgAlt.toLocaleString()} FT`;

    if (mode === 'live') {
        // No fixed routes in live data — surface aircraft currently airborne instead.
        const airborne = fleet.filter(f => !f.onGround).length;
        document.getElementById('busiest-route').textContent = `${airborne} AIRBORNE`;
        return;
    }

    const routeCounts = {};
    fleet.forEach(f => {
        const key = `${f.origin}-${f.dest}`;
        routeCounts[key] = (routeCounts[key] || 0) + 1;
    });
    const busiest = Object.entries(routeCounts).sort((a, b) => b[1] - a[1])[0];
    document.getElementById('busiest-route').textContent = busiest ? busiest[0].replace('-', ' \u2192 ') : '--';
}

// ==========================================================================
// 12b. Session traffic trend — sampled every ~30s, persisted client-side
// ==========================================================================
const HISTORY_KEY = 'flightops_history_v1';
const HISTORY_SAMPLE_MS = 30000;
const HISTORY_MAX_POINTS = 60; // 30 min at 30s cadence
let lastHistorySampleAt = 0;

function loadHistory() {
    try {
        return JSON.parse(localStorage.getItem(HISTORY_KEY)) || [];
    } catch {
        return [];
    }
}

function saveHistory(history) {
    try {
        localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
    } catch {
        // storage unavailable (private browsing, quota) — trend just won't persist
    }
}

function maybeRecordHistory(fleet) {
    const now = Date.now();
    if (now - lastHistorySampleAt < HISTORY_SAMPLE_MS) return;
    lastHistorySampleAt = now;

    const avgAlt = fleet.length ? Math.round(fleet.reduce((s, f) => s + f.alt, 0) / fleet.length) : 0;
    const history = loadHistory();
    history.push({ t: now, count: fleet.length, avgAlt, mode });
    while (history.length > HISTORY_MAX_POINTS) history.shift();
    saveHistory(history);
    renderTrendChart(history);
}

function renderTrendChart(history = loadHistory()) {
    const svg = document.getElementById('trend-chart');
    if (!history.length) {
        svg.innerHTML = `<text x="8" y="34" fill="#6b7280" font-size="10">No samples yet — trend builds as you use the dashboard.</text>`;
        return;
    }
    const w = 280, h = 60, pad = 4;
    const counts = history.map(p => p.count);
    const maxCount = Math.max(1, ...counts);
    const stepX = history.length > 1 ? (w - pad * 2) / (history.length - 1) : 0;

    const points = history.map((p, i) => {
        const x = pad + i * stepX;
        const y = h - pad - (p.count / maxCount) * (h - pad * 2);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');

    const last = history[history.length - 1];
    svg.innerHTML = `
        <polyline points="${points}" fill="none" stroke="#10b981" stroke-width="1.5" />
        <text x="${pad}" y="10" fill="#6b7280" font-size="9">MAX ${maxCount}</text>
        <text x="${w - 60}" y="10" fill="#10b981" font-size="9">NOW ${last.count}</text>
    `;
}

// ==========================================================================
// 13. Flight list (sidebar)
// ==========================================================================
function getFlightByUid(uid, fleet = getActiveFleet()) {
    return fleet.find(f => f.uid === uid);
}

function selectFlight(uid) {
    selectedUid = uid;
    const flight = getFlightByUid(uid);
    if (flight) {
        map.panTo(currentPositionOf(flight));
    }
    renderFlightList(getActiveFleet());
    renderTelemetry(flight);
}

function renderFlightList(fleet) {
    const container = document.getElementById('flight-list');
    container.innerHTML = '';
    const filtered = fleet.filter(f => f.id.toLowerCase().includes(searchTerm.toLowerCase()));

    if (filtered.length === 0) {
        container.innerHTML = `<p class="dim-text">No tracks match "${searchTerm}".</p>`;
        return;
    }

    filtered.forEach(flight => {
        const row = document.createElement('div');
        row.className = 'flight-row' + (flight.uid === selectedUid ? ' selected' : '');
        const rightLabel = flight.isLive
            ? `${Math.round(flight.alt).toLocaleString()} FT`
            : `${flight.origin}&#8594;${flight.dest}`;
        row.innerHTML = `
            <span class="fr-alt-dot" style="background:${altitudeColor(flight.alt)}; box-shadow:0 0 4px ${altitudeColor(flight.alt)};"></span>
            <span class="fr-callsign">${flight.id}</span>
            <span class="fr-route">${rightLabel}</span>
        `;
        row.style.display = 'flex';
        row.style.gap = '8px';
        row.style.alignItems = 'center';
        row.addEventListener('click', () => selectFlight(flight.uid));
        container.appendChild(row);
    });
}

// ==========================================================================
// 14. Telemetry panel
// ==========================================================================
function renderTelemetry(flight) {
    const el = document.getElementById('telemetry-data');
    if (!flight) {
        el.innerHTML = `<p class="dim-text">Click an aircraft, or a row above, to view telemetry.</p>`;
        return;
    }

    if (flight.isLive) {
        const vertRate = flight.verticalRate;
        const vertLabel = vertRate == null ? 'N/A' : `${vertRate > 0 ? '+' : ''}${vertRate.toFixed(1)} M/S`;
        const lastContact = flight.lastContact ? new Date(flight.lastContact * 1000).toTimeString().slice(0, 8) : 'N/A';
        const routing = inferRouting(flight);
        const routingLabel = (routing.likelyOrigin || routing.likelyDestination)
            ? `${routing.likelyOrigin || '?'} &#10132; ${routing.likelyDestination || '?'} (est.)`
            : 'NO NEARBY AIRPORT MATCH';
        el.innerHTML = `
            <div class="telemetry-row"><span>CALLSIGN:</span><span class="green-text">${flight.id}</span></div>
            <div class="telemetry-row"><span>ORIGIN COUNTRY:</span><span>${flight.model}</span></div>
            <div class="telemetry-row"><span>ALTITUDE:</span><span>${flight.alt.toLocaleString()} FT</span></div>
            <div class="telemetry-row"><span>GROUND SPEED:</span><span>${flight.speed} KM/H</span></div>
            <div class="telemetry-row"><span>HEADING:</span><span>${Math.round(flight.heading)}&deg;</span></div>
            <div class="telemetry-row"><span>VERTICAL RATE:</span><span>${vertLabel}</span></div>
            <div class="telemetry-row"><span>STATUS:</span><span>${flight.onGround ? 'ON GROUND' : 'AIRBORNE'}</span></div>
            <div class="telemetry-row"><span>SQUAWK:</span><span class="${flight.isEmergency ? 'amber-text' : ''}">${flight.squawk || 'N/A'}${flight.isEmergency ? ' \u26A0 EMERGENCY' : ''}</span></div>
            <div class="telemetry-row"><span>INFERRED ROUTE:</span><span>${routingLabel}</span></div>
            <div class="telemetry-row"><span>LAST CONTACT:</span><span>${lastContact}</span></div>
        `;
        return;
    }

    const remainingKm = Math.round(flight.distanceKm * (1 - flight.progress));
    el.innerHTML = `
        <div class="telemetry-row"><span>CALLSIGN:</span><span class="green-text">${flight.id}</span></div>
        <div class="telemetry-row"><span>EQUIPMENT:</span><span>${flight.model}</span></div>
        <div class="telemetry-row"><span>ROUTING:</span><span>${flight.origin} &#10132; ${flight.dest}</span></div>
        <div class="telemetry-row"><span>ALTITUDE:</span><span>${flight.alt.toLocaleString()} FT</span></div>
        <div class="telemetry-row"><span>AIRSPEED:</span><span>${flight.speed} KM/H</span></div>
        <div class="telemetry-row"><span>HEADING:</span><span>${Math.round(flight.heading)}&deg;</span></div>
        <div class="telemetry-row"><span>DIST REMAIN:</span><span>${remainingKm.toLocaleString()} KM</span></div>
        <div class="telemetry-row"><span>ETA:</span><span>${etaMinutes(flight)} MIN</span></div>
        <div class="telemetry-row"><span>PROGRESS:</span><span>${Math.round(flight.progress * 100)}%</span></div>
    `;
}

// ==========================================================================
// 15. Data source toggle
// ==========================================================================
document.querySelectorAll('.mode-btn').forEach(btn => {
    btn.addEventListener('click', () => setMode(btn.dataset.mode));
});

// ==========================================================================
// 16. Time controls (simulated mode only)
// ==========================================================================
document.getElementById('btn-pause').addEventListener('click', (e) => {
    paused = !paused;
    e.target.classList.toggle('paused', paused);
    e.target.innerHTML = paused ? '&#9654;' : '&#10074;&#10074;';
    document.getElementById('sim-state').textContent = paused ? 'PAUSED' : 'ONLINE';
    document.getElementById('sim-state').className = paused ? 'value amber-text' : 'value green-text';
});

document.querySelectorAll('.speed-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        document.querySelectorAll('.speed-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        speedMultiplier = parseFloat(btn.dataset.speed);
    });
});

// ==========================================================================
// 16b. CSV export — snapshot of the currently active fleet
// ==========================================================================
function exportSnapshotCsv() {
    const fleet = getActiveFleet();
    if (fleet.length === 0) {
        alert('No tracks to export.');
        return;
    }
    const headers = ['callsign', 'mode', 'lat', 'lng', 'heading_deg', 'speed_kmh', 'altitude_ft', 'squawk', 'origin', 'destination', 'on_ground'];
    const rows = fleet.map(f => {
        const [lat, lng] = currentPositionOf(f);
        return [
            f.id,
            f.isLive ? 'live' : 'simulated',
            lat.toFixed(4),
            lng.toFixed(4),
            Math.round(f.heading),
            f.speed,
            Math.round(f.alt),
            f.squawk || '',
            f.origin || '',
            f.dest || '',
            f.onGround ? 'true' : 'false'
        ].join(',');
    });
    const csv = [headers.join(','), ...rows].join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `flightops-snapshot-${mode}-${Date.now()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
}

document.getElementById('export-csv').addEventListener('click', exportSnapshotCsv);

// ==========================================================================
// 17. Search / filter
// ==========================================================================
document.getElementById('flight-search').addEventListener('input', (e) => {
    searchTerm = e.target.value;
    renderFlightList(getActiveFleet());
});

// ==========================================================================
// 18. Add-flight form (simulated mode only)
// ==========================================================================
const originSelect = document.getElementById('af-origin');
const destSelect = document.getElementById('af-dest');
for (const code in airports) {
    originSelect.add(new Option(`${code} — ${airports[code].name}`, code));
    destSelect.add(new Option(`${code} — ${airports[code].name}`, code));
}
destSelect.selectedIndex = 1;

document.getElementById('toggle-add-flight').addEventListener('click', () => {
    document.getElementById('add-flight-form').classList.toggle('hidden');
});

document.getElementById('add-flight-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const origin = originSelect.value;
    const dest = destSelect.value;
    if (origin === dest) {
        alert('Origin and destination must differ.');
        return;
    }
    const newFlight = makeFlight({
        id: document.getElementById('af-callsign').value.toUpperCase(),
        model: document.getElementById('af-model').value,
        origin,
        dest,
        speed: parseFloat(document.getElementById('af-speed').value),
        alt: parseFloat(document.getElementById('af-alt').value),
        progress: 0
    });
    flightFleet.push(newFlight);
    selectFlight(newFlight.uid);
    e.target.reset();
    document.getElementById('af-speed').value = 800;
    document.getElementById('af-alt').value = 32000;
    document.getElementById('add-flight-form').classList.add('hidden');
});

// ==========================================================================
// 19. Kick off — default to simulated mode, mark its button active
// ==========================================================================
document.querySelector('.mode-btn[data-mode="simulated"]').classList.add('active');
renderTrendChart();
setInterval(() => { if (mode === 'simulated') updateRadarGrid(); }, TICK_SECONDS * 1000);
updateRadarGrid();
