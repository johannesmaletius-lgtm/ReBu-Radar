/* ReBu Radar – Live-Ansicht der RVV-Busse.
   Daten: Bahnland Bayern EFA (rapidJSON, per JSONP). Es gibt keine GPS-Daten der Busse:
   Die Position wird aus den (Echtzeit-)Zeiten an den Haltestellen und dem Linienverlauf berechnet. */
(function () {
  "use strict";

  var EFA = "https://bahnland-bayern.de/efa/";
  var BOUNDS = [[12.058, 48.982], [12.132, 49.032]];          // Uniklinikum bis Stadtamhof, ca. ±2 km
  var FALLBACK = { lon: 12.0996, lat: 49.0117, name: "Hauptbahnhof" };
  /* Knotenhaltestellen, über die alle Busse im Bereich gefunden werden */
  var HUBS = ["14052", "14080", "14031", "11090", "11030", "11010", "11060", "11160", "11011", "14006", "14056", "11190", "14072"]
    .map(function (x) { return "de:09362:" + x; });
  var BUS_CLASSES = { 5: 1, 6: 1, 7: 1, 10: 1, 11: 1, 19: 1 };
  var WALK = 75;                                                // m pro Minute

  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); };
  var pad = function (n) { return (n < 10 ? "0" : "") + n; };
  var hm = function (d) { return pad(d.getHours()) + ":" + pad(d.getMinutes()); };

  /* ---------- EFA per JSONP ---------- */
  var jn = 0;
  /* Weg 1: direkt per JSONP. Weg 2 (wenn der Browser das blockiert, z. B. durch einen Werbeblocker):
     über eine kleine Weiterleitung bei Supabase, die nur die Fahrplandaten durchreicht. */
  var PROXY = "https://pigismkfbvqqagltmxng.supabase.co/functions/v1/efa";
  var via = localStorage.getItem("rebu.via") || "direct", directFails = 0;
  function efa(ep, params) {
    params.outputFormat = "rapidJSON";
    params.coordOutputFormat = "WGS84[dd.ddddd]";
    var q = Object.keys(params).map(function (k) { return k + "=" + encodeURIComponent(params[k]); }).join("&");
    if (via === "proxy") return viaProxy(ep, q);
    return viaJsonp(ep, q).then(function (d) { directFails = 0; return d; }, function () {
      if (++directFails >= 2) { via = "proxy"; localStorage.setItem("rebu.via", "proxy"); }
      return viaProxy(ep, q);
    });
  }
  function viaProxy(ep, q) {
    var ctl = window.AbortController ? new AbortController() : null, t = ctl && setTimeout(function () { ctl.abort(); }, 20000);
    return fetch(PROXY + "?ep=" + ep + "&" + q, ctl ? { signal: ctl.signal } : {}).then(function (r) {
      clearTimeout(t);
      if (!r.ok) throw new Error("http " + r.status);
      return r.json();
    }, function (e) { clearTimeout(t); throw e; });
  }
  function viaJsonp(ep, q) {
    return new Promise(function (res, rej) {
      var name = "__efa" + (++jn), s = document.createElement("script"), t;
      function done() { clearTimeout(t); window[name] = function () {}; if (s.parentNode) s.parentNode.removeChild(s); }
      window[name] = function (d) { done(); res(d); };
      s.onerror = function () { done(); rej(new Error("load")); };
      t = setTimeout(function () { done(); rej(new Error("timeout")); }, 12000);
      s.src = EFA + ep + "?" + q + "&jsonp=" + name;
      document.head.appendChild(s);
    });
  }
  /* höchstens N Anfragen gleichzeitig */
  var queue = [], running = 0, MAXRUN = 4;
  function limited(fn) {
    return new Promise(function (res, rej) { queue.push([fn, res, rej]); pump(); });
  }
  function pump() {
    while (running < MAXRUN && queue.length) {
      var j = queue.shift(); running++;
      j[0]().then(j[1], j[2]).then(function () { running--; pump(); });
    }
  }

  /* Ortszeit Regensburg für EFA-Parameter */
  var fmt = new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  function efaDT(d) {
    var p = {}; fmt.formatToParts(d).forEach(function (x) { p[x.type] = x.value; });
    return { date: p.year + p.month + p.day, time: (p.hour === "24" ? "00" : p.hour) + p.minute };
  }

  /* ---------- Geometrie ---------- */
  function dist(a, b) {           // a, b = [lon, lat] → Meter
    var k = Math.cos((a[1] + b[1]) / 2 * Math.PI / 180) * 111320;
    var dx = (a[0] - b[0]) * k, dy = (a[1] - b[1]) * 110540;
    return Math.sqrt(dx * dx + dy * dy);
  }
  function bearing(a, b) {
    var k = Math.cos(a[1] * Math.PI / 180);
    return Math.atan2((b[0] - a[0]) * k, b[1] - a[1]) * 180 / Math.PI;
  }
  function inBounds(p, m) {
    m = m || 0;
    return p[0] > BOUNDS[0][0] - m && p[0] < BOUNDS[1][0] + m && p[1] > BOUNDS[0][1] - m && p[1] < BOUNDS[1][1] + m;
  }
  var ll = function (c) { return [c[1], c[0]]; };            // EFA [lat, lon] → [lon, lat]

  /* ---------- Lieblingslinien ---------- */
  var LINES = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15", "16", "17", "18",
    "21/24", "23", "26/27", "28", "30", "31", "32", "34", "38", "41", "42", "A", "N3"];
  var favs = null;
  try { favs = JSON.parse(localStorage.getItem("rebu.favs")); } catch (e) {}
  function isFav(l) { return !favs || !favs.length || favs.indexOf(l) >= 0; }
  function hasFavs() { return !!(favs && favs.length); }

  /* ---------- Fahrten ---------- */
  var trips = {};                 // key → trip
  function tripKey(t, dt) { return t.id + "|" + t.properties.tripCode + "|" + dt.date; }

  function parseTime(s) { return s ? new Date(s).getTime() : null; }

  /* Fahrtverlauf mit Koordinaten und Echtzeit laden */
  function loadTrip(trip) {
    return limited(function () {
      return efa("XML_STOPSEQCOORD_REQUEST", {
        line: trip.lineId, stop: trip.refStop, tripCode: trip.tripCode,
        date: trip.refDT.date, time: trip.refDT.time, useRealtime: 1, tStOTType: "all"
      });
    }).then(function (d) {
      var leg = d && d.leg;
      if (!leg || !leg.stopSequence || leg.stopSequence.length < 2) throw new Error("leer");
      buildTrip(trip, leg);
      trip.fetched = Date.now();
      return trip;
    });
  }

  function buildTrip(trip, leg) {
    var path = (leg.coords || []).map(ll);
    var delay = null, anyRt = false;
    var stops = leg.stopSequence.map(function (s) {
      var pa = parseTime(s.arrivalTimePlanned), pd = parseTime(s.departureTimePlanned);
      var ea = parseTime(s.arrivalTimeEstimated), ed = parseTime(s.departureTimeEstimated);
      if (ea || ed) { anyRt = true; delay = (ed || ea) - (ed ? pd : pa); }
      var plan = pd || pa;
      var est = ed || ea || (plan != null && delay != null ? plan + delay : null);
      return {
        id: (s.parent && s.parent.id) || s.id, name: s.name || (s.parent && s.parent.name) || "",
        p: ll(s.coord || (s.parent && s.parent.coord) || [0, 0]), plan: plan, t: est || plan, rt: !!(ea || ed)
      };
    });
    if (path.length < 2) path = stops.map(function (s) { return s.p; });
    // kumulierte Distanz entlang des Linienverlaufs
    var cum = [0];
    for (var i = 1; i < path.length; i++) cum.push(cum[i - 1] + dist(path[i - 1], path[i]));
    // Haltestellen dem Linienverlauf zuordnen (monoton)
    var from = 0;
    stops.forEach(function (s) {
      var best = from, bd = Infinity;
      for (var j = from; j < path.length; j++) {
        var dd = dist(path[j], s.p);
        if (dd < bd) { bd = dd; best = j; }
        if (dd > bd + 900) break;
      }
      s.idx = best; s.d = cum[best]; from = best;
    });
    // Zeiten nur auf Minuten genau: gleiche Zeiten nach Distanz verteilen
    for (var a = 0; a < stops.length - 1;) {
      var b = a + 1;
      while (b < stops.length && stops[b].t <= stops[a].t) b++;
      if (b > a + 1 && b < stops.length) {
        var span = stops[b].d - stops[a].d || 1, dt = stops[b].t - stops[a].t;
        for (var k = a + 1; k < b; k++) stops[k].t = stops[a].t + dt * (stops[k].d - stops[a].d) / span;
      } else if (b > a + 1) {
        for (var k2 = a + 1; k2 < b; k2++) stops[k2].t = stops[a].t + 30000 * (k2 - a);
      }
      a = b;
    }
    var tr = leg.transportation || {};
    trip.line = trip.line || tr.number;
    trip.dest = trip.dest || cleanDest(tr.destination && tr.destination.name);
    trip.stops = stops; trip.path = path; trip.cum = cum; trip.rt = anyRt;
    trip.start = stops[0].t; trip.end = stops[stops.length - 1].t;
  }

  function cleanDest(s) { return String(s || "").replace(/\s*-\s*weiter als Linie.*$/i, "").replace(/\s+via\s+.*$/i, ""); }

  function pointAt(trip, d) {
    var c = trip.cum, p = trip.path, lo = 0, hi = c.length - 1;
    if (d <= 0) return { p: p[0], b: bearing(p[0], p[1]) };
    if (d >= c[hi]) return { p: p[hi], b: bearing(p[hi - 1], p[hi]) };
    while (hi - lo > 1) { var m = (lo + hi) >> 1; if (c[m] <= d) lo = m; else hi = m; }
    var f = (d - c[lo]) / ((c[hi] - c[lo]) || 1);
    return { p: [p[lo][0] + (p[hi][0] - p[lo][0]) * f, p[lo][1] + (p[hi][1] - p[lo][1]) * f], b: bearing(p[lo], p[hi]) };
  }

  /* Wo ist der Bus zum Zeitpunkt t? */
  function locate(trip, t) {
    var s = trip.stops;
    if (!s) return null;
    if (t < s[0].t) return { state: "wait", seg: -1, p: s[0].p, b: 0, d: s[0].d };
    if (t >= s[s.length - 1].t) return { state: "done", seg: s.length - 1, p: s[s.length - 1].p, b: 0, d: s[s.length - 1].d };
    for (var i = 0; i < s.length - 1; i++) {
      if (t < s[i + 1].t) {
        var f = (t - s[i].t) / (s[i + 1].t - s[i].t);
        f = 0.35 * f + 0.65 * (f * f * (3 - 2 * f));      // anfahren und abbremsen
        var d = s[i].d + (s[i + 1].d - s[i].d) * f, q = pointAt(trip, d);
        return { state: "drive", seg: i, f: f, p: q.p, b: q.b, d: d };
      }
    }
    return null;
  }

  /* ---------- Karte ---------- */
  /* Eigener Kartenstil auf OpenFreeMap-Vektordaten: graustufig, ruhig, Straßen hell, Wasser kaum sichtbar */
  function mapStyle() {
    var poly = ["match", ["geometry-type"], ["MultiPolygon", "Polygon"], true, false];
    var lineG = ["match", ["geometry-type"], ["LineString", "MultiLineString"], true, false];
    var w = function (a, b, c) { return ["interpolate", ["exponential", 1.6], ["zoom"], 12, a, 15, b, 18, c]; };
    var roads = function (classes) { return ["all", lineG, ["match", ["get", "class"], classes, true, false], ["!=", ["get", "brunnel"], "tunnel"]]; };
    return {
      version: 8,
      glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
      sources: { omt: { type: "vector", url: "https://tiles.openfreemap.org/planet", attribution: "© OpenMapTiles © OpenStreetMap · OpenFreeMap · Daten: Bahnland Bayern / RVV" } },
      layers: [
        { id: "bg", type: "background", paint: { "background-color": "#0d0d0c" } },
        { id: "park", type: "fill", source: "omt", "source-layer": "landcover", filter: ["all", poly, ["match", ["get", "class"], ["grass", "wood"], true, false]], paint: { "fill-color": "#121311" } },
        { id: "park2", type: "fill", source: "omt", "source-layer": "landuse", filter: ["all", poly, ["match", ["get", "class"], ["park", "cemetery", "pitch"], true, false]], paint: { "fill-color": "#121311" } },
        { id: "water", type: "fill", source: "omt", "source-layer": "water", filter: ["all", poly, ["!=", ["get", "brunnel"], "tunnel"]], paint: { "fill-color": "#1b1c1a" } },
        { id: "waterway", type: "line", source: "omt", "source-layer": "waterway", filter: lineG, paint: { "line-color": "#1b1c1a", "line-width": 1.2 } },
        { id: "building", type: "fill", source: "omt", "source-layer": "building", minzoom: 14, filter: poly,
          paint: { "fill-color": "#151514", "fill-outline-color": "#1f1f1d", "fill-opacity": ["interpolate", ["linear"], ["zoom"], 14, 0, 15, 1] } },
        { id: "path", type: "line", source: "omt", "source-layer": "transportation", minzoom: 15, filter: roads(["path"]),
          paint: { "line-color": "#262624", "line-width": 0.8, "line-dasharray": [2, 2] } },
        { id: "rail", type: "line", source: "omt", "source-layer": "transportation", filter: roads(["rail", "transit"]),
          paint: { "line-color": "#3a3936", "line-width": 1, "line-dasharray": [3, 3] } },
        { id: "minor", type: "line", source: "omt", "source-layer": "transportation", filter: roads(["minor", "service"]),
          layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#2c2c2a", "line-width": w(0.4, 2.2, 9) } },
        { id: "major", type: "line", source: "omt", "source-layer": "transportation", filter: roads(["primary", "secondary", "tertiary", "trunk"]),
          layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#454441", "line-width": w(0.9, 3.6, 14) } },
        { id: "motorway", type: "line", source: "omt", "source-layer": "transportation", filter: roads(["motorway"]),
          layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#55534f", "line-width": w(1.2, 4, 14) } },
        { id: "bridge", type: "line", source: "omt", "source-layer": "transportation", filter: ["all", lineG, ["==", ["get", "brunnel"], "bridge"], ["match", ["get", "class"], ["primary", "secondary", "tertiary", "minor", "path", "service"], true, false]],
          layout: { "line-cap": "butt" }, paint: { "line-color": "#4d4c48", "line-width": w(0.8, 3, 10) } },
        { id: "water-name", type: "symbol", source: "omt", "source-layer": "water_name", filter: lineG,
          layout: { "text-field": ["get", "name"], "text-font": ["Noto Sans Regular"], "text-size": 11, "symbol-placement": "line", "text-letter-spacing": 0.4 },
          paint: { "text-color": "#5d5c57" } },
        { id: "street-name", type: "symbol", source: "omt", "source-layer": "transportation_name", minzoom: 15, filter: lineG,
          layout: { "text-field": ["get", "name"], "text-font": ["Noto Sans Regular"], "text-size": ["interpolate", ["linear"], ["zoom"], 15, 9, 18, 12], "symbol-placement": "line" },
          paint: { "text-color": "#77756f", "text-halo-color": "#0d0d0c", "text-halo-width": 1.4 } },
        { id: "suburb", type: "symbol", source: "omt", "source-layer": "place", maxzoom: 15.5, filter: ["match", ["get", "class"], ["suburb", "quarter", "neighbourhood"], true, false],
          layout: { "text-field": ["upcase", ["get", "name"]], "text-font": ["Noto Sans Regular"], "text-size": 10, "text-letter-spacing": 0.25 },
          paint: { "text-color": "#6a6964", "text-halo-color": "#0d0d0c", "text-halo-width": 1 } }
      ]
    };
  }

  var map = new maplibregl.Map({
    container: "map",
    style: mapStyle(),
    bounds: BOUNDS, maxBounds: [[BOUNDS[0][0] - 0.02, BOUNDS[0][1] - 0.012], [BOUNDS[1][0] + 0.02, BOUNDS[1][1] + 0.012]],
    minZoom: 12.5, maxZoom: 18.5, attributionControl: { compact: false }, pitchWithRotate: false, dragRotate: false
  });
  map.touchZoomRotate.disableRotation();

  var mapReady = new Promise(function (res) { map.on("load", res); });
  /* Busgröße folgt dem Zoom (12 m Bus, leicht übertrieben, damit man ihn gut sieht) */
  var curL = 40;
  function busSize() {
    var mpp = 40075016 * Math.cos(map.getCenter().lat * Math.PI / 180) / (512 * Math.pow(2, map.getZoom()));
    var L = Math.max(30, Math.min(64, 12 / mpp * 1.7));
    curL = L;
    document.documentElement.style.setProperty("--busL", L.toFixed(1) + "px");
    
  }
  map.on("zoom", busSize); map.on("load", busSize);
  mapReady.then(function () {
    map.addSource("route", { type: "geojson", data: fc([]) });
    map.addSource("routeDone", { type: "geojson", data: fc([]) });
    map.addSource("routeStops", { type: "geojson", data: fc([]) });
    map.addSource("stops", { type: "geojson", data: fc(window.STOPS.map(function (s) {
      return { type: "Feature", properties: { id: "de:09362:" + s[0], name: s[1] }, geometry: { type: "Point", coordinates: [s[2], s[3]] } };
    })) });
    map.addLayer({ id: "stops", type: "circle", source: "stops", paint: {
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 13, 1.4, 16, 3.5], "circle-color": "#0b0b0a",
      "circle-stroke-color": "rgba(242,239,230,.55)", "circle-stroke-width": 1 } });
    map.addLayer({ id: "route-glow", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#d4ff3a", "line-width": 14, "line-blur": 12, "line-opacity": .35 } });
    map.addLayer({ id: "route", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#d4ff3a", "line-width": 3.5 } });
    map.addLayer({ id: "route-done", type: "line", source: "routeDone", layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "rgba(242,239,230,.35)", "line-width": 2, "line-dasharray": [1, 2] } });
    map.addLayer({ id: "route-stops", type: "circle", source: "routeStops", paint: {
      "circle-radius": 4, "circle-color": "#0b0b0a", "circle-stroke-color": "#d4ff3a", "circle-stroke-width": 1.6 } });

    // unsichtbare, größere Trefferfläche, damit man die kleinen Punkte gut antippen kann
    map.addLayer({ id: "stops-hit", type: "circle", source: "stops", paint: { "circle-radius": 14, "circle-opacity": 0 } });
    map.addLayer({ id: "stop-sel", type: "circle", source: "stops", filter: ["==", ["get", "id"], ""], paint: {
      "circle-radius": 6, "circle-color": "#0b0b0a", "circle-stroke-color": "#f2efe6", "circle-stroke-width": 2 } });
    map.on("click", "stops-hit", function (e) {
      var f = e.features[0], c = f.geometry.coordinates;
      e.originalEvent.__stop = true;
      if (mode === "near") setOrigin({ lon: c[0], lat: c[1], name: f.properties.name, stopId: f.properties.id, manual: true });
      else showStop({ lon: c[0], lat: c[1], name: f.properties.name, stopId: f.properties.id, manual: true }, true);
    });
    map.on("click", function (e) { if (!e.originalEvent.__stop && stopBubble && !stopBubble.keep) hideStop(); });
    map.on("mouseenter", "stops-hit", function () { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", "stops-hit", function () { map.getCanvas().style.cursor = ""; });
  });
  function fc(f) { return { type: "FeatureCollection", features: f }; }
  function line(coords) { return { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: coords } }; }

  /* ---------- Zustand ---------- */
  var mode = "near";              // near | all | track
  var me = null;                  // echter Standort
  var origin = null;              // Ausgangspunkt für Abfahrten
  var follow = null;              // verfolgte Fahrt
  var meMarker = null, originMarker = null;
  var markers = {};               // key → maplibregl.Marker

  /* ---------- Standort ---------- */
  function startGeo() {
    if (!navigator.geolocation) { setOrigin(fallback("Kein Standortzugriff")); return; }
    var first = true;
    navigator.geolocation.watchPosition(function (pos) {
      me = { lon: pos.coords.longitude, lat: pos.coords.latitude, acc: pos.coords.accuracy };
      drawMe();
      if (first) {
        first = false;
        if (inBounds([me.lon, me.lat], 0.01)) setOrigin({ lon: me.lon, lat: me.lat, name: "deinem Standort" });
        else setOrigin(fallback("Du bist außerhalb des Bereichs"));
      } else if (origin && !origin.manual && origin.isMe) {
        origin.lon = me.lon; origin.lat = me.lat;
      }
    }, function () {
      if (first) { first = false; setOrigin(fallback("Standort nicht freigegeben")); }
    }, { enableHighAccuracy: true, maximumAge: 15000, timeout: 12000 });
  }
  function fallback(why) { return { lon: FALLBACK.lon, lat: FALLBACK.lat, name: FALLBACK.name, note: why, manual: true }; }

  function drawMe() {
    if (!me) return;
    if (!meMarker) {
      var el = document.createElement("div"); el.className = "me";
      meMarker = new maplibregl.Marker({ element: el }).setLngLat([me.lon, me.lat]).addTo(map);
    } else meMarker.setLngLat([me.lon, me.lat]);
  }

  $("btnLocate").onclick = function () {
    if (me && inBounds([me.lon, me.lat], 0.01)) {
      setOrigin({ lon: me.lon, lat: me.lat, name: "deinem Standort" });
      map.easeTo({ center: [me.lon, me.lat], zoom: 16 });
    } else startGeo();
  };

  /* Namensschild einer Haltestelle */
  var stopBubble = null;
  function showStop(o, withButton) {
    hideStop();
    var el = document.createElement("div"); el.className = "stoplbl";
    el.innerHTML = "<b>" + esc(o.name) + "</b>" + (withButton ? '<button class="mono">Abfahrten →</button>' : "");
    if (withButton) el.querySelector("button").onclick = function (ev) { ev.stopPropagation(); setOrigin(o); };
    el.onclick = function (ev) { ev.stopPropagation(); };
    stopBubble = new maplibregl.Marker({ element: el, anchor: "bottom", offset: [0, -9] }).setLngLat([o.lon, o.lat]).addTo(map);
    stopBubble.keep = !withButton;
    if (map.getLayer("stop-sel")) map.setFilter("stop-sel", ["==", ["get", "id"], o.stopId || ""]);
  }
  function hideStop() {
    if (stopBubble) { stopBubble.remove(); stopBubble = null; }
    if (map.getLayer("stop-sel")) map.setFilter("stop-sel", ["==", ["get", "id"], ""]);
  }

  function setOrigin(o) {
    o.isMe = !o.manual;
    origin = o;
    if (o.manual) showStop(o, false); else hideStop();
    if (mode !== "near") setMode("near");
    map.easeTo({ center: [o.lon, o.lat], zoom: 15.6, offset: [0, -window.innerHeight * 0.18], duration: 900 });
    loadNear();
  }

  /* ---------- Abfahrten in der Nähe ---------- */
  var nearList = [], nearTimer = null;
  function nearbyStops(o) {
    var p = [o.lon, o.lat];
    if (o.stopId) return [{ id: o.stopId, name: o.name, dist: 0 }];
    return window.STOPS.map(function (s) { return { id: "de:09362:" + s[0], name: s[1], dist: dist(p, [s[2], s[3]]) }; })
      .sort(function (a, b) { return a.dist - b.dist; })
      .filter(function (s, i) { return i < 3 || s.dist < 600; }).slice(0, 5);
  }

  var nearState = "wait";          // wait | load | ok | err
  function fetchStop(s, retry) {
    return limited(function () {
      return efa("XML_DM_REQUEST", { type_dm: "stop", name_dm: s.id, mode: "direct", useRealtime: 1, limit: 30, useProxFootSearch: 0 });
    }).then(function (d) {
      var out = [];
      (d && d.stopEvents || []).forEach(function (e) {
        try {
          var t = e.transportation;
          if (!t || !t.product || !BUS_CLASSES[t.product.class] || !e.departureTimePlanned) return;
          out.push(depFromEvent(e, s));
        } catch (err) { /* einzelnen kaputten Eintrag überspringen */ }
      });
      return { ok: true, list: out };
    }).catch(function () {
      return retry ? fetchStop(s, false) : { ok: false, list: [] };
    });
  }

  function loadNear() {
    clearTimeout(nearTimer);
    var o = origin; if (!o) return;
    var st = nearbyStops(o);
    $("nearSub").textContent = (o.note ? o.note + " · " : "") + "ab " + (o.stopId ? o.name : st.map(function (s) { return s.name; }).join(", "));
    if (!nearList.length) { nearState = "load"; renderNear(); }
    Promise.all(st.map(function (s) { return fetchStop(s, true); })).then(function (res) {
      if (o !== origin) return;
      var okCount = res.filter(function (r) { return r.ok; }).length;
      var all = [].concat.apply([], res.map(function (r) { return r.list; })), seen = {}, perDir = {};
      var now = Date.now();
      all = all.filter(function (x) {
        if (x.real < now - 20000 || seen[x.key]) return false;
        seen[x.key] = 1; return true;
      }).sort(function (a, b) { return a.real - b.real; });
      // pro Linie und Ziel höchstens 2
      all = all.filter(function (x) { var k = x.line + x.dest; perDir[k] = (perDir[k] || 0) + 1; return perDir[k] <= 2; });
      if (okCount === 0) { nearState = "err"; if (!nearList.length) renderNear(); nearTimer = setTimeout(loadNear, 10000); return; }
      var mine = all.filter(function (x) { return isFav(x.line); }), other = all.filter(function (x) { return !isFav(x.line); });
      nearList = hasFavs() ? mine.slice(0, 10).concat(other.slice(0, 6)) : all.slice(0, 14);
      nearState = "ok";
      renderNear();
      nearTimer = setTimeout(loadNear, 30000);
    });
  }

  function depFromEvent(e, s) {
    var t = e.transportation, plan = parseTime(e.departureTimePlanned), est = parseTime(e.departureTimeEstimated);
    var stopId = (e.location.parent && e.location.parent.id) || s.id;
    var dt = efaDT(new Date(plan));
    return {
      key: tripKey(t, dt), line: t.number, lineId: t.id, tripCode: t.properties.tripCode, dest: cleanDest(t.destination && t.destination.name),
      stopId: stopId, stopName: s.name, stopP: ll(e.location.coord || [0, 0]), walk: s.dist, plan: plan, real: est || plan, rt: !!est, refDT: dt
    };
  }

  function minsHtml(ms) {
    var m = Math.round(ms / 60000);
    return m <= 0 ? "jetzt" : m < 60 ? m + "<small>Min</small>" : hm(new Date(Date.now() + ms));
  }

  function renderNear() {
    if (!nearList.length) {
      $("deps").innerHTML = '<li class="empty">' + (nearState === "wait" ? "Warte auf deinen Standort …" : nearState === "load" ? "Lade Abfahrten …" :
        nearState === "err" ? "RVV-Daten gerade nicht erreichbar – neuer Versuch läuft …" : "Gerade keine Busabfahrten.") + "</li>";
      return;
    }
    var now = Date.now(), split = false, anyFav = false;
    $("deps").innerHTML = nearList.map(function (x, i) {
      var head = "";
      if (hasFavs()) {
        if (i === 0) head = '<li class="sec">' + (isFav(x.line) ? "Deine Linien" : "Deine Linien fahren hier gerade nicht") + "</li>";
        if (isFav(x.line)) anyFav = true;
        if (!isFav(x.line) && !split) { split = true; if (anyFav) head += '<li class="sec">Andere Linien</li>'; }
      }
      var left = x.real - now, late = Math.round((x.real - x.plan) / 60000);
      var w = x.walk ? " · " + Math.max(1, Math.round(x.walk / WALK)) + " Min zu Fuß" : "";
      return head + '<li data-i="' + i + '"' + (hasFavs() && !isFav(x.line) ? ' class="other"' : "") + '><span class="badge">' + esc(x.line) + '</span><div class="d"><b>' + esc(x.dest) + '</b><span>' + esc(x.stopName) + w +
        " · " + hm(new Date(x.plan)) + (x.rt ? "" : " · Plan") + '</span></div><div class="m num' + (left < 120000 ? " now" : "") + '">' + minsHtml(left) +
        (late > 0 ? '<span class="late">+' + late + ' Min</span>' : "") + "</div></li>";
    }).join("");
  }
  $("deps").onclick = function (e) {
    var li = e.target.closest("li[data-i]"); if (!li) return;
    var x = nearList[+li.getAttribute("data-i")]; if (x) startTrack(x);
  };

  /* ---------- Tracker ---------- */
  var trackTimer = null;
  function startTrack(x) {
    var trip = trips[x.key] || (trips[x.key] = { key: x.key, line: x.line, lineId: x.lineId, tripCode: x.tripCode, dest: x.dest, refStop: x.stopId, refDT: x.refDT });
    follow = { trip: trip, dep: x, fitted: false };
    setMode("track");
    $("tLine").textContent = x.line; $("tDest").textContent = x.dest; $("tFrom").textContent = "ab " + x.stopName + " · " + hm(new Date(x.plan));
    $("tEta").textContent = "…"; $("tUnit").textContent = ""; $("tInfo").textContent = "Fahrtverlauf wird geladen …"; $("tSeq").innerHTML = ""; $("tWalk").textContent = "";
    refreshTrack();
  }
  function refreshTrack() {
    clearTimeout(trackTimer);
    if (!follow) return;
    var f = follow;
    loadTrip(f.trip).then(function () {
      if (f !== follow) return;
      drawRoute(f.trip);
      if (!f.fitted) { f.fitted = true; fitTrack(); }
    }).catch(function () {
      if (f === follow && !f.trip.stops) $("tInfo").textContent = "Fahrtverlauf gerade nicht verfügbar.";
    }).then(function () { if (f === follow) trackTimer = setTimeout(refreshTrack, 20000); });
  }
  function myStopIndex(trip) {
    var id = follow.dep.stopId;
    for (var i = 0; i < trip.stops.length; i++) if (trip.stops[i].id === id) return i;
    var best = 0, bd = Infinity;
    trip.stops.forEach(function (s, i) { var d = dist(s.p, follow.dep.stopP); if (d < bd) { bd = d; best = i; } });
    return best;
  }
  function fitTrack() {
    var trip = follow.trip, pos = locate(trip, Date.now()), mi = myStopIndex(trip);
    var pts = [trip.stops[mi].p, pos ? pos.p : trip.stops[0].p];
    if (me) pts.push([me.lon, me.lat]);
    var b = pts.reduce(function (b, p) { return [[Math.min(b[0][0], p[0]), Math.min(b[0][1], p[1])], [Math.max(b[1][0], p[0]), Math.max(b[1][1], p[1])]]; }, [pts[0], pts[0]]);
    var wide = window.innerWidth >= 900;
    map.fitBounds(b, { padding: wide ? { top: 120, bottom: 80, left: 460, right: 80 } : { top: 110, bottom: window.innerHeight * 0.5 + 30, left: 50, right: 50 }, maxZoom: 16.5, duration: 1000 });
  }
  function drawRoute(trip) {
    mapReady.then(function () {
      map.getSource("route").setData(fc([line(trip.path)]));
      map.getSource("routeStops").setData(fc(trip.stops.map(function (s) {
        return { type: "Feature", properties: { name: s.name }, geometry: { type: "Point", coordinates: s.p } };
      })));
    });
  }
  function clearRoute() {
    mapReady.then(function () {
      ["route", "routeDone", "routeStops"].forEach(function (id) { map.getSource(id).setData(fc([])); });
    });
  }

  var lastSeqHtml = "";
  function renderTrack(now) {
    var trip = follow.trip; if (!trip.stops) return;
    var pos = locate(trip, now), mi = myStopIndex(trip), my = trip.stops[mi];
    var left = my.t - now, seg = pos ? pos.seg : -1;
    var passed = pos && (pos.state === "done" || seg >= mi);
    if (passed) { $("tEta").textContent = "weg"; $("tUnit").textContent = ""; }
    else {
      var m = Math.floor(left / 60000), sec = Math.max(0, Math.floor(left / 1000) % 60);
      if (left < 60000) { $("tEta").textContent = Math.max(0, Math.round(left / 1000)); $("tUnit").textContent = "Sek"; }
      else if (m < 60) { $("tEta").textContent = m + ":" + pad(sec); $("tUnit").textContent = "Min"; }
      else { $("tEta").textContent = hm(new Date(my.t)); $("tUnit").textContent = "Uhr"; }
    }
    var info;
    if (!pos) info = "–";
    else if (passed) info = "Der Bus hat " + my.name + " schon verlassen.";
    else if (pos.state === "wait") info = "Startet " + hm(new Date(trip.stops[0].t)) + " an " + trip.stops[0].name + " · " + mi + " Haltestellen bis " + my.name;
    else {
      var n = mi - seg - 1, mdist = Math.max(0, my.d - pos.d);
      info = (n <= 0 ? "Nächster Halt: " + my.name : "Noch " + n + " Halt" + (n === 1 ? "" : "e") + " bis " + my.name) + " · " + (mdist > 950 ? (mdist / 1000).toFixed(1) + " km" : Math.round(mdist / 10) * 10 + " m") + " entfernt";
    }
    var late = Math.round((my.t - my.plan) / 60000);
    info += trip.rt ? (late > 0 ? " · +" + late + " Min Verspätung" : " · pünktlich") : " · nach Fahrplan";
    $("tInfo").textContent = info;

    // Fußweg
    var w = $("tWalk");
    if (me && !passed && inBounds([me.lon, me.lat], 0.01)) {
      var wm = Math.max(1, Math.round(dist([me.lon, me.lat], my.p) / WALK)), go = Math.floor((left - wm * 60000) / 60000);
      w.textContent = wm + " Min zu Fuß · " + (go <= 0 ? "jetzt losgehen" : "losgehen in " + go + " Min");
      w.className = "walk mono" + (go <= 1 ? " go" : "");
    } else w.textContent = "";

    // Haltestellenliste ab 2 vor der Busposition
    var from = Math.max(0, Math.min(seg, mi) - 1), to = Math.min(trip.stops.length - 1, Math.max(mi + 3, seg + 3));
    var h = "";
    for (var i = from; i <= to; i++) {
      var s = trip.stops[i], cls = [];
      if (pos && i <= seg) cls.push("past");
      if (pos && i === seg && pos.state !== "done") cls.push("bus");
      if (i === mi) cls.push("mine");
      h += '<li class="' + cls.join(" ") + '">' + esc(s.name) + "<span>" + hm(new Date(s.t)) + "</span></li>";
    }
    if (h !== lastSeqHtml) { $("tSeq").innerHTML = h; lastSeqHtml = h; }

    // gefahrener Teil der Strecke
    if (pos && pos.state === "drive") {
      var cut = [], c = trip.cum;
      for (var k = 0; k < trip.path.length && c[k] < pos.d; k++) cut.push(trip.path[k]);
      cut.push(pos.p);
      if (cut.length > 1 && map.getSource("routeDone")) map.getSource("routeDone").setData(fc([line(cut)]));
    }
  }

  $("btnBack").onclick = function () { setMode(lastList); };

  /* ---------- Alle Busse ---------- */
  var allTimer = null, hidden = {}, freshLines = {};
  function isHidden(l) { return hidden[l] !== undefined ? hidden[l] : (hasFavs() && favs.indexOf(l) < 0); }
  function loadAll() {
    clearTimeout(allTimer);
    var since = efaDT(new Date(Date.now() - 12 * 60000)), now = Date.now();
    Promise.all(HUBS.map(function (id) {
      return limited(function () {
        return efa("XML_DM_REQUEST", { type_dm: "stop", name_dm: id, mode: "direct", useRealtime: 1, limit: 40, itdDate: since.date, itdTime: since.time, useProxFootSearch: 0 });
      }).then(function (d) { return d.stopEvents || []; }).catch(function () { return []; });
    })).then(function (lists) {
      var fresh = {};
      freshLines = {};
      [].concat.apply([], lists).forEach(function (e) {
        var t = e.transportation; if (!t || !BUS_CLASSES[t.product.class]) return;
        var plan = parseTime(e.departureTimePlanned), real = parseTime(e.departureTimeEstimated) || plan;
        if (real < now - 14 * 60000 || real > now + 14 * 60000) return;
        var dt = efaDT(new Date(plan)), key = tripKey(t, dt);
        if (fresh[key]) return;
        fresh[key] = 1;
        freshLines[t.number] = (freshLines[t.number] || 0) + 1;
        if (!trips[key]) trips[key] = { key: key, line: t.number, lineId: t.id, tripCode: t.properties.tripCode, dest: cleanDest(t.destination && t.destination.name),
          refStop: (e.location.parent && e.location.parent.id) || id0(e), refDT: dt };
      });
      // Fahrtverläufe laden bzw. alle 60 s auffrischen
      var jobs = Object.keys(trips).filter(function (k) {
        var tr = trips[k];
        if (tr.fetched && tr.end < now - 2 * 60000) return false;
        if (isHidden(tr.line) && (!follow || follow.trip !== tr)) return false;
        return (fresh[k] || active(tr, now)) && (!tr.fetched || now - tr.fetched > 60000) && !tr.loading;
      }).sort(function (x, y) { return (isFav(trips[x].line) ? 0 : 1) - (isFav(trips[y].line) ? 0 : 1); }).map(function (k) {
        var tr = trips[k]; tr.loading = true;
        return loadTrip(tr).catch(function () { tr.fetched = Date.now(); tr.failed = true; }).then(function () { tr.loading = false; });
      });
      Promise.all(jobs).then(function () { allTimer = setTimeout(loadAll, 30000); });
      // alte Fahrten entfernen
      Object.keys(trips).forEach(function (k) {
        var tr = trips[k];
        if (tr.fetched && tr.end && tr.end < now - 10 * 60000 && (!follow || follow.trip !== tr)) delete trips[k];
      });
    });
  }
  function id0(e) { return String(e.location.id).split(":").slice(0, 3).join(":"); }
  function active(tr, now) { return tr.stops && tr.start < now + 10 * 60000 && tr.end > now - 60000; }

  function renderLines(vis) {
    var by = {};
    Object.keys(freshLines).forEach(function (l) { by[l] = 0; });
    vis.forEach(function (tr) { by[tr.line] = (by[tr.line] || 0) + 1; });
    var ls = Object.keys(by).sort(function (a, b) { return (isFav(b) ? 1 : 0) - (isFav(a) ? 1 : 0) || (parseInt(a, 10) || 999) - (parseInt(b, 10) || 999) || a.localeCompare(b); });
    var shown = vis.filter(function (tr) { return !isHidden(tr.line); }).length;
    $("allCount").innerHTML = shown + ' <span style="font-weight:300">' + (shown === 1 ? "Bus" : "Busse") + "</span>";
    $("allSub").textContent = hasFavs() ? "Deine Linien zuerst · weitere Linien zum Einblenden antippen" : "Busse zwischen Uniklinikum und Stadtamhof";
    var h = ls.map(function (l) {
      return '<button class="chip' + (isHidden(l) ? " off" : "") + (hasFavs() && favs.indexOf(l) >= 0 ? " fav" : "") + '" data-l="' + esc(l) + '"><span class="badge">' + esc(l) + "</span>" + (isHidden(l) ? "" : by[l] || "…") + "</button>";
    }).join("");
    if ($("lines").innerHTML !== h) $("lines").innerHTML = h;
  }
  $("lines").onclick = function (e) {
    var b = e.target.closest("[data-l]"); if (!b) return;
    var l = b.getAttribute("data-l"); hidden[l] = !isHidden(l);
    if (!hidden[l]) loadAll();
  };

  /* ---------- Busmarker ---------- */
  function markerFor(tr) {
    var m = markers[tr.key];
    if (!m) {
      var el = document.createElement("div"); el.className = "bus";
      el.innerHTML = '<span class="lead"></span><span class="dir"><svg class="bt" viewBox="0 0 64 240"><use href="#busTop"/></svg></span><span class="pill' + (String(tr.line).length > 2 ? " long" : "") + '">' + esc(tr.line) + "</span>";
      el.onclick = function (ev) {
        ev.stopPropagation();
        var s0 = tr.stops, pos = locate(tr, Date.now());
        // als Ziel-Haltestelle: nächster Halt vor dem Bus, oder deine nächstgelegene Haltestelle auf der Linie
        var idx = pos ? Math.min(s0.length - 1, pos.seg + 1) : 0;
        if (me) {
          var bd = Infinity;
          s0.forEach(function (s, i) { if (pos && i <= pos.seg) return; var d = dist(s.p, [me.lon, me.lat]); if (d < bd) { bd = d; idx = i; } });
        }
        var st = s0[idx];
        startTrack({ key: tr.key, line: tr.line, lineId: tr.lineId, tripCode: tr.tripCode, dest: tr.dest, stopId: st.id, stopName: st.name, stopP: st.p,
          plan: st.plan, real: st.t, refDT: tr.refDT, walk: me ? dist(st.p, [me.lon, me.lat]) : 0 });
      };
      m = markers[tr.key] = { mk: new maplibregl.Marker({ element: el, anchor: "center" }).setLngLat([0, 0]).addTo(map), el: el, lead: el.firstChild, dir: el.children[1], cls: "" };
    }
    return m;
  }

  function drawBuses(now) {
    var vis = [], want = {}, placed = [];
    var sel = follow && follow.trip;
    Object.keys(trips).forEach(function (k) {
      var tr = trips[k];
      if (!tr.stops) return;
      var isSel = tr === sel && mode === "track";
      if (mode === "near" && !isSel) return;
      if (mode === "track" && !isSel) return;
      var pos = locate(tr, now);
      if (!pos || pos.state === "done") return;
      if (pos.state === "wait" && !isSel && tr.start - now > 4 * 60000) return;
      if (!isSel && !inBounds(pos.p)) return;
      if (mode === "all") vis.push(tr);
      if (mode === "all" && isHidden(tr.line)) return;
      want[k] = 1;
      var m = markerFor(tr);
      m.mk.setLngLat(pos.p);
      m.dir.style.transform = "rotate(" + pos.b + "deg)";
      var cls = "bus" + (pos.state === "wait" ? " wait" : "") + (isSel ? " sel" : "");
      if (cls !== m.cls) { m.el.className = cls; m.cls = cls; }
      placed.push({ m: m, p: pos.p, fixed: isSel });
    });
    declutter(placed);
    Object.keys(markers).forEach(function (k) { if (!want[k]) { markers[k].mk.remove(); delete markers[k]; } });
    if (mode === "all") renderLines(vis);
  }

  /* Busse, die sich auf dem Bildschirm überlappen (z. B. am Hauptbahnhof), sanft auseinanderschieben.
     Eine feine Linie zeigt dann zur echten Position. */
  var GOLD = 2.39996;
  function declutter(list) {
    var n = list.length; if (!n) return;
    var L = curL;
    var D = Math.max(24, L * 0.62), MAXO = D * 2.6;
    var pts = list.map(function (o) { var q = map.project(o.p); return [q.x, q.y]; });
    var t = list.map(function () { return [0, 0]; });
    for (var it = 0; it < 14; it++) {
      var moved = false;
      for (var i = 0; i < n; i++) for (var j = i + 1; j < n; j++) {
        var dx = (pts[i][0] + t[i][0]) - (pts[j][0] + t[j][0]), dy = (pts[i][1] + t[i][1]) - (pts[j][1] + t[j][1]);
        if (Math.abs(dx) >= D || Math.abs(dy) >= D) continue;
        var d = Math.sqrt(dx * dx + dy * dy);
        if (d >= D) continue;
        if (d < 0.5) { var ang = (i + j) * GOLD; dx = Math.cos(ang); dy = Math.sin(ang); d = 1; }
        var push = (D - d) / d, wi = list[i].fixed ? 0 : list[j].fixed ? 1 : 0.5, wj = 1 - wi;
        t[i][0] += dx * push * wi; t[i][1] += dy * push * wi;
        t[j][0] -= dx * push * wj; t[j][1] -= dy * push * wj;
        moved = true;
      }
      if (!moved) break;
    }
    list.forEach(function (o, i) {
      var m = o.m, tx = t[i][0], ty = t[i][1], r = Math.sqrt(tx * tx + ty * ty);
      if (r > MAXO) { tx *= MAXO / r; ty *= MAXO / r; }
      var ox = m.ox || 0, oy = m.oy || 0;
      ox += (tx - ox) * 0.18; oy += (ty - oy) * 0.18;           // weich nachziehen, kein Zittern
      if (Math.abs(ox) < 0.3 && Math.abs(oy) < 0.3) { ox = 0; oy = 0; }
      m.ox = ox; m.oy = oy;
      m.mk.setOffset([ox, oy]);
      var len = Math.sqrt(ox * ox + oy * oy);
      if (len > 6) {
        m.lead.style.display = "block";
        m.lead.style.width = len.toFixed(1) + "px";
        m.lead.style.transform = "rotate(" + (Math.atan2(-oy, -ox) * 180 / Math.PI).toFixed(1) + "deg)";
      } else m.lead.style.display = "none";
    });
  }

  /* ---------- Modus ---------- */
  var lastList = "near";
  function setMode(m) {
    mode = m;
    $("vNear").classList.toggle("hidden", m !== "near");
    $("vAll").classList.toggle("hidden", m !== "all");
    $("vTrack").classList.toggle("hidden", m !== "track");
    $("sheet").classList.remove("tall");
    if (m !== "track") {
      lastList = m;
      follow = null; clearTimeout(trackTimer); clearRoute(); lastSeqHtml = "";
    }
    if (m === "all") {
      loadAll();
      map.fitBounds(BOUNDS, { padding: window.innerWidth >= 900 ? { top: 40, bottom: 40, left: 420, right: 40 } : { top: 80, bottom: window.innerHeight * 0.42, left: 10, right: 10 }, duration: 900 });
    } else clearTimeout(allTimer);
    if (m === "near") { renderNear(); loadNear(); }
  }
  document.querySelectorAll(".tab").forEach(function (b) { b.onclick = function () { setMode(b.getAttribute("data-mode")); }; });
  $("grip").onclick = function () { $("sheet").classList.toggle("tall"); };

  /* ---------- Takt ---------- */
  var lastUi = 0;
  function frame() {
    var now = Date.now();
    drawBuses(now);
    if (now - lastUi > 250) {
      lastUi = now;
      if (mode === "track" && follow) renderTrack(now);
      var d = new Date(); $("clock").textContent = hm(d) + ":" + pad(d.getSeconds());
    }
    requestAnimationFrame(frame);
  }
  setInterval(function () { if (mode === "near") renderNear(); }, 15000);
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) return;
    if (mode === "near") loadNear(); else if (mode === "all") loadAll(); else refreshTrack();
  });

  /* ---------- Linien auswählen (beim ersten Start, später über „Linien“) ---------- */
  function openPicker() {
    var sel = {};
    (favs || []).forEach(function (l) { sel[l] = 1; });
    function draw() {
      $("pickLines").innerHTML = LINES.map(function (l) {
        return '<button class="pk' + (sel[l] ? " on" : "") + '" data-l="' + esc(l) + '">' + esc(l) + "</button>";
      }).join("");
      var n = Object.keys(sel).length;
      $("pickGo").textContent = n ? n + (n === 1 ? " Linie" : " Linien") + " übernehmen" : "Alle Linien zeigen";
    }
    $("pickLines").onclick = function (e) {
      var b = e.target.closest("[data-l]"); if (!b) return;
      var l = b.getAttribute("data-l"); if (sel[l]) delete sel[l]; else sel[l] = 1; draw();
    };
    $("pickGo").onclick = function () {
      favs = LINES.filter(function (l) { return sel[l]; });
      localStorage.setItem("rebu.favs", JSON.stringify(favs));
      hidden = {};
      $("picker").classList.add("hidden");
      nearList = []; if (mode === "near") loadNear(); else if (mode === "all") loadAll();
    };
    draw();
    $("picker").classList.remove("hidden");
  }
  $("btnLines").onclick = openPicker;
  if (favs === null) openPicker();

  requestAnimationFrame(frame);
  startGeo();
})();
