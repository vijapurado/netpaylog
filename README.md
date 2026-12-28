# NetPayLog

A private W-2 shift log, **Married Filing Jointly** federal/FICA tax calculator (`2026` & `2027` IRS brackets), and interactive **$200k after-tax goal planner** with coupled sliders — built to run on **Cloudflare Workers + Static Assets + D1** and secured strictly by **Google OAuth 2.0 (Gmail allowlist)**.

## Pre-Configured Facilities

| Facility | Hourly W-2 Rate | Shift Hours | Gross / Shift |
| --- | :---: | :---: | :---: |
| **Oviedo Free Standing ER** | `$202.50` | `12h` | `$2,430.00` |
| **Osceola Free Standing ER** | `$235.00` | `12h` | `$2,820.00` |
| **VA Fee Basis** | `$265.00` | `10h` | `$2,650.00` |

Rates and shift lengths can be adjusted anytime under **Tax & Deductions**.

---

## Features

- **Private Gmail-Only Access**: Built-in Google OAuth 2.0 (OIDC + PKCE + CSRF state) in the Cloudflare Worker with D1-backed hashed sessions and a strict `ALLOWED_EMAILS` allowlist. Access fails closed if no email is configured. Adding your wife later takes one command (or editing a variable in the Cloudflare dashboard).
- **Live Married Filing Jointly Tax Engine (`2026` & `2027`)**:
  - Exact IRS 2026 & 2027 MFJ brackets, standard deduction (`$32,200` / `$33,200`), or custom itemized deductions
  - Social Security `6.2%` wage base cap (`$184,500` in 2026 / `$192,300` in 2027) + **multi-employer excess Social Security withholding notice** when working across separate W-2 EINs
  - Medicare `1.45%` + **Additional Medicare Tax (`0.9%` over `$250,000` MFJ)**
  - Pre-tax deductions: Traditional `401(k)/403(b)/TSP`, `HSA`, Health/Dental/Vision (`Sec. 125`), `FSA`, other pre-tax (`457b`)
  - Post-tax deductions: Roth `401(k)` / disability / dues (reduces cash take-home without altering taxable income)
  - Optional spouse W-2 income, other ordinary income (interest, short-term gains), **Brokerage Dividends (1099-DIV)** with qualified (`0%/15%/20%`), non-qualified (ordinary brackets), `3.8%` NIIT above `$250,000` MFJ MAGI, and a **Reinvested (DRIP)** toggle (subtracts only the tax bill from cash take-home so your goal covers the IRS bill), and federal credits (automatic Child Tax Credit + other credits); Florida 0% state income tax
- **Coupled After-Tax Goal Tracker (`$200,000` default)**:
  - Designate any facility as **Auto-Balance** — dragging another facility's slider down immediately raises the balancing facility via binary search against the exact MFJ tax engine to keep your after-tax take-home at your target
  - Plan modes: **Full Year Plan**, **Remaining After Completed**, or **Beyond All Scheduled**
  - Solo comparison cards showing exact shifts & hours required at 100% Oviedo, 100% Osceola, or 100% VA
- **Shift Log & Monthly Calendar**:
  - Track **Completed** vs **Scheduled** shifts, bonus/holiday differentials, and notes
  - One-click status toggle, direct **Google Calendar sync** (VA & HCA/Qgenda), CSV export, and JSON backup

---

## Local Development

```bash
npm install
npm run test:tax   # Verify 2026/2027 IRS tax engine & goal solver math
npm run dev        # Frontend preview at http://localhost:5173 (localStorage mode)
```

To test the full Cloudflare Worker + D1 backend locally:

```bash
cp .dev.vars.example .dev.vars
npm run db:init:local
npm run cf:dev
```

---

## Deploy to Cloudflare Pages (`netpaylog.pages.dev`)

NetPayLog uses **Cloudflare Pages Functions** (`functions/api/[[path]].js` and `functions/auth/[[path]].js`) so you keep the clean `netpaylog.pages.dev` domain **and** get full cross-device **D1 cloud sync** + **Gmail allowlist login**.

There is no `wrangler.jsonc` lock-in in the repo root, so you can configure your D1 binding and secrets directly in the Cloudflare Pages dashboard.

### 1. Create the Pages project from GitHub

In **Cloudflare Dashboard → Workers & Pages → Create → Pages → Connect to Git**, select `vijapurado/netpaylog` and use:
- **Production branch:** `main`
- **Framework preset:** `Vite` *(or `None`)*
- **Build command:** `npm run build`
- **Build output directory:** `dist`

Click **Save and Deploy** — your site deploys right away to `https://netpaylog.pages.dev`.

### 2. Create & initialize the D1 database (cloud sync)

1. Go to **Storage & Databases → D1 SQL Database → Create**.
2. Name it `netpaylog-db` and create it.
3. Open the **Console** tab inside `netpaylog-db`, paste the contents of `schema.sql`, and click **Execute**.

### 3. Attach the D1 binding to Pages

1. Go to **Workers & Pages → `netpaylog` → Settings → Bindings**.
2. Click **Add → D1 database**:
   - **Variable name:** `DB` *(exact match)*
   - **D1 database:** `netpaylog-db`
3. Save (add it for **Production**; optionally also for Preview).

### 4. Create Google OAuth 2.0 credentials

1. Go to [Google Cloud Console → APIs & Services → Credentials](https://console.cloud.google.com/apis/credentials).
2. Configure the **OAuth consent screen** (External → Testing, add your Gmail & your wife's Gmail under **Test users** — no Google app verification needed for personal use).
3. Create an **OAuth Client ID** → **Web application**:
   - **Authorized JavaScript origin:** `https://netpaylog.pages.dev`
   - **Authorized redirect URI:** `https://netpaylog.pages.dev/auth/google/callback`
4. Copy the **Client ID** and **Client Secret**.

### 5. Set Environment Variables (Secrets) in Pages

1. Go to **Workers & Pages → `netpaylog` → Settings → Variables and Secrets**.
2. Add these for **Production** (encrypt the client secret):
   - `GOOGLE_CLIENT_ID` = your Google OAuth Client ID
   - `GOOGLE_CLIENT_SECRET` = your Google OAuth Client Secret
   - `ALLOWED_EMAILS` = `you@gmail.com`
3. Go to **Deployments** and click **Retry deployment** on your latest build (so the new D1 binding & env vars attach).

### Adding your wife's Gmail later

No code changes needed — edit `ALLOWED_EMAILS` in **Settings → Variables and Secrets**:

```
you@gmail.com,wife@gmail.com
```

Then retry the latest deployment (or push a commit). Each approved Gmail account gets its own isolated shift log & settings inside D1.

### Alternative: Cloudflare Zero Trust Access

If you prefer managing login purely inside Cloudflare Zero Trust without configuring OAuth secrets:
1. Enable **Cloudflare Access** on `netpaylog.pages.dev` with an email allowlist policy.
2. Add `TRUST_CF_ACCESS = true` and `ALLOWED_EMAILS = you@gmail.com` in **Variables and Secrets** (keep the `DB` D1 binding attached for cross-device sync).

---

## Tax Disclaimer

NetPayLog uses official IRS `2026` and `2027` Married Filing Jointly federal income tax brackets, standard deductions, Social Security wage bases, and Additional Medicare thresholds for planning estimates. It is not formal tax advice; verify final returns with your CPA or tax software.
