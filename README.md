# Tire shop storefront

Tire sales, installation and seasonal tire storage for a shop in Markham, Ontario:
an online storefront with vehicle fitment search, a pay-in-store checkout with bay
booking, customer accounts, and the shop's back office (orders, money, storage racks,
appointments, catalogue, promotions, staff).

Next.js 16 (App Router) · React 19 · TypeScript · Postgres via drizzle-orm · Tailwind CSS v4 ·
three.js. The design system is locked: see `CLAUDE.md` and `designPrototype/README.md`.

## Run it on your computer

```powershell
npm install
npm run db:snapshot      # builds the demo database (data/demo-snapshot.tar.gz)
Set-Content .env.local "DEMO_MODE=1"
npm run dev              # http://localhost:3000
```

`DEMO_MODE=1` runs the whole shop on an in-memory copy of the seeded demo database. Sign in
with `amara.osei@example.ca` (customer) or `owner@bandbtire.ca` (owner), password
`demo1234`. Mail the demo sends is at `/demo/inbox`.

## Commands

| | |
|---|---|
| `npm run dev` | the app on port 3000 |
| `npm run build` | production build: migrates the database when one is configured, then `next build` with secrets withheld (`scripts/build.mjs`) |
| `npm test` | the whole test suite, on an in-memory Postgres |
| `npm run lint` · `npm run typecheck` | |
| `npm run db:migrate` | apply migrations to `DATABASE_URL_DIRECT` or `DATABASE_URL` |
| `npm run db:snapshot` | rebuild the in-memory demo database |
| `npm run db:seed-demo` · `npm run db:demo-reset` | the hosted demo's database |
| `npm run db:create-owner` | the real shop's first owner login |
| `npm run db:reset` · `npm run db:seed` | a local development database only |

## Documentation

- `docs/DEPLOYMENT.md`: hosting the demo and the real shop, step by step.
- `.env.example`: every setting the app reads.
- `docs/KAISSA_STOREFRONT_INTEGRATION.md`: the connection to the shop's POS.
- `src/components/motion/README.md`: the motion system.
- `src/lib/chat/README.md`: the shop assistant.
- `docs/compliance/`: the data inventory and breach register.
