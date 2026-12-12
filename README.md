# ReBu Radar

Live-Karte der RVV-Busse zwischen Uniklinikum und Stadtamhof (ca. ±2 km seitlich).

- **Suche oben:** „Wohin in Regensburg?“ – Ziel wählen, es wird kurz markiert, dazu die Bushaltestellen drumherum mit der Fahrzeit von dir aus („Universität 10 Min“). Antippen → den passenden Bus verfolgen.
- **In deiner Nähe:** nächste Abfahrten der umliegenden Haltestellen, deine Lieblingslinien zuerst.
- **Live-Karte:** alle Busse deiner Lieblingslinien fahren immer live auf der Karte, genau auf ihrer Strecke.
- **Tracker:** Abfahrt antippen → Countdown, Halte bis zu dir, „losgehen in … Min“.

## Wie die Position entsteht
Es gibt keine GPS-Daten der Busse. Die App lädt für jede Fahrt den kompletten Verlauf mit Linienweg und Echtzeit-Zeiten
(`XML_STOPSEQCOORD_REQUEST` von Bahnland Bayern / EFA) und berechnet daraus die Position zwischen zwei Haltestellen
(mit sanftem Anfahren und Abbremsen). Echtzeit wird alle 20 s (verfolgter Bus) bzw. 30–60 s (alle Busse) aufgefrischt.

## Technik
Reines HTML/JS ohne Build. Karte: MapLibre GL (lokal in `vendor/`), Vektorkarte von OpenFreeMap mit eigenem graustufigen Stil.
Daten per JSONP von `bahnland-bayern.de/efa` (wie im Küchen-Dashboard). Läuft über GitHub Pages, als App auf den Home-Bildschirm legbar.

Lokal starten: `python3 -m http.server` im Ordner, dann http://localhost:8000.

## Wenn der Browser die Daten blockiert
Manche Browser oder Werbeblocker blockieren den direkten Abruf bei bahnland-bayern.de. Dann weicht die App automatisch
auf eine kleine Weiterleitung bei Supabase aus (`supabase/functions/efa`, Edge Function `efa`), die nur die
lesenden Fahrplan-Endpunkte durchreicht.
