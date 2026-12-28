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
  - Optional spouse W-2 income, other ordinary income, federal credits (e.g. Child Tax Credit), and state/local tax % (defaults to `0%` Florida)
- **Coupled After-Tax Goal Tracker (`$200,000` default)**:
  - Designate any facility as **Auto-Balance** — dragging another facility's slider down immediately raises the balancing facility via binary search against the exact MFJ tax engine to keep your after-tax take-home at your target
  - Plan modes: **Full Year Plan**, **Remaining After Completed**, or **Beyond All Scheduled**
  - Solo comparison cards showing exact shifts & hours required at 100% Oviedo, 100% Osceola, or 100% VA
- **Shift Log & Monthly Calendar**:
  - Track **Completed** vs **Scheduled** shifts, bonus/holiday differentials, and notes
  - One-click status toggle, **Batch Add** for recurring shift blocks, CSV export, and JSON backup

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

## Deploy to Cloudflare (Free Tier)

### 1. Create the D1 database

```bash
npx wrangler login
npx wrangler d1 create netpaylog-db
```

Copy the returned `database_id` into `wrangler.jsonc` (`REPLACE_WITH_YOUR_D1_DATABASE_ID`), then initialize the tables:

```bash
npm run db:init:remote
```

### 2. Create Google OAuth 2.0 credentials

1. Go to [Google Cloud Console → APIs & Services → Credentials](https://console.cloud.google.com/apis/credentials).
2. Create an **OAuth consent screen** (External → Testing, or add your Gmail & your wife's Gmail under **Test users** — zero Google verification needed for personal use!).
3. Create an **OAuth Client ID** → **Web application**:
   - **Authorized redirect URI**: `https://netpaylog.<your-subdomain>.workers.dev/auth/google/callback`  
     *(or `https://yourdomain.com/auth/google/callback` if you attach a custom domain)*
4. Copy the **Client ID** and **Client Secret**.

### 3. Set secrets & your Gmail allowlist

```bash
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put ALLOWED_EMAILS
# Enter: you@gmail.com
```

### 4. Deploy

```bash
npm run cf:deploy
```

### Adding your wife's Gmail later

No code changes or redeploy required — just update `ALLOWED_EMAILS` with a comma-separated list:

```bash
npx wrangler secret put ALLOWED_EMAILS
# Enter: you@gmail.com,wife@gmail.com
```

*(Or edit `ALLOWED_EMAILS` directly in Cloudflare Dashboard → Workers & Pages → `netpaylog` → Settings → Variables and Secrets.)*

Each approved Gmail account gets its own isolated shift log & settings inside D1. *(If you ever want to share the exact same dataset instead of separate accounts, we can add a shared household ID flag.)*

### Alternative: Cloudflare Zero Trust Access

If you prefer managing login purely inside Cloudflare Zero Trust (One-Time PIN email or Google IdP) without configuring Worker OAuth secrets:
1. Enable **Cloudflare Access** on your custom domain / Worker route with an email allowlist policy.
2. Set `TRUST_CF_ACCESS = "true"` and `ALLOWED_EMAILS = "you@gmail.com"` in Worker vars/secrets.

---

## Tax Disclaimer

NetPayLog uses official IRS `2026` and `2027` Married Filing Jointly federal income tax brackets, standard deductions, Social Security wage bases, and Additional Medicare thresholds for planning estimates. It is not formal tax advice; verify final returns with your CPA or tax software.
