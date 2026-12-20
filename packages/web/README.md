# Moonlighter web app

Plain static files in `public/` plus one server function in `api/`. No build step.

## Deploy on Vercel

1. Copy `public/*` (except `config.example.js`), `api/`, `vercel.json` and a `package.json` containing `{ "type": "module" }` into one folder.
2. Add `config.js` next to `index.html` (start from `config.example.js`): your Supabase project URL and its **anon** key. Never put a `service_role` key anywhere in this folder.
3. In `vercel.json`, replace `YOUR-PROJECT-REF` in the Content-Security-Policy with your Supabase project reference. The policy is sent as a header and names exactly one Supabase host.
4. Set these environment variables on the Vercel project: `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `GROQ_API_KEY` (mark the Groq key sensitive). `GROQ_MODEL` is optional.
5. Deploy. The Ask chat calls `/api/ask`, which checks the user's Supabase login and reads only that user's rows.

Run the schema in `supabase/schema.sql` first, turn off sign-ups, and create the single user in the Supabase dashboard.
