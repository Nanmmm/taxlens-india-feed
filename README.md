# TaxLens India — Automated JSON Feed

Zero-cost, auto-updating JSON feed (`updates.json`) for the standalone **TaxLens India** HTML app, updated every **6 hours** via GitHub Actions.

## What It Tracks
- **CBDT Updates:** Notifications, Circulars, Income-tax Rules 2026 amendments, Removal of Difficulties Orders, FAQs, and Form filing guidelines.
- **Case Laws & Judgments:** Recent Supreme Court (`SC`), High Court (`HC`), and `ITAT` rulings with court/outcome/topic tags and mapped `1961 ↔ 2025` Act section numbers.

## Live Feed URL
Once pushed to GitHub (`main` branch), the app fetches:
```text
https://raw.githubusercontent.com/Nanmmm/taxlens-india-feed/main/updates.json
```

## Sources
1. [TaxGuru Income Tax RSS](https://taxguru.in/category/income-tax/feed/) — CBDT updates & SC/HC/ITAT rulings.
2. Google News RSS — CBDT Notifications & Circulars (`incometaxindia`, `Rules 2026`, `Form 166/167/173`, etc.).
3. Google News RSS — SC / HC / ITAT Income Tax Judgments.
4. Best-effort official checks against `incometaxindia.gov.in` RSS endpoints (skipped gracefully when blocked by WAF/403).

All curated entries in `seed-baseline.json` are always preserved. A fetch error never wipes prior history.

## Disclaimer
Automated feed entries are informational summaries for research convenience. Always verify statutory text, notifications, forms, and due dates against Official Gazette PDFs on [incometaxindia.gov.in](https://www.incometaxindia.gov.in/).
