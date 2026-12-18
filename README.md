# Paseo

Boston events worth the walk. A personal events finder built on
[The Boston Calendar](https://www.thebostoncalendar.com), with filters,
free events first, and walking routes from home.

## How it runs

- `scraper/scrape.py` pulls the next 9 days of events and writes
  `site/data/events.json` and `site/data/routes.json`. Settings (home
  address, pacing) are in `config.json`. Fetched pages are cached in
  `data/cache/` so each event page is only fetched now and then.
- `.github/workflows/refresh-and-deploy.yml` runs the scraper twice a day,
  saves the new data to the repo, and publishes `site/` with GitHub Pages.
  You can also run it by hand from the Actions tab ("Run workflow").

## One-time setup

1. Settings > General > Danger Zone > Change visibility > Public
   (GitHub Pages is free only on public repos).
2. Settings > Pages > Build and deployment > Source: **GitHub Actions**.
3. Actions tab > "Refresh events and publish" > Run workflow.

The site then lives at `https://<username>.github.io/paseo/`.

## Run it locally

```
pip install -r requirements.txt
python scraper/scrape.py
cd site && python -m http.server 8000
```
