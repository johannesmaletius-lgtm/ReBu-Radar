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
  function limited(fn, hi) {
    return new Promise(function (res, rej) { queue[hi ? "unshift" : "push"]([fn, res, rej]); pump(); });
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

  function subPath(trip, d0, d1) {
    if (!trip.path || d1 <= d0) return [];
    var out = [pointAt(trip, d0).p], c = trip.cum;
    for (var i = 0; i < c.length; i++) if (c[i] > d0 && c[i] < d1) out.push(trip.path[i]);
    out.push(pointAt(trip, d1).p);
    return out;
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
        f = 0.85 * f + 0.15 * (f * f * (3 - 2 * f));      // gleichmäßig, nur ganz sanft anfahren/abbremsen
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
    bounds: BOUNDS, maxBounds: [[BOUNDS[0][0] - 0.16, BOUNDS[0][1] - 0.09], [BOUNDS[1][0] + 0.16, BOUNDS[1][1] + 0.09]],
    minZoom: 10.5, maxZoom: 18.5, attributionControl: false, pitchWithRotate: false, dragRotate: false
  });
  map.touchZoomRotate.disableRotation();

  var mapReady = new Promise(function (res) { map.on("load", res); });
  /* Busgröße folgt dem Zoom (12 m Bus, leicht übertrieben, damit man ihn gut sieht) */
  var curL = 40;
  function busSize() {
    var mpp = 40075016 * Math.cos(map.getCenter().lat * Math.PI / 180) / (512 * Math.pow(2, map.getZoom()));
    var z = map.getZoom(), lo = z >= 13 ? 30 : Math.max(16, 30 - (13 - z) * 8);  // weit draußen kleiner
    var L = Math.max(lo, Math.min(64, 12 / mpp * 1.7));
    curL = L;
    document.documentElement.style.setProperty("--busL", L.toFixed(1) + "px");
    
  }
  map.on("zoom", busSize); map.on("load", busSize);
  mapReady.then(function () {
    map.addSource("routeStops", { type: "geojson", data: fc([]) });
    map.addSource("stops", { type: "geojson", data: fc(window.STOPS.map(function (s) {
      return { type: "Feature", properties: { id: "de:09362:" + s[0], name: s[1] }, geometry: { type: "Point", coordinates: [s[2], s[3]] } };
    })) });
    map.addLayer({ id: "stops", type: "circle", source: "stops", minzoom: 12, paint: {
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 13, 1.4, 16, 3.5], "circle-color": "#0b0b0a",
      "circle-stroke-color": "rgba(242,239,230,.55)", "circle-stroke-width": 1 } });
    map.addSource("walk", { type: "geojson", data: fc([]) });
    map.addSource("ride", { type: "geojson", data: fc([]) });
    map.addSource("approach", { type: "geojson", data: fc([]) });
    map.addSource("full", { type: "geojson", data: fc([]) });
    map.addLayer({ id: "full", type: "line", source: "full", layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#f2efe6", "line-width": 2, "line-opacity": .18 } });
    // deine Fahrt (später im Bus) = Lime mit Leuchten
    map.addLayer({ id: "ride-glow", type: "line", source: "ride", layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#d4ff3a", "line-width": 12, "line-blur": 10, "line-opacity": .35 } });
    map.addLayer({ id: "ride", type: "line", source: "ride", layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#d4ff3a", "line-width": 3.5 } });
    map.addLayer({ id: "walk", type: "line", source: "walk", layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#f2efe6", "line-width": 2.2, "line-dasharray": [0.2, 1.8] } });
    // Weg, den der Bus noch bis zu dir fährt = Creme/weiß
    map.addLayer({ id: "approach", type: "line", source: "approach", layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "rgba(242,239,230,.8)", "line-width": 3 } });
    map.addLayer({ id: "route-stops", type: "circle", source: "routeStops", paint: {
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 12, 1.8, 16, 4], "circle-color": "#0b0b0a", "circle-stroke-color": "#d4ff3a", "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 12, 1, 16, 1.6] } });

    // unsichtbare, größere Trefferfläche, damit man die kleinen Punkte gut antippen kann
    map.addLayer({ id: "stops-hit", type: "circle", source: "stops", paint: { "circle-radius": 14, "circle-opacity": 0 } });
    map.addLayer({ id: "stop-sel", type: "circle", source: "stops", filter: ["==", ["get", "id"], ""], paint: {
      "circle-radius": 6, "circle-color": "#0b0b0a", "circle-stroke-color": "#f2efe6", "circle-stroke-width": 2 } });
    map.on("click", "stops-hit", function (e) {
      var f = e.features[0], c = f.geometry.coordinates;
      e.originalEvent.__stop = true;
      closeSearch();
      setOrigin({ lon: c[0], lat: c[1], name: f.properties.name, stopId: f.properties.id, manual: true });
    });
    map.on("click", function (e) {
      if (!e.originalEvent.__stop && stopBubble && !stopBubble.keep) hideStop();
      if (!e.originalEvent.__stop && !$("q").value) closeSearch();
    });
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
      map.easeTo({ center: [me.lon, me.lat], zoom: 14.6 });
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
    else clearDest();
    map.easeTo({ center: [o.lon, o.lat], zoom: 14.2, offset: [0, -window.innerHeight * 0.1], duration: 900 });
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
    }, true).then(function (d) {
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
    activeRide = x;
    addRecent({ k: "r|" + x.line + "|" + x.dest + "|" + x.stopId, type: "ride", line: x.line, dest: x.dest, stopName: x.stopName, stopId: x.stopId, p: x.stopP });
    setMode("track");
    $("tLine").textContent = x.line; $("tDest").textContent = x.dest;
    $("tFrom").textContent = "ab " + x.stopName + " " + hm(new Date(x.real || x.plan)) + (x.exitName ? " → bis " + x.exitName + (x.exitT ? " " + hm(new Date(x.exitT)) : "") : "");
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
    map.fitBounds(b, { padding: wide ? { top: 120, bottom: 80, left: 460, right: 80 } : { top: 190, bottom: window.innerHeight * 0.5 + 30, left: 50, right: 50 }, maxZoom: 16.5, duration: 1000 });
  }
  function exitIndex(trip) {
    var id = follow && follow.dep.exitId, mi = myStopIndex(trip);
    if (id) for (var i = mi + 1; i < trip.stops.length; i++) if (trip.stops[i].id === id) return i;
    return -1;
  }
  function drawRoute(trip) {
    mapReady.then(function () {
      if (!follow || follow.trip !== trip) return;
      var mi = myStopIndex(trip), ei = exitIndex(trip);
      var shown = trip.stops;
      map.getSource("full").setData(fc(trip.path ? [line(trip.path)] : []));
      map.getSource("routeStops").setData(fc(shown.map(function (s) {
        return { type: "Feature", properties: { name: s.name }, geometry: { type: "Point", coordinates: s.p } };
      })));
      map.getSource("ride").setData(fc(ei > mi ? [line(subPath(trip, trip.stops[mi].d, trip.stops[ei].d))] : []));
      var j = follow.dep.journey;
      map.getSource("walk").setData(fc(j ? j.walks.filter(function (w) { return w.length > 1; }).map(line) : []));
    });
  }
  function clearRoute() {
    mapReady.then(function () {
      ["routeStops", "ride", "walk", "approach", "full"].forEach(function (id) { map.getSource(id).setData(fc([])); });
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
    // Weg, den der Bus noch bis zu dir fährt
    var ap = map.getSource("approach");
    if (ap) {
      var d0 = pos ? pos.d : trip.stops[0].d;
      ap.setData(fc(!passed && my.d > d0 ? [line(subPath(trip, d0, my.d))] : []));
    }
    var mk = markers[trip.key];
    if (mk) {
      var lbl = passed ? "" : left < 60000 ? "gleich da" : Math.round(left / 60000) + " Min";
      if (mk.eta.textContent !== lbl) mk.eta.textContent = lbl;
    }
    var late = Math.round((my.t - my.plan) / 60000);
    info += trip.rt ? (late > 0 ? " · +" + late + " Min Verspätung" : " · pünktlich") : " · nach Fahrplan";
    $("tInfo").textContent = info;

    // Fußweg
    var w = $("tWalk");
    var jw = follow.dep.journey && follow.dep.journey.walkToStop;
    if (!passed && (jw != null || (me && inBounds([me.lon, me.lat], 0.01)))) {
      var wm = jw != null ? Math.max(1, Math.round(jw / 60)) : Math.max(1, Math.round(dist([me.lon, me.lat], my.p) / WALK)), go = Math.floor((left - wm * 60000) / 60000);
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
  }

  $("btnBack").onclick = function () { if (lastList === "dest" && destMarker) { setModeKeepDest(); } else setMode("near"); };
  function setModeKeepDest() {
    mode = "dest"; follow = null; clearTimeout(trackTimer); clearRoute(); lastSeqHtml = "";
    $("vTrack").classList.add("hidden"); $("vDest").classList.remove("hidden");
    syncTab();
    if (curDest) loadConn(viaStop);
  }

  /* ---------- Alle Busse ---------- */
  var allTimer = null, freshLines = {};
  function isHidden(l) { return !isFav(l); }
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

  /* ---------- Busmarker ---------- */
  function markerFor(tr) {
    var m = markers[tr.key];
    if (!m) {
      var el = document.createElement("div"); el.className = "bus";
      el.innerHTML = '<span class="etal"></span><span class="dir"><svg class="bt" viewBox="0 0 64 240"><use href="#busTop"/></svg></span><span class="pill' + (String(tr.line).length > 2 ? " long" : "") + '">' + esc(tr.line) + "</span>";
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
      m = markers[tr.key] = { mk: new maplibregl.Marker({ element: el, anchor: "center", subpixelPositioning: true }).setLngLat([0, 0]).addTo(map), el: el, eta: el.firstChild, dir: el.children[1], cls: "" };
    }
    return m;
  }

  function drawBuses(now) {
    var vis = [], want = {}, placed = [];
    var sel = follow && follow.trip, far = map.getZoom() < 12.6;   // weit rausgezoomt: Busse ausblenden (außer dem verfolgten)
    Object.keys(trips).forEach(function (k) {
      var tr = trips[k];
      if (!tr.stops) return;
      var isSel = tr === sel && mode === "track";
      if (!isSel && (far || mode === "track" || isHidden(tr.line))) return;
      var pos = locate(tr, now);
      if (!pos || pos.state === "done") return;
      if (pos.state === "wait" && !isSel && tr.start - now > 4 * 60000) return;
      if (!isSel && !inBounds(pos.p)) return;
      vis.push(tr);
      want[k] = 1;
      var m = markerFor(tr);
      m.mk.setLngLat(pos.p);
      m.dir.style.transform = "rotate(" + pos.b + "deg)";
      var cls = "bus" + (pos.state === "wait" ? " wait" : "") + (isSel ? " sel" : "");
      if (cls !== m.cls) { m.el.className = cls; m.cls = cls; }
      placed.push({ m: m, p: pos.p, fixed: isSel });
    });

    Object.keys(markers).forEach(function (k) { if (!want[k]) { markers[k].mk.remove(); delete markers[k]; } });
    var lv = far && !vis.length ? "Reinzoomen, um die Busse zu sehen" : vis.length + (vis.length === 1 ? " Bus" : " Busse") + (hasFavs() ? " deiner Linien" : "") + " gerade live auf der Karte";
    if ($("liveSub").textContent !== lv) $("liveSub").textContent = lv;
  }

  /* ---------- Modus ---------- */
  var lastList = "near";
  function setMode(m) {
    mode = m;
    ["near", "dest", "track", "recent", "spots"].forEach(function (v) { $("v" + v[0].toUpperCase() + v.slice(1)).classList.toggle("hidden", m !== v); });
    $("sheet").scrollTop = 0;
    snapSheet("std");
    syncTab();
    if (m !== "track") {
      lastList = m;
      follow = null; clearTimeout(trackTimer); clearRoute(); lastSeqHtml = "";
    }
    if (m !== "dest" && m !== "track") clearDest();
    if (m === "near") { renderNear(); loadNear(); }
  }

  /* ---------- Swipe-Sheet wie in Apple-Apps: ganz unten · Mitte · groß ---------- */
  var sheetPos = "std", sheetH = 0;
  function wideScreen() { return window.innerWidth >= 900; }
  function detents() {
    var H = window.innerHeight;
    return { std: Math.round(Math.max(250, H * 0.40)), full: Math.round(H * 0.86) };
  }
  function setSheetH(px, anim) {
    var sh = $("sheet");
    sh.style.transition = anim ? "" : "none";
    sheetH = px;
    sh.style.height = px + "px";
    document.documentElement.style.setProperty("--sheet-h", px + "px");
  }
  function snapSheet(pos) {
    if (wideScreen()) { $("sheet").style.height = ""; document.documentElement.style.removeProperty("--sheet-h"); return; }
    if (pos !== "off" && pos !== "full") pos = "std";       // immer dieselbe Höhe
    sheetPos = pos;
    var sh = $("sheet");
    sh.classList.toggle("off", pos === "off");
    if (pos === "off") {
      sh.style.transition = "";
      var tb = $("tabbar").getBoundingClientRect();
      document.documentElement.style.setProperty("--sheet-h", Math.round(window.innerHeight - tb.top + 6) + "px");
    } else setSheetH(detents()[pos], true);
  }
  function sheetOff() { return sheetPos === "off"; }
  window.addEventListener("resize", function () { snapSheet(sheetPos); });
  $("grip").onclick = function () { snapSheet(sheetPos === "full" ? "std" : "full"); };
  (function () {
    var sh = $("sheet"), y0 = 0, h0 = 0, t0 = 0, drag = null, lastY = 0, lastT = 0, v = 0;
    function onStart(y, target) {
      if (wideScreen()) return;
      y0 = lastY = y; h0 = sheetH; t0 = lastT = Date.now(); v = 0; drag = null;
      sh._handle = !!target.closest(".grip, .head, .kick, .back");
    }
    function onMove(y, e) {
      if (wideScreen() || drag === false) return;
      var dy = y - y0;
      if (drag === null) {
        if (Math.abs(dy) < 6) return;
        drag = !swipeLock && (sh._handle || (dy > 0 && sh.scrollTop <= 0) || (dy < 0 && sheetPos !== "full"));
        if (!drag) return;
      }
      if (e.cancelable) e.preventDefault();
      var d = detents(), nh = Math.min(d.full + 30, Math.max(40, h0 - dy));
      var now = Date.now(); v = (lastY - y) / Math.max(1, now - lastT); lastY = y; lastT = now;
      setSheetH(nh, false);
    }
    function onEnd() {
      if (!drag) { drag = null; return; }
      drag = null;
      var d = detents(), target = sheetH + v * 220;   // Schwung mitnehmen
      if (target < d.std * 0.6) { snapSheet("off"); return; }   // runtergewischt: weg, Tab-Symbol holt es zurück
      snapSheet(Math.abs(d.full - target) < Math.abs(d.std - target) ? "full" : "std");
    }
    sh.addEventListener("touchstart", function (e) { onStart(e.touches[0].clientY, e.target); }, { passive: true });
    sh.addEventListener("touchmove", function (e) { onMove(e.touches[0].clientY, e); }, { passive: false });
    sh.addEventListener("touchend", onEnd);
    sh.addEventListener("touchcancel", onEnd);
    var md = false;
    sh.addEventListener("mousedown", function (e) { if (!e.target.closest(".grip, .head, .kick")) return; md = true; onStart(e.clientY, e.target); e.preventDefault(); });
    window.addEventListener("mousemove", function (e) { if (md) onMove(e.clientY, e); });
    window.addEventListener("mouseup", function () { if (md) { md = false; onEnd(); } });
  })();
  snapSheet("std");

  /* ---------- Takt ---------- */
  var lastUi = 0;
  function frame() {
    var now = Date.now();
    drawBuses(now);
    if (now - lastUi > 250) {
      lastUi = now;
      if (mode === "track" && follow) renderTrack(now);
    }
    requestAnimationFrame(frame);
  }
  setInterval(function () { if (mode === "near") renderNear(); }, 15000);
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) return;
    loadAll();
    if (mode === "near") loadNear(); else if (mode === "track") refreshTrack();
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
      $("picker").classList.add("hidden");
      nearList = []; if (mode === "near") loadNear(); loadAll();
    };
    draw();
    $("pickKick").textContent = favs === null ? "Willkommen" : "Einstellungen";
    $("picker").classList.remove("hidden");
  }
  $("btnLines").onclick = openPicker;
  $("btnCopy").onclick = function () { $("copy").classList.toggle("open"); };
  $("picker").addEventListener("click", function (e) { if (e.target === this && favs !== null) this.classList.add("hidden"); });
  if (favs === null) openPicker();

  /* ---------- Suche: Wohin in Regensburg? ---------- */
  var CITY = [[11.98, 48.95], [12.22, 49.07]];
  var qTimer = null, qSeq = 0, sugg = [];
  var TYPES = { stop: "Haltestelle", poi: "Ort", street: "Straße", singlehouse: "Adresse", address: "Adresse", suburb: "Stadtteil" };
  $("q").addEventListener("input", function () {
    var v = this.value.trim();
    clearTimeout(qTimer);
    if (v.length < 2) { $("sugg").classList.add("hidden"); return; }
    qTimer = setTimeout(function () { search(v); }, 280);
  });
  $("q").addEventListener("keydown", function (e) { if (e.key === "Enter" && sugg[0]) { e.preventDefault(); pick(0); } });
  $("qClear").onclick = function () { if ($("q").value) { $("q").value = ""; $("sugg").classList.add("hidden"); $("q").focus(); } else closeSearch(); };
  function search(v) {
    var my = ++qSeq;
    efa("XML_STOPFINDER_REQUEST", { type_sf: "any", name_sf: "Regensburg " + v, anyMaxSizeHitList: 15 }).then(function (d) {
      if (my !== qSeq) return;
      var seen = {};
      sugg = (d.locations || []).filter(function (l) {
        if (!l.coord || !l.name) return false;
        var p = ll(l.coord);
        if (p[0] < CITY[0][0] || p[0] > CITY[1][0] || p[1] < CITY[0][1] || p[1] > CITY[1][1]) return false;
        var n = l.name.replace(/^Regensburg,\s*/, "");
        if (seen[n]) return false; seen[n] = 1; return true;
      }).slice(0, 7).map(function (l) {
        return { name: l.name.replace(/^Regensburg,\s*/, ""), type: TYPES[l.type] || "Ort", p: ll(l.coord), stopId: l.type === "stop" ? l.id : null };
      });
      $("sugg").innerHTML = sugg.length ? sugg.map(function (s, i) {
        return '<li data-i="' + i + '"><b>' + esc(s.name) + '</b><span class="mono">' + s.type + "</span></li>";
      }).join("") : '<li class="none mono">Nichts gefunden</li>';
      $("sugg").classList.remove("hidden");
    }).catch(function () { if (my === qSeq) { $("sugg").innerHTML = '<li class="none mono">Suche gerade nicht erreichbar</li>'; $("sugg").classList.remove("hidden"); } });
  }
  $("sugg").onclick = function (e) { var li = e.target.closest("li[data-i]"); if (li) pick(+li.getAttribute("data-i")); };
  /* ---------- Lieblings-Spots (nur lokal im Browser gespeichert) ---------- */
  var spots = [];
  // Start-Spots (öffentliche Orte); nur beim ersten Mal, danach entscheidest du selbst
  var DEFAULT_SPOTS = [
    { name: "Hauptbahnhof", p: [12.09962, 49.01167], stopId: "de:09362:11090" },
    { name: "Universität", p: [12.09203, 48.99868], stopId: "de:09362:14080" },
    { name: "Sportzentrum Uni Regensburg", p: [12.09785, 48.99278], stopId: null }
  ];
  try {
    var rawSpots = localStorage.getItem("rebu.spots");
    spots = rawSpots ? JSON.parse(rawSpots) : DEFAULT_SPOTS.slice();
    if (!localStorage.getItem("rebu.spotsSeeded")) {   // bestehende Spots ergänzen, einmalig
      DEFAULT_SPOTS.forEach(function (d) { if (!spots.some(function (s) { return s.name === d.name; })) spots.push(d); });
      localStorage.setItem("rebu.spotsSeeded", "1");
      localStorage.setItem("rebu.spots", JSON.stringify(spots));
    }
  } catch (e) { spots = DEFAULT_SPOTS.slice(); }
  function saveSpots() { try { localStorage.setItem("rebu.spots", JSON.stringify(spots)); } catch (e) {} drawSpots(); }
  function spotIdx(s) { for (var i = 0; i < spots.length; i++) if (spots[i].name === s.name && dist(spots[i].p, s.p) < 30) return i; return -1; }
  function drawSpots() {
    $("sList").innerHTML = spots.length ? spots.map(function (s, i) {
      var f = from();
      return '<li class="sw" data-i="' + i + '"><button class="del" data-del="' + i + '">Löschen</button><div class="swc"><span class="ico">★</span><div class="d"><b>' + esc(s.name) + '</b><span>' + (dist([f.lon, f.lat], s.p) / 1000).toFixed(1).replace(".", ",") + ' km entfernt</span></div><span class="act">Dorthin →</span></div></li>';
    }).join("") : '<li class="empty">Noch keine Spots. Ziel suchen und „☆ Als Spot merken“ tippen.</li>';
  }
  function delSpot(i) {
    var li = $("sList").querySelector('li[data-i="' + i + '"]');
    function go() { spots.splice(i, 1); saveSpots(); syncSpotBtn(); }
    if (!li) return go();
    li.style.height = li.offsetHeight + "px"; li.classList.add("gone");
    requestAnimationFrame(function () { li.style.height = "0px"; });
    setTimeout(go, 260);
  }
  /* Wischen nach links: „Löschen“ erscheint, ganz durchwischen löscht sofort */
  var swipeLock = false, swOpen = null;
  (function () {
    var L = $("sList"), li = null, c = null, x0 = 0, y0 = 0, base = 0, dx = 0, dir = null, moved = false;
    function close(el) { if (el) { el.querySelector(".swc").style.transform = ""; el.classList.remove("open"); } }
    L.addEventListener("pointerdown", function (e) {
      if (e.target.closest(".del")) return;
      li = e.target.closest("li.sw"); if (!li) return;
      if (swOpen && swOpen !== li) { close(swOpen); swOpen = null; }
      c = li.querySelector(".swc"); x0 = e.clientX; y0 = e.clientY; base = li.classList.contains("open") ? -96 : 0; dx = 0; dir = null; moved = false;
    });
    L.addEventListener("pointermove", function (e) {
      if (!li) return;
      var mx = e.clientX - x0, my = e.clientY - y0;
      if (!dir) { if (Math.abs(mx) < 7 && Math.abs(my) < 7) return; dir = Math.abs(mx) > Math.abs(my) ? "h" : "v"; if (dir === "h") swipeLock = true; }
      if (dir !== "h") return;
      moved = true;
      dx = Math.min(0, base + mx);
      if (dx < -96) dx = -96 + (dx + 96) * 0.6;
      c.style.transition = "none"; c.style.transform = "translateX(" + dx + "px)";
      li.classList.toggle("far", dx < -li.offsetWidth * 0.55);
    });
    function end() {
      if (!li) return;
      var el = li, w = el.offsetWidth; li = null; swipeLock = false;
      if (!moved) return;
      el._swiped = true; setTimeout(function () { el._swiped = false; }, 50);
      c.style.transition = "";
      if (dx < -w * 0.55) { c.style.transform = "translateX(-" + w + "px)"; delSpot(+el.getAttribute("data-i")); swOpen = null; }
      else if (dx < -48) { c.style.transform = "translateX(-96px)"; el.classList.add("open"); swOpen = el; }
      else { close(el); if (swOpen === el) swOpen = null; }
      el.classList.remove("far");
    }
    L.addEventListener("pointerup", end); L.addEventListener("pointercancel", end);
  })();
  $("sList").onclick = function (e) {
    var d = e.target.closest("[data-del]"); if (d) { delSpot(+d.getAttribute("data-del")); return; }
    var li = e.target.closest("li[data-i]"); if (!li) return;
    if (li._swiped) return;
    if (li.classList.contains("open")) { li.querySelector(".swc").style.transform = ""; li.classList.remove("open"); swOpen = null; return; }
    var s = spots[+li.getAttribute("data-i")]; if (!s) return;
    showDest({ name: s.name, p: s.p, stopId: s.stopId });
  };

  /* ---------- Zuletzt: Ziele und Fahrten (nur lokal) ---------- */
  var recent = [];
  try { recent = JSON.parse(localStorage.getItem("rebu.recent") || "[]"); } catch (e) {}
  function addRecent(r) {
    recent = recent.filter(function (x) { return x.k !== r.k; });
    r.t = Date.now(); recent.unshift(r); recent = recent.slice(0, 12);
    try { localStorage.setItem("rebu.recent", JSON.stringify(recent)); } catch (e) {}
  }
  function ago(t) {
    var m = Math.round((Date.now() - t) / 60000);
    return m < 1 ? "gerade eben" : m < 60 ? "vor " + m + " Min" : m < 1440 ? "vor " + Math.round(m / 60) + " Std" : "vor " + Math.round(m / 1440) + " Tg";
  }
  function drawRecent() {
    $("rList").innerHTML = recent.length ? recent.map(function (r, i) {
      if (r.type === "ride") return '<li data-i="' + i + '"><span class="badge sm">' + esc(r.line) + '</span><div class="d"><b>' + esc(r.dest) + '</b><span>ab ' + esc(r.stopName) + " · " + ago(r.t) + '</span></div><span class="act">Abfahrten →</span></li>';
      return '<li data-i="' + i + '"><span class="ico">◎</span><div class="d"><b>' + esc(r.name) + '</b><span>Ziel · ' + ago(r.t) + '</span></div><span class="act">Dorthin →</span></li>';
    }).join("") : '<li class="empty">Noch nichts. Deine Ziele und Fahrten erscheinen hier.</li>';
  }
  $("rList").onclick = function (e) {
    var li = e.target.closest("li[data-i]"); if (!li) return;
    var r = recent[+li.getAttribute("data-i")]; if (!r) return;
    if (r.type === "ride") setOrigin({ lon: r.p[0], lat: r.p[1], name: r.stopName, stopId: r.stopId, manual: true });
    else showDest({ name: r.name, p: r.p, stopId: r.stopId });
  };

  /* ---------- Glas-Menü ---------- */
  var activeRide = null;
  function syncTab() {
    var t = mode === "dest" ? "search" : mode === "recent" ? "recent" : mode === "spots" ? "spots" : "ride";
    if ($("search").classList.contains("open")) t = "search";
    Array.prototype.forEach.call(document.querySelectorAll("#tabbar [data-tab]"), function (b) { b.classList.toggle("on", b.getAttribute("data-tab") === t); });
    $("tabbar").classList.toggle("live", !!activeRide);
  }
  function rideOver(x) { var tr = trips[x.key], s = tr && tr.stops; return s && Date.now() > s[s.length - 1].t + 60000 || Date.now() > (x.real || x.plan) + 90 * 60000; }
  function openSearch() {
    $("search").classList.add("open"); syncTab();
    snapSheet("off");
    setTimeout(function () { $("q").focus(); }, 30);
  }
  function closeSearch() {
    $("search").classList.remove("open"); $("sugg").classList.add("hidden"); $("q").blur(); syncTab();
  }
  $("tabbar").onclick = function (e) {
    var b = e.target.closest("[data-tab]"); if (!b) return;
    var t = b.getAttribute("data-tab");
    if (t === "search") { if ($("search").classList.contains("open")) closeSearch(); else openSearch(); return; }
    closeSearch();
    if (t === "ride") {
      if (activeRide && rideOver(activeRide)) activeRide = null;
      if (activeRide) { if (mode !== "track") startTrack(activeRide); else snapSheet("std"); return; }
      if (mode === "near") snapSheet("std"); else setMode("near");
      var o = origin || FALLBACK;
      setTimeout(function () { map.easeTo({ center: [o.lon, o.lat], zoom: 13.3, offset: [0, -window.innerHeight * 0.08], duration: 900 }); }, 60);
    } else if (t === "recent") { if (mode === "recent") snapSheet("std"); else setMode("recent"); drawRecent(); }
    else if (t === "spots") { if (mode === "spots") snapSheet("std"); else setMode("spots"); drawSpots(); }
  };
  $("btnEnd").onclick = function () { activeRide = null; setMode("near"); };
  // Suche bleibt über der Tastatur
  if (window.visualViewport) {
    var vvFix = function () {
      var kb = Math.max(0, window.innerHeight - visualViewport.height - visualViewport.offsetTop);
      document.documentElement.style.setProperty("--kb", kb + "px");
    };
    visualViewport.addEventListener("resize", vvFix); visualViewport.addEventListener("scroll", vvFix);
  }
  function syncSpotBtn() {
    var on = curDest && spotIdx(curDest) >= 0;
    $("btnSpot").textContent = on ? "★ Spot gemerkt" : "☆ Als Spot merken";
    $("btnSpot").classList.toggle("on", !!on);
  }
  $("btnSpot").onclick = function () {
    if (!curDest) return;
    var i = spotIdx(curDest);
    if (i >= 0) spots.splice(i, 1); else spots.push({ name: curDest.name, p: curDest.p, stopId: curDest.stopId || null });
    saveSpots(); syncSpotBtn();
  };
  drawSpots();

  function pick(i) {
    var s = sugg[i]; if (!s) return;
    $("q").value = "";
    closeSearch();
    showDest(s);
  }

  var destMarker = null, destStopMarkers = [], destSeq = 0;
  function clearDest() {
    if (destMarker) { destMarker.remove(); destMarker = null; }
    destStopMarkers.forEach(function (m) { m.remove(); }); destStopMarkers = []; viaStop = null; curDest = null;
    mapReady.then(function () { map.getSource("walk").setData(fc([])); });
  }
  function from() {
    if (me && inBounds([me.lon, me.lat], 0.03)) return { lon: me.lon, lat: me.lat, label: "von hier" };
    return { lon: origin ? origin.lon : FALLBACK.lon, lat: origin ? origin.lat : FALLBACK.lat, label: "ab " + (origin && origin.manual ? origin.name : FALLBACK.name) };
  }

  var curDest = null;
  function showDest(s) {
    hideStop();
    setMode("dest");
    curDest = s; syncSpotBtn(); closeSearch();
    addRecent({ k: "d|" + s.name, type: "dest", name: s.name, p: s.p, stopId: s.stopId || null });
    $("dName").textContent = s.name;
    var f = from();
    var el = document.createElement("div"); el.className = "target"; el.innerHTML = "<i></i><i></i><b></b>";
    destMarker = new maplibregl.Marker({ element: el }).setLngLat(s.p).addTo(map);
    var b = [[Math.min(f.lon, s.p[0]), Math.min(f.lat, s.p[1])], [Math.max(f.lon, s.p[0]), Math.max(f.lat, s.p[1])]];
    map.fitBounds(b, { padding: { top: 170, bottom: window.innerHeight * 0.36 + 40, left: 60, right: 60 }, maxZoom: 15.5, duration: 1000 });
    // Haltestellen rund ums Ziel: antippen = bis dorthin fahren, Rest laufen
    STOPS.map(function (r) { return { id: "de:09362:" + r[0], name: r[1], p: [r[2], r[3]], d: dist([r[2], r[3]], s.p) }; })
      .filter(function (x) { return x.d < 900 && x.id !== s.stopId; })
      .sort(function (a, b) { return a.d - b.d; }).slice(0, 6)
      .forEach(function (x) {
        var m = document.createElement("div"); m.className = "dstop";
        m.innerHTML = "<b>" + esc(x.name) + "</b><span>" + Math.max(1, Math.round(x.d * 1.25 / WALK)) + " Min zu Fuß</span>";
        m.onclick = function (e) { e.stopPropagation(); loadConn(viaStop && viaStop.id === x.id ? null : x); };
        x.el = m;
        destStopMarkers.push(new maplibregl.Marker({ element: m, anchor: "bottom", offset: [0, -8] }).setLngLat(x.p).addTo(map));
        destStopMarkers[destStopMarkers.length - 1].via = x;
      });
    loadConn(null);
  }

  var viaStop = null;
  function loadConn(via) {
    var my = ++destSeq, s = curDest, f = from();
    viaStop = via;
    destStopMarkers.forEach(function (m) { if (m.via) m.via.el.classList.toggle("best", !!via && m.via.id === via.id); });
    $("dName").textContent = s.name;
    $("dSub").innerHTML = via
      ? "Bis " + esc(via.name) + " fahren, dann laufen · <u id=\"dDirect\">direkt</u>"
      : "Verbindungen " + esc(f.label) + " · Haltestelle am Ziel antippen = dort aussteigen";
    if (via) $("dDirect").onclick = function () { loadConn(null); };
    $("dList").innerHTML = '<li class="empty">Suche Verbindungen …</li>';
    mapReady.then(function () { map.getSource("walk").setData(fc([])); });

    var c = function (p) { return p[0].toFixed(5) + ":" + p[1].toFixed(5) + ":WGS84[dd.ddddd]"; };
    var base = { type_origin: "coord", name_origin: c([f.lon, f.lat]), useRealtime: 1 };
    if (via) { base.type_destination = "stop"; base.name_destination = via.id; }
    else if (s.stopId) { base.type_destination = "stop"; base.name_destination = s.stopId; }
    else { base.type_destination = "coord"; base.name_destination = c(s.p); }
    function ask(extra, b) {
      b = b || base;
      var p = {}; Object.keys(b).forEach(function (k) { p[k] = b[k]; }); Object.keys(extra).forEach(function (k) { p[k] = extra[k]; });
      return limited(function () { return efa("XML_TRIP_REQUEST2", p); }, true).then(function (d) { return d.journeys || []; }).catch(function () { return []; });
    }
    // Fußweg von der gewählten Haltestelle zum Ziel (EFA liefert ihn als reine Fußweg-Verbindung)
    var walkP = via ? ask({ calcNumberOfTrips: 4 }, { type_origin: "stop", name_origin: via.id, type_destination: "coord", name_destination: c(s.p) }).then(function (js) {
      var w = js.filter(function (j) { return j.legs.every(isWalk); })[0];
      if (w) return { sec: w.legs.reduce(function (t, l) { return t + (l.duration || 0); }, 0), coords: [].concat.apply([], w.legs.map(function (l) { return (l.coords || []).map(ll); })) };
      return { sec: Math.round(dist(via.p, s.p) * 1.25 / WALK * 60), coords: [via.p, s.p] };
    }) : Promise.resolve(null);
    // normal + „langsam gehen“ (bevorzugt Verbindungen mit wenig Laufen) für die Inside-Option
    Promise.all([ask({ calcNumberOfTrips: 6 }), ask({ calcNumberOfTrips: 4, changeSpeed: "slow" }), walkP]).then(function (r) {
      if (my !== destSeq) return;
      var w = r[2];
      if (w) mapReady.then(function () { if (my === destSeq) map.getSource("walk").setData(fc([line(w.coords)])); });
      var seen = {}, opts = [];
      r[0].concat(r[1]).forEach(function (j) {
        if (w) {
          var last = j.legs[j.legs.length - 1], arr = legTime(last.destination, "arrival");
          if (!arr) return;
          if (isWalk(last)) return; // schon ein Fußweg ans Ende angehängt → nicht „bis zur Haltestelle fahren“
          if (isDetour(j, s.p, dist(via.p, s.p))) return;
          j = { legs: j.legs.concat([{ transportation: { product: { class: 100 } }, duration: w.sec, coords: null,
            origin: { departureTimePlanned: last.destination.arrivalTimePlanned },
            destination: { arrivalTimePlanned: new Date(arr + w.sec * 1000).toISOString() } }]) };
        }
        var o = toOption(j); if (o && !seen[o.key]) { seen[o.key] = 1; if (w) o.walks.push(w.coords); opts.push(o); }
      });
      renderOptions(opts);
    });
  }

  // Umweg: unterwegs kommt man schon näher ans Ziel als an der gewählten Ausstiegs-Haltestelle
  function isDetour(j, dest, dv) {
    var bus = j.legs.filter(function (l) { return !isWalk(l); });
    return bus.some(function (l, bi) {
      var seq = l.stopSequence || [l.origin, l.destination];
      return seq.some(function (st, si) {
        if (bi === bus.length - 1 && si === seq.length - 1) return false;
        return st.coord && dist(ll(st.coord), dest) < dv - 120;
      });
    });
  }
  function legTime(pt, kind) { return parseTime(pt[kind + "TimeEstimated"]) || parseTime(pt[kind + "TimePlanned"]); }
  function isWalk(l) { var t = l.transportation || {}, c = t.product && t.product.class; return c === 99 || c === 100 || !t.number; }
  function toOption(j) {
    var legs = j.legs || []; if (!legs.length) return null;
    var start = legTime(legs[0].origin, "departure"), arr = legTime(legs[legs.length - 1].destination, "arrival");
    if (!start || !arr || start < Date.now() - 60000) return null;
    var walk = 0, buses = [], walks = [], walkToStop = null;
    legs.forEach(function (l) {
      if (isWalk(l)) { walk += l.duration || 0; if (!buses.length) walkToStop = (walkToStop || 0) + (l.duration || 0); if (l.coords) walks.push(l.coords.map(ll)); }
      else buses.push(l);
    });
    var key = legs.map(function (l) { return (isWalk(l) ? "w" : l.transportation.id + l.transportation.properties.tripCode) + "@" + (l.origin.departureTimePlanned || ""); }).join("|");
    return { key: key, legs: legs, start: start, arr: arr, walk: walk, buses: buses, walks: walks, walkToStop: buses.length ? (walkToStop || 0) : null, tags: [] };
  }

  function renderOptions(opts) {
    var now = Date.now();
    // nur sinnvolle Verbindungen: nichts zeigen, was eine andere in allem schlägt (später los oder gleich, früher da, weniger laufen, weniger umsteigen)
    opts = opts.filter(function (o) {
      return !opts.some(function (p) {
        if (p === o) return false;
        var ge = p.start >= o.start && p.arr <= o.arr && p.walk <= o.walk && p.buses.length <= o.buses.length;
        var gt = p.start > o.start || p.arr < o.arr || p.walk < o.walk || p.buses.length < o.buses.length;
        return ge && gt;
      });
    });
    if (opts.length) {
      // zu spät, zu lang oder unnötig viel Umsteigen raus
      var best = Math.min.apply(null, opts.map(function (o) { return o.arr; }));
      var minDur = Math.min.apply(null, opts.map(function (o) { return o.arr - o.start; }));
      var minBus = Math.min.apply(null, opts.map(function (o) { return o.buses.length || 9; }));
      opts = opts.filter(function (o) {
        return o.arr <= best + 45 * 60000 && (o.buses.length <= minBus || o.arr - o.start <= minDur * 1.4 + 5 * 60000);
      });
    }
    if (!opts.length) {
      $("dList").innerHTML = '<li class="empty">' + (viaStop ? "Über " + esc(viaStop.name) + " gibt es gerade keine sinnvolle Verbindung – direkt ist besser." : "Gerade keine Verbindung gefunden.") + "</li>";
      return;
    }
    var withBus = opts.filter(function (o) { return o.buses.length; });
    var pool = withBus.length ? withBus : opts;
    var fastest = pool.slice().sort(function (a, b) { return a.arr - b.arr || a.walk - b.walk; })[0];
    var wait = pool.filter(function (o) { return o.start > fastest.start + 60000 && o !== fastest && o.buses.length <= fastest.buses.length && o.arr <= fastest.arr + 6 * 60000; })
      .sort(function (a, b) { return a.arr - b.arr || a.start - b.start; })[0];
    var inside = pool.filter(function (o) { return o.arr <= fastest.arr + 30 * 60000; })
      .sort(function (a, b) { return a.walk - b.walk || a.arr - b.arr; })[0];
    fastest.tags.push("Schnellste");
    if (wait) wait.tags.push("Kurz warten");
    if (inside) inside.tags.push("Inside");
    var top = [fastest, wait, inside].filter(function (o, i, arr) { return o && arr.indexOf(o) === i; });
    var rest = opts.filter(function (o) { return top.indexOf(o) < 0; }).sort(function (a, b) { return a.start - b.start; }).slice(0, 4);
    var all = top.concat(rest);
    $("dList").innerHTML = all.map(function (o, i) {
      var dur = Math.round((o.arr - o.start) / 60000), go = Math.round((o.start - now) / 60000), b0 = o.buses[0];
      var chips = o.legs.map(function (l) {
        if (isWalk(l)) return '<span class="ch w">' + Math.max(1, Math.round((l.duration || 0) / 60)) + "</span>";
        return '<span class="badge sm">' + esc(l.transportation.number) + "</span>";
      }).join('<i class="sep"></i>');
      var tags = o.tags.map(function (t) { return '<span class="tag' + (t === "Inside" ? " in" : "") + '">' + t + (t === "Inside" ? " · " + Math.round(o.walk / 60) + " Min laufen" : "") + "</span>"; }).join("");
      var det = b0 ? "Linie " + esc(b0.transportation.number) + " ab " + esc(b0.origin.parent && b0.origin.parent.name || b0.origin.name) + " " + hm(new Date(legTime(b0.origin, "departure"))) : "Nur zu Fuß";
      det += " · " + (go <= 0 ? "jetzt los" : "los in " + go + " Min") + " · " + Math.round(o.walk / 60) + " Min zu Fuß";
      if (o.buses.length > 1) det += " · " + (o.buses.length - 1) + "× umsteigen";
      return (i === top.length && rest.length ? '<li class="sec">Weitere Verbindungen</li>' : "") +
        '<li data-i="' + i + '" class="opt' + (i < top.length ? " pri" : "") + '">' + (tags ? '<div class="tags">' + tags + "</div>" : "") +
        '<div class="r1"><b class="dur num">' + dur + '<small>Min</small></b><span class="tm mono">' + hm(new Date(o.start)) + " – " + hm(new Date(o.arr)) + "</span></div>" +
        '<div class="chips">' + chips + "</div><span class=\"det mono\">" + det + "</span></li>";
    }).join("");
    $("dList").onclick = function (e) {
      var li = e.target.closest("li[data-i]"); if (!li) return;
      var o = all[+li.getAttribute("data-i")]; if (o && o.buses.length) trackLeg(o.buses[0], o);
    };
  }

  /* Bus einer Verbindung verfolgen */
  function stopIdOf(pt) {
    var pid = pt.parent && pt.parent.id;
    return pid && pid.indexOf("de:") === 0 ? pid : String(pt.id).split(":").slice(0, 3).join(":");
  }
  function trackLeg(l, o) {
    var t = l.transportation, og = l.origin, de = l.destination, plan = parseTime(og.departureTimePlanned), dt = efaDT(new Date(plan));
    var p = ll(og.coord || [0, 0]), f = from();
    startTrack({ key: tripKey(t, dt), line: t.number, lineId: t.id, tripCode: t.properties && t.properties.tripCode, dest: cleanDest(t.destination && t.destination.name),
      stopId: stopIdOf(og), stopName: og.parent && og.parent.name || og.name, stopP: p, walk: dist([f.lon, f.lat], p), plan: plan, real: legTime(og, "departure"), refDT: dt,
      exitId: stopIdOf(de), exitName: de.parent && de.parent.name || de.name, exitT: legTime(de, "arrival"), journey: o });
  }
  $("btnDestBack").onclick = function () { setMode("near"); };

  requestAnimationFrame(frame);
  startGeo();
  loadAll();
})();
