export const SAMPLE = `---
name: my-hackathon-app
stack:
  backend: node-express
  frontend: react-vite
  database: supabase-postgres
deploy:
  backend: render
  frontend: vercel
env:
  backend:  [SUPABASE_URL, JWT_SECRET]
  frontend: [VITE_API_URL]
---

## Schema
users(id, email)

## Milestones
### M1 Auth and user table                  (area: backend)
Depends on: none
Acceptance:
- \`npm test -- auth\` passes
- POST /signup returns 201 and a session
### M2 Dashboard page                       (area: frontend)
Depends on: M1
Acceptance:
- \`npm run build\` succeeds
- e2e: login then see "Welcome"

## Smoke tests
- GET {BACKEND_URL}/health returns 200
- Open {FRONTEND_URL}, sign up, see the dashboard
`;
