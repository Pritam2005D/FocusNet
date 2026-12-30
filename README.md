# FocusNet

A student-focused study and mindful-browsing project with a vanilla JavaScript dashboard, a Manifest V3 Chrome extension, and a local FastAPI + SQLite backend. The backend stores domain hostnames and timestamps only, never URL paths or page content.

## Run locally

Requires Node.js 18 or newer. From this folder, run:

```powershell
npm start
```

Open [http://127.0.0.1:4173](http://127.0.0.1:4173). The app uses native browser JavaScript and has no package install step.

## Run the backend

From this folder, create and populate the backend environment, then launch FastAPI:

```powershell
python -m venv backend\.venv
backend\.venv\Scripts\python.exe -m pip install -r backend\requirements.txt
Set-Location backend
.\.venv\Scripts\python.exe -m uvicorn main:app --reload --port 8000
```

The default SQLite database is `backend\focusnet.db`. Set `DATABASE_URL` to use another SQLAlchemy database URL. The dashboard reads `http://127.0.0.1:8000`; CORS is enabled for local dashboard and extension requests.

## Smart Deep-Work Timing

Seed 14 realistic study sessions from the last 10 days, then start the backend:

```powershell
backend\.venv\Scripts\python.exe backend\seed_study_sessions.py
Set-Location backend
.\.venv\Scripts\python.exe -m uvicorn main:app --reload --host 127.0.0.1 --port 8000
```

In another terminal, start the dashboard:

```powershell
npm start
```

Open `http://127.0.0.1:4173`, sign in, and view the **AI Deep-Work Timing** card on the dashboard. Use **Test Notification** to preview a browser notification. The card uses `GET /api/smart-notification`; the endpoint falls back to a local calculation if Gemini is unavailable.

The configured Gemini Flash model is discovered from the account's model list and is set in `backend/smart_study.py`. `.env` contains the API key and is excluded by `.gitignore`; never commit it.

## User accounts

The dashboard requires an account. Register with a valid email address and a password of at least 12 characters containing uppercase and lowercase letters, a number, and a symbol. Passwords are stored as salted scrypt hashes; API sessions use expiring bearer tokens. Email format is checked, but mailbox ownership is not verified because this project has no email delivery provider configured. Study sessions, rules, and usage rows are associated with the signed-in user in SQLite.

The Chrome extension also needs to sign into the same account: open its **Backend & Privacy** tab, enter the backend URL and account credentials, and click **Sign in & connect**. This stores only the expiring access token in extension storage; the password is not saved.

## Connect the Chrome extension

Load `extensionsPVK` as an unpacked extension from `chrome://extensions/`. Open the extension popup, open **Backend & Privacy**, set the API URL to `http://127.0.0.1:8000`, and use **Sign in & connect** with the same account used on the dashboard. This turns off Demo Mode and stores an extension-specific access token; the password is not saved.

The backend is the shared source of truth for the timer. Starting, pausing, resuming, or ending a session in either client syncs to the other. The dashboard checks every 5 seconds; the extension checks when its popup opens and at least every 30 seconds in the background. Reload the unpacked extension at `chrome://extensions/` after updating its files.

## Project layout

- `backend/` contains the FastAPI service, SQLAlchemy models, and recommendation analysis.
- `src/api.js` and `src/store.js` connect the dashboard to FastAPI while retaining offline sample fallbacks.
- `src/data.js` contains navigation, sample analytics, recommendations, and initial UI state.
- `src/main.js` renders screens and handles dashboard interactions.
- `src/styles.css` contains the responsive design and shared component styles.
- `server.js` serves the static app locally.
