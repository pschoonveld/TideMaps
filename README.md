# TideMaps

A map of predicted tidal currents for racing and cruising sailors. Pick a date, slide through the day, and every NOAA current station shows an arrow and its speed over satellite imagery or a NOAA nautical chart. Tap a station for its slack and max flood and ebb times. Add stations to a passage plan to see when you will reach each point and what the current will be doing there.

It is a plain static site: HTML, CSS and JavaScript, no build step and no server. Current predictions are pulled from NOAA ahead of time into JSON files that ship with the site.

## Run it locally

```sh
node scripts/fetch-noaa.mjs        # pulls ~13 months of predictions into data/ (about 20 to 40 minutes)
npx serve .                        # or any static file server, then open http://localhost:3000
```

Opening `index.html` straight from disk will not work, because browsers block `fetch()` on `file://` pages.

## Data

`scripts/fetch-noaa.mjs` uses the NOAA CO-OPS API:

1. It lists every current prediction station from the metadata API (`mdapi/.../stations.json?type=currentpredictions`), keeping the shallowest depth bin for stations that have several. Stations NOAA marks "weak and variable" have no predictions and are skipped.
2. For each station it asks the data API for `product=currents_predictions&interval=MAX_SLACK`, which returns each slack, max flood and max ebb with its time, speed and the mean flood and ebb directions.
3. It writes one file per month per 2° grid cell, so the site only downloads the area and month being viewed.

```
data/meta.json              date range, generation time, which cells exist each month
data/stations.json          id, name, lat, lng, bin, depth, flood and ebb direction, grid cell
data/2027-07/40_-72.json    { "ACT2071": [t0, v0, t1, v1, ...], ... }
                            t = minutes since the start of the month (UTC), v = knots x 100 (+ flood, - ebb, 0 slack)
data/coast.json             simple US coastline (Natural Earth), used only if map imagery cannot load
```

Options: `--start 2027-01-01 --end 2027-12-31`, `--bbox S,W,N,E` to limit the area (for example `--bbox 38,-77,46,-66` for the Northeast), `--concurrency 6`, `--out data`. Downloads are cached in `data/.cache`, so a re-run after a failure picks up where it stopped.

Between events the site uses NOAA's cosine rule, the same method as the original TideMaps:

```
v = v1 + (v2 - v1) * (cos(pi * (f + 1)) + 1) / 2,   f = (t - t1) / (t2 - t1)
```

## Map layers

- Satellite: Esri World Imagery, with Esri place labels.
- Nautical chart: NOAA ENC chart display service (WMS), `gis.charttools.noaa.gov`.
- Chart over satellite: the chart at 70% over the imagery.

Neither needs an API key. Both are free to use with attribution, which the map shows.

## Deploy

Any static host works: copy `index.html`, `css/`, `js/` and `data/` (without `data/.cache`).

The included GitHub Actions workflow (`.github/workflows/pages.yml`) pulls fresh data and publishes to GitHub Pages on every push to `main` and on the 1st of each month, so the year of predictions keeps rolling forward. To use it, push the repository to GitHub and set Settings > Pages > Source to "GitHub Actions". Point `tidemaps.com` at it with a CNAME record and the Pages custom domain setting.

## Code

- `index.html`: page shell.
- `css/app.css`: styles, mobile first, with a side panel layout from 760px wide.
- `js/tides.js`: loads data and interpolates currents.
- `js/app.js`: map, arrows, decluttering, date and time dock, station card, passage plan, search.
- `js/sponsors.js`: the "Brought to you by" sponsors that rotate in the bottom bar. Put logo files in `img/sponsors/` and set `logo` and `url`.
- `scripts/fetch-noaa.mjs`: data builder (Node 20+, no dependencies).

When several stations would overlap on screen, only the one with the strongest current is drawn, so zooming out keeps the busiest water visible without clutter. This can be switched off under the layers button.

Links can open a station at a time: `?s=ACT2201&t=2027-07-04T14:00`, or a view: `?ll=41.5,-71.35&z=11`.

## Deploying to tidemaps.com (GoDaddy hosting)

The workflow also uploads the built site over FTPS when these repository secrets are set
(Settings → Secrets and variables → Actions):

- The FTP host is set in the workflows (the server name GoDaddy shows under FTP → How to connect)
  (its TLS certificate is issued for that name, not for ftp.tidemaps.com)
- `FTP_USERNAME` / `FTP_PASSWORD` — an FTP account whose folder is the site's web root (`public_html`)
- `FTP_SERVER_DIR` (optional) — folder relative to that login's home, default `./`

Only files the workflow uploaded itself are ever updated or removed, so the other sites in
`public_html` are left alone.
