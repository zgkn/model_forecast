# model_forecast

Interactive forecast map of **southeast Asia and Japan** (84-156E, 12S-50N) from the latest ECMWF open data, one tab per
model (**IFS** and **AIFS**), with a time slider over every forecast step.

```
pip install -r requirements.txt
python wind_forecast.py                  # -> output/index.html (+ output/data/)
python -m http.server -d output          # then open http://localhost:8000
```

The page loads its data with `fetch()`, so it has to be served over HTTP (opening the file directly does not work).
It also needs internet for the Leaflet library and the map tiles.

## What you can show

* **Shading** (one at a time): wind speed at 925 / 850 / 700 hPa, rain, relative humidity at 700 hPa, and
  **consecutive dry days** (see below).
* **Flow** (independent of the shading): 925 / 850 / 700 hPa wind as **arrows**, **streamlines**, or off.
* Wind speed uses your knots colour scale (5-kt bins). Rain is the amount in the preceding model step interval:
  **3 h for IFS, 6 h for AIFS** (IFS steps beyond +144 h are 6-hourly). Humidity is computed from specific humidity
  and temperature for both models (AIFS has no relative humidity field).
* Switching tab keeps the current valid time (nearest step). Play/pause, the slider and left/right arrow keys step
  through time. Hovering shows the values under the cursor.

## Consecutive dry days (CDD)

Fire-susceptibility layer from the 15-day precipitation forecast (`cdd.py`, tested in `tests/test_cdd.py`):

* `tp` (accumulated from the run start) is taken at the **00 UTC** steps out to +360 h; the difference between
  consecutive midnights is the rain of that UTC day (mm, negatives clipped; a missing midnight gives a NaN day).
  A 00Z run gives 15 full days, a 12Z run 14 (its first 12 h is a partial day and is dropped; the 06/18Z
  AIFS runs likewise), so a **15-day spell can only occur in a run that starts at 00Z**.
* A day is **dry** if it has less than 1 mm (missing data is not dry). The streak engine gives, per cell, the longest
  spell so far and the first day a spell reached 5, 10 and 15 days.
* Only land counts: Natural Earth land polygons (`land.geojson`) are sampled 4x4 per grid cell, land if at least 15%.
* The slider switches to **UTC days**: the colours show the longest dry spell **so far** (up to and including that day;
  the last day is the full-forecast maximum). Outlines of the regions that reach 5 / 10 / 15 days are for the whole
  forecast; click one for the earliest date, peak and area (4-connected regions, polygons follow the grid cells).
  `data/<model>_<run>_cdd.nc` (NetCDF, `max_cdd` and `first_day_ge_5/10/15`) can be downloaded from the page.
* IFS uses the latest run that has published step 360 (a 00/12Z run); AIFS its latest run. The CDD run can differ
  from the run of the animated layers and is named in the header.
* Limitations: streaks start at forecast day 0, so a dry spell already under way is under-counted; a UTC day is
  07:00-07:00 local in western Indonesia; skill of a deterministic forecast falls quickly beyond ~10 days.
* If the CDD analysis fails (no land, maximum 0, missing data) the site is still built without the layer and the
  workflow logs a warning. `--no-cdd` skips it.

## EPS tab (Singapore ensemble meteogram)

A third tab, **EPS · Singapore**, shows the latest ECMWF 10-day ensemble meteogram (EPSgram) for Singapore
(1.28967N, 103.85E). Nothing is downloaded or stored by the build: the page asks ECMWF Open Charts for the image
in the visitor's browser (`charts.ecmwf.int/opencharts-api/v1/products/opencharts_meteogram/`), starting with the
newest 00/12 UTC base time and stepping back to older runs until one exists, so it is always the latest available.
If the browser cannot load it there (for example ECMWF refuses cross-site requests) the tab shows links to the same
chart on ECMWF Open Charts instead. The place and product are set at the top of `viewer.js` (`EPS`).
Check ECMWF's terms for Open Charts for your use; the tab credits ECMWF Open Charts.

## CAMS tab (total and organic matter AOD)

A **CAMS** tab shows the CAMS global forecast of the aerosol optical depth at 550 nm, 3-hourly out to +120 h, with two
shadings to choose from: **Total AOD** (all species together: smoke, dust, sea salt, sulphate, ...; the default) and
**Organic matter AOD** (a smoke signal). Both use the same colour scale. Colour scale 0 to 5 (top class 5 and above): bins at 0.1, 0.2, 0.3, 0.5, 0.75, 1, 1.5, 2, 3, 4, 5.

* `cams.py` downloads it the way the AOD_PM project does: dataset `cams-global-atmospheric-composition-forecasts`
  from the Atmosphere Data Store with `cdsapi`, the newest 00/12 UTC cycle first and older cycles as fallback.
  It is cut to the map region, interpolated from CAMS's ~0.4 degree grid onto the 0.25 degree map grid and cached
  (`cache/cams_<cycle>.npz`, newest only, 0.02 AOD per count so 0 to 5.1 fits in a byte). One request returns both
  variables (`total_aerosol_optical_depth_550nm`, `organic_matter_aerosol_optical_depth_550nm`). Cached cycles from before
  the total AOD was added hold the organic matter AOD only and are ignored and fetched again. Each page file is ~60 KB.
* It needs an ADS key: add the repository secret **`CDSAPI_KEY`** (the key shown at
  https://ads.atmosphere.copernicus.eu/how-to-api once logged in) and accept the dataset's licence on the ADS site
  once. Locally put the key in `~/.cdsapirc` (`url: https://ads.atmosphere.copernicus.eu/api`, `key: ...`).
* Without the key, or if the download fails, the tab is left out and the workflow logs a warning (the last cached
  cycle is reused if there is one). `--models ifs aifs` skips CAMS; `--models cams` is CAMS only.
* The CAMS tab also draws the **ECMWF IFS wind** (arrows or streamlines, 925/850/700 hPa) on top of the AOD, for the
  same valid time as the CAMS frame (both are 3-hourly, so the times match exactly). The wind comes from the latest IFS
  run, so CAMS frames earlier than that run have no wind; the header then says "not available at this time". The
  wind file of one level (~3.5 MB) is loaded only when the CAMS tab is shown.
* Data: Generated using Copernicus Atmosphere Monitoring Service information.

## Wind convergence

The Shading menu has **Wind convergence** for each wind level (925, 850, 700 hPa and 10 m): minus the horizontal divergence of
the wind, in 10^-5 per second. Positive (blue) is convergence, negative (brown) divergence; values between -1.5 and 1.5
are left uncoloured. It is computed in the browser from the wind data already loaded, so nothing extra is downloaded, and
it follows the time slider. Method: `div = du/dx + dv/dy - v tan(lat) / R` on the sphere (the last term is the curvature
of the grid, 0.1 to 3 x 10^-5 at 10 to 50 N), with centred differences over two grid steps (0.5 degrees, one-sided at the
edge of the map), then a 3 x 3 binomial smoothing. Remember that a field of derivatives is noisy: single grid-point
features are not meaningful, and over steep terrain (925 and 850 hPa under the Tibetan plateau, the Himalaya) the
pressure-level winds are extrapolated by the model. Checked against an analytic wind field with a known convergence.

## 10 m wind

The wind has four levels: 925, 850 and 700 hPa and the **10 m wind** (`10u`, `10v`, published for both IFS and AIFS), written
`sfc` in the code (`WIND_KEYS`). Everywhere a level is chosen it is one more entry: the Shading menu ("Wind speed 10 m"),
the Flow menu (arrows and streamlines at 10 m), the CAMS tab's wind overlay, and the time-series chips ("10 m wind", on by
default). It is one more request per forecast step (about a third more download time) and a fourth wind file per model.
Caches written before it existed are ignored and refetched once. Open data also has 100 m wind and 10 m gusts (IFS only);
they are not used.

## Accumulated rain

The Shading menu of the IFS and AIFS tabs has **Accumulated rain**: rain summed over a **rolling window of N days that ends
at the time on the slider**. N is typed in the box (1 to 15) or chosen with the 1 / 2 / 3 / 5 d buttons, and is remembered in
the browser. The page sums the per-interval rain it already holds (0.1 mm per model interval), so nothing extra is
downloaded and a change of N redraws at once. The window is the N x 24 h before the slider time, so it always ends on a
model step; the legend note gives its start and end. Early in the run, when fewer than N days of forecast precede the
slider time, the window is cut at the start of the run and both the title and the note say so ("over the first 48 h",
"Only 48 h of forecast so far"). Colour scale: 1, 5, 10, 25, 50, 75, 100, 150, 200, 300 mm (top class 300+).

## Area time series (provinces and a box)

Click a province outline or the Singapore box (or pick the place in the panel's menu) to get the time series of the
current tab; click or drag on the charts to move the time slider. The places:

| Place | Area |
|---|---|
| Riau, Jambi, South Sumatra | provinces, Natural Earth admin-1 outlines |
| West, Central, South Kalimantan | provinces, same source |
| Cambodia, Lao PDR, Myanmar, Thailand, Vietnam | whole countries, Natural Earth admin-0 outlines (about 240, 310, 920, 690 and 450 grid cells) |
| Kota Tinggi, Mersing (Johor) | districts, geoBoundaries ADM2 outlines (about 4.5 and 3.6 grid cells) |
| Kyushu (Japan) | the 7 prefectures of the island merged into one outline (Natural Earth admin-1; the far southern Kagoshima islands left out), about 63 grid cells |
| Singapore | box, 0.5 x 0.5 degrees (the 2 x 2 grid cells around the island) |

* **Outlines:** `regions.geojson` (about 110 KB) holds the province, country and district outlines, rounded and simplified to 0.01
  degrees from Natural Earth 10m admin-1 and admin-0 (public domain) and, for the Johor districts, geoBoundaries gbOpen ADM2
  (CC BY 4.0, https://www.geoboundaries.org; credited in the page footer). `python tools/make_regions.py` rebuilds it (areas made of several admin-1 units, like Kyushu, are dissolved into one outline); add a province or country by adding a line to
  `REGIONS` there; the page picks it up with no other change.
  Natural Earth draws boundaries as it sees them, including in disputed areas.
* **On the map:** every area with a time series is always outlined (solid dark line with a white halo, drawn above the wind
  arrows), clickable or not; areas only a few cells wide (Singapore, the Johor districts) also get a small ring so they
  can be found when zoomed out. The one shown in the panel is drawn heavier.
* **Weights:** every 0.25 degree grid cell gets the fraction of it that lies inside the outline (measured on a 0.025
  degree sub-grid), so small areas are not lost between the nodes. A box is 1 on the nodes inside it (edges included).
* **Mean tab:** the weighted mean of the cells. Wind speed is the mean of the cells' speeds, wind direction is the
  direction of the mean wind vector, rain is the mean of the cells' rain, rain total the mean of their totals.
* **Max tab:** the largest value among the cells that are at least half inside the area (the best covered cell for a
  tiny area). Rain total is the largest per-cell total, not the sum of per-step maxima. There is no maximum of wind
  directions, so that variable is hidden on this tab.
* **Small areas:** a district of 3000-3500 km2 is only 3-5 model cells, so its mean is a blend of a few cells and its max
  is one of very few; read them as "the model's value around there", not as a district-wide result.
* **Remember:** the cells are 0.25 degree model grid cells (about 28 km), so a province maximum is a model-grid maximum,
  smoother than a station would see, and larger provinces have more cells to produce a high maximum.
* IFS / AIFS: wind speed at 925 / 850 / 700 hPa, wind direction, rain per model interval (3 h IFS, 6 h AIFS) as bars,
  rain total since +0 h, RH at 700 hPa. CAMS: total AOD and organic matter AOD (one chart, two lines), and the IFS wind speed (925 / 850 / 700 hPa, any combination)
  and direction, shown for 925 and 850 hPa by default; the Flow menu does not change these charts. Chips above the charts choose what is drawn (at least one stays on); the choice and the tab
  are remembered in the browser.
* The numbers are computed at build time (`timeseries.py`) and embedded in the page (about 5 KB per place and model), so
  the panel opens instantly and needs no extra download. On phones the panel is a sheet above the time slider.

## How it stays fast

* Each model and variable is a separate small binary file (`output/data/<model>_<run>_<var>.bin.gz`) loaded only
  when selected; the page itself is ~35 KB. A wind level is ~3.8 MB for IFS and ~1.6 MB for AIFS (gzip), humidity and
  rain a few hundred KB.
* The browser draws the fields itself from the raw grid (shading, arrows, streamlines on canvas layers), so there are
  no per-frame images to decode and changing a frame takes a few milliseconds.

## Options

| option | default | |
|---|---|---|
| `--models ifs aifs cams` | all | models to include; `cams` needs ADS credentials |
| `--max-step 240` | 240 | last forecast step in hours (IFS 00/12 UTC runs go to 360, 06/18 UTC to 144; AIFS to 360). 240 is about 1.3 times the data of 144 for IFS and 1.6 times for AIFS; a run whose later steps are not published yet is cached as far as it goes and completed by the next refresh |
| `--workers 4` | 4 | parallel downloads (S3 answers "503 Slow Down" if hit harder) |
| `--cache-dir` | `cache/` | where the cropped data is kept |
| `--no-fetch` / `--fetch-only` | | build from the cache only / refresh the cache only |
| `--no-cdd` | | skip the consecutive-dry-days layer |
| `--source google` | google | open-data mirror: `google`, `aws`, `azure`, `ecmwf`; if it fails the other of google/aws is tried (AWS throttles with `503 Slow Down` right after a release) |
| `--out` | `output/index.html` | |

Steps: IFS every 3 h (6 h after +144 h on 00/12 UTC runs); AIFS every 6 h. The region is set by
`LAT_N/LAT_S/LON_W/LON_E` at the top of `wind_forecast.py`; after changing it, set the same box in
`tools/make_coastlines.mjs` and regenerate `coastlines.geojson` / `land.geojson` (`cd tools && npm install world-atlas@2
topojson-client@3 && node make_coastlines.mjs`). The 249 x 289 grid is about 1.7 times the data of the earlier 88-150E,
12S-30N region, so a run is ~1.8 times larger to download, cache and load in the browser.

## Data cache (the `data` branch)

Downloading a run takes a while, so the cropped region (int16, ~50 MB for both models, plus the small CDD files) is kept in
`cache/<model>_<run>.npz`. When a newer run exists the old file is deleted. In CI the cache lives on the `data`
branch: a single commit that the workflow force-pushes whenever there is a new run, so the history never grows.

For development, get the data without touching ECMWF:

```
git clone --depth 1 --branch data https://github.com/zgkn/model_forecast cache
python wind_forecast.py --no-fetch        # builds the site from the cache in seconds
```

## Publishing (GitHub Pages)

`.github/workflows/pages.yml` runs four times a day (02:30, 08:30, 14:30, 20:30 UTC, after each ECMWF run is
released). It loads the `data` branch, refreshes the ECMWF data in a **time-boxed step** (12 min; ECMWF's server throttles
right after a new run appears and a failure there is tolerated), builds the site from whatever the cache holds,
updates the `data` branch, and deploys to GitHub Pages. A slow download therefore delays the newest data, never the deploy. A scheduled run that finds the live page (`runs.json`) already showing
the newest runs does not redeploy. Pushes to any branch build only; the default branch also deploys and writes
`data`. One-time setup: repository **Settings -> Pages -> Source: GitHub Actions**. Scheduled workflows only run
from the default branch.

## Map data

* Background tiles: Esri World Light Gray (or OpenStreetMap, layer control top right).
* Coastlines and borders: `coastlines.geojson` (Natural Earth 10m, public domain), drawn by the page so they show
  even if tiles fail.
* Weather data: ECMWF open data, CC BY 4.0.

## Files

* `wind_forecast.py` - download, cache and site build
* `viewer.html`, `viewer.css`, `viewer.js` - the UI that is inlined into the Folium page
* `cdd.py`, `cams.py`, `timeseries.py`, `tests/` - consecutive-dry-days engine, CAMS download, area time series and their tests
* `.claude/skills/generate-latest/SKILL.md` - the `/generate-latest` command for Claude Code: just triggers the workflow (no waiting,
  no report)
* `regions.geojson`, `tools/make_regions.py` - province outlines for the area time series (`python -m pytest`)
* `coastlines.geojson`, `land.geojson`, `tools/make_coastlines.mjs` - coastline/border/land data and its generator
