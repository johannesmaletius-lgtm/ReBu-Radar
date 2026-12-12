// Öffentliche Weiterleitung zu den Fahrplandaten von Bahnland Bayern (EFA) für ReBu Radar.
// Nur lesende Endpunkte, nur bahnland-bayern.de. Ergänzt CORS, damit Browser mit Blockern die Daten trotzdem bekommen.
const ALLOWED = new Set(["XML_DM_REQUEST", "XML_STOPSEQCOORD_REQUEST", "XML_COORD_REQUEST", "XML_STOPFINDER_REQUEST", "XML_TRIP_REQUEST2"]);
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const url = new URL(req.url);
  const ep = url.searchParams.get("ep") || "";
  if (!ALLOWED.has(ep)) return new Response(JSON.stringify({ error: "endpoint" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
  const q = new URLSearchParams(url.searchParams);
  q.delete("ep");
  q.delete("jsonp");
  q.set("outputFormat", "rapidJSON");
  try {
    const r = await fetch("https://bahnland-bayern.de/efa/" + ep + "?" + q.toString(), { headers: { "User-Agent": "ReBuRadar/1.0" } });
    const body = await r.text();
    return new Response(body, { status: r.status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=10" } });
  } catch (e) {
    return new Response(JSON.stringify({ error: "upstream", message: String(e) }), { status: 502, headers: { ...CORS, "Content-Type": "application/json" } });
  }
});
