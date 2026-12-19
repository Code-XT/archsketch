# ArchSketch

Sketch a distributed system, push traffic through it and watch it break.

ArchSketch is a system design simulator, capacity planner and architecture critic that runs in the browser. Drag components onto a canvas, wire them together and set the load. A deterministic queueing model then shows you, live, which component saturates first, how latency builds up, what a component outage cascades into and what it all costs per month.

![The naive monolith preset under review: grade F, the database is the bottleneck](docs/screenshot.png)

## What you can do

- **Start from a real architecture in one click.** There are five presets:
  - *Naive Monolith*: one app server and one Postgres. It runs hot at 5k RPS and starts dropping requests past ~5.5k.
  - *URL Shortener / Read-Heavy Feed*: 100k RPS through a CDN, a least-connections LB, an app cluster, Redis and two replicas.
  - *Event-Driven Payments & Webhooks*: API gateway, Kafka, idempotent workers, a ledger DB and a dead-letter queue.
  - *Checkout with Service Fan-out*: a checkout API calls inventory, orders, fraud scoring and a payment provider in parallel. Inventory lives in a sharded NoSQL store with a few hot products. In a flash sale the provider's quota and the hot shard fail first.
  - *Global Chat*: WebSocket gateways in two regions behind a global traffic manager, Redis pub/sub between gateway instances, autoscaled workers storing and indexing messages, and a separate history-and-search endpoint.
- **Keep as many designs as you like.** The *Designs* panel lists the presets and, separately, *My designs*. *New design* starts a blank one. Any preset you change, or a design opened from a share link, can be kept with *Save as my design*. Your own designs save automatically in the browser (localStorage), reopen where you left off, and can be renamed, duplicated or deleted.
- **Build your own** from 16 components: clients (100 to 200k RPS, read/write mix), a global traffic manager (active-active or failover regions), CDN, API gateway with rate limiting, load balancer (round-robin or least-connections), app servers and microservices (count, size, autoscaling, how they call other services, timeouts and circuit breakers), WebSocket gateways, Kafka, worker pools (with autoscaling), Redis (hit rate, TTL, replicas), Postgres primary (with optional Multi-AZ standby), read replicas, a sharded NoSQL store (shards, copies, hot-key skew), a search cluster (nodes, shards, replicas), object storage, and third-party APIs (latency, error rate, quota, retries, price per call).
- **Build quickly.** Select a component and add another: it is wired in the natural direction (a cache after a service, a load balancer in front of it) and placed beside it, with Undo. A connection that makes no sense (into Client Traffic, out of a database, a loop) is refused with the reason. *Tidy layout* in the canvas controls lays the design out left to right along the requests.
- **Use real providers' limits.** A third-party API can be filled in from Stripe, Google Geocoding, SendGrid or Twilio SMS. Quotas and prices come from their public docs (checked December 2026, linked in the inspector); latency and error rates are typical estimates. Every value stays editable, because your account's limits may differ. Nothing calls the real APIs: the simulator runs thousands of virtual requests a second, which would hit real quotas, cost money and need your keys.
- **Model several endpoints.** Each Client Traffic node is one traffic profile with its own rate, mix and payload; with more than one, the overview shows success and p99 for each.
- **Watch traffic.** Particles flow along every connection. Green means under 50 ms downstream, amber 50–250 ms or a component near capacity, red over 250 ms or requests being dropped. Particle density follows RPS and speed follows latency.
- **Break things on purpose.** *Chaos* opens the chaos lab:
  - **Partial faults per component**, grouped by layer, each with a strength slider. Infrastructure: lose instances, starved CPU or slow disk. Application: bad deploy errors, GC pauses. Data: cache flush, replica lag, read-only database, hot key, poison messages. Dependencies: provider errors and quota cuts. Plus a full outage.
  - **Network faults per connection** (select an edge): partition, added latency and packet loss.
  - **Global events:** traffic from 0.1× to 10×, flash sale, clients retrying every failure three times, autoscaling unavailable, losing an availability zone, flushing every cache.

  Faults apply live, are marked on the canvas, and are listed with a one-click restore. Load balancers route around dead backends, reads fall back from replicas to the primary, a dead cache stampedes the database, and a queue soaks up a spike and drains it later.
- **Run game days and load tests.** Fourteen scenarios play faults and traffic over simulated time, built for the design in front of you: a zone or region outage, database failover, bad deploy and rollback, retry storm, dependency brownout, cache stampede, network partition, slow disk, a surge with autoscaling down, Black Friday, finding the breaking point, a soak test and a daily wave. Scenarios that don't apply say why (for example "Needs a Redis Cache or CDN"). Each run is graded against your SLO, by default 99.9% of requests succeeding and the slowest 1% under 500 ms. The verdict gives the error budget burned, the time out of SLO, the first breach and how long recovery took. The canvas then replays the run: play, scrub, or step with the arrow keys.
- **Find the blast radius.** Each component is taken down in turn (plus a whole zone), ranked by the traffic its loss costs and checked against the SLO.
- **Know where you stand.** The bar along the bottom says in one sentence what is happening ("Postgres is near its limit at 98%, so a small spike will push it over"), suggests the most useful next step with its predicted effect (Apply / Show), and shows the **headroom**: how many times today's traffic the design takes before success drops below 99% or p99 passes 1 s, and which component gives out. The overview charts success and p99 from 0.1× to 3× today's traffic, with the breaking point marked.
- **See the bill.** A monthly cost estimate is split into compute, managed DB, cache, messaging, network and storage, with line items.
- **Get a review.** *Review* grades the design with an offline audit. Each finding comes with a one-click **auto-fix** that mutates the graph, such as adding a cache, buffering writes through Kafka, enabling a standby or scaling a pool, and a **preview** of what it would change (success, p99, monthly cost). Hovering a finding lights up the components it touches. The AI review is optional. With a Groq or Gemini key configured, *Run AI review* sends the topology and its simulated metrics to their free tier for deeper advice. Without a key the button is not shown, and everything else, including the audit and its auto-fixes, works the same.
- **Share.** *Copy full link* compresses the whole design (topology, configs, faults, SLO and layout) into the URL, so nothing is uploaded. With the Go API deployed, *Copy short link* saves a snapshot on the server and gives a short `?room=` URL instead. Later edits don't change a snapshot; sharing again makes a new link.

- **Use the space.** The rail on the left opens *Designs* or *Components*; the details panel on the right collapses too (`[` and `]` toggle them). On narrow screens both float over the canvas. The view refits when panels open or close.

![A 5× flash sale on the payments pipeline: the API stays at 100% success while Kafka builds a backlog](docs/flash-sale.png)

![A bad-deploy game day on the payments pipeline: the verdict card, the success and p99 timelines, and the canvas replaying the moment the API fails a quarter of requests](docs/game-day.png)

## How the simulator works

The engine (`frontend/src/engine/`) is pure, dependency-free TypeScript: same graph in, same numbers out. It is fast enough to re-run on every edit and on every 250 ms tick.

1. **Flow propagation.** Requests are split into four classes: `read`, `write`, `async` (queue consumption) and `repl` (replication). They are pushed from clients through the graph in topological order, and each kind of component routes them:
   - A CDN serves `hitRate` of reads at the edge.
   - A gateway admits up to `limitRps` and rejects the rest with 429.
   - A load balancer splits evenly (round-robin) or by capacity (least-connections) across healthy targets.
   - App servers use **cache-aside** (a Redis lookup, then misses go to replicas, then to the primary) and send writes to a queue if one is connected, otherwise to the primary. Caches also get invalidations.
   - A service connected to several other services (or third-party APIs) either **splits** traffic between them, or calls **all of them for every request**, in sequence or in parallel. A service connected to several datastores (Postgres, NoSQL stores) spreads its reads and writes across them.
   - A global traffic manager spreads users over healthy regions (active-active) or sends them all to the first healthy one (failover). Users moved to a region far from them pay `crossRegionMs` extra.
   - A WebSocket gateway pushes each message to `fanout` recipients and sends it to every pub/sub backplane (Redis or a queue) it is connected to. Connected users are `messages/s × seconds between a user's messages`, so they follow spikes and regional failover; users beyond what the instances can hold are rejected.
   - A search cluster gets `share` of a service's reads (searches) and writes (indexing), and every message a worker processes is indexed. A query costs more with more shards; a document is indexed on every copy.
   - Primaries replicate every write to their replicas.
   - Queues are consumed by their workers. Workers write to the primary and send `failureRate` of messages to a DLQ.
   - Cycles are detected and ignored.
2. **Each component is an M/M/c station.** With `c` servers (threads, connections or partitions) and per-class service times, the offered load is `a = Σ λₖ·sₖ` Erlangs and utilisation is `ρ = a/c`. The Erlang C probability of waiting is computed with the stable Erlang-B recurrence. Because the conditional wait is exponential, P(W > t) = C·e^(−(cμ−λ)t), and that gives closed-form p50 and p99 waits. Above capacity the component serves `c/a` of what arrives, drops the rest, and adds a timeout penalty to its latency.
3. **Backward pass.** End-to-end latency is `own + Σ fraction × downstream`, with p99 composed from the variance of each hop; parallel calls cost only the slowest one. Failure probability is `drop + (1 − drop) × downstream`, and fanned-out calls fail independently (a request survives only if every call does). Queue and replication edges are async boundaries: producers only pay for the enqueue.
4. **Queue dynamics.** Consumers pull at their full capacity. A queue's backlog grows by `inflow − consumption` per simulated second, five simulated seconds per UI tick, and drains at full consumer capacity once the inflow drops.
5. **Autoscaling.** Autoscaled app and worker pools aim for 60% utilisation between their minimum and maximum. A pool starts at the size its load needs; after a change, new instances take time to boot (the pool grows by about 50% a minute) and scale-in is slower (10% a minute), so a sudden spike is overloaded for a few simulated minutes. Pools are billed for their size at average load.
6. **Timeouts and circuit breakers.** A service's call timeout caps how long it waits on each dependency; the share of calls slower than the timeout (from a log-normal fit to the call's p50 and p99) becomes failures. With a circuit breaker, calls to a dependency failing more than half the time fail fast: only 5% go through as probes, which also takes load off the dependency (useful against retry storms).

Capacity per component, from `frontend/src/engine/catalog.ts` (servers × 1/service time):

| Component | Small | Medium | Large | XLarge |
| --- | --- | --- | --- | --- |
| App server, per instance (4 ms reads, 6 ms writes) | 2k rps | 4k | 8k | 16k |
| Worker, per instance (25 ms per message) | 160 msg/s | 320 | 640 | 1.3k |
| Postgres (40–320 connections; 6 ms reads, 15 ms writes) | 6.7k reads or 2.7k writes | 13k / 5.3k | 27k / 11k | 53k / 21k |
| Redis, per node (replicas add nodes) | 50k ops/s | 100k | 200k | 400k |
| Kafka, per broker | 33k msg/s | | | |
| NoSQL, per copy of a shard (2 ms reads; each write lands on every copy) | 4k reads | 8k | 16k | 32k |
| WebSocket gateway, per instance | 25k connections | 50k | 100k | 200k |
| Search, per data node (query: 1 ms + 0.6 ms per shard) | 8 query slots | 16 | 32 | 64 |

A NoSQL store's capacity is set by its **hottest shard**. With `n` shards and hot-key skew `k`, the busiest shard gets `1/n + k·(1 − 1/n)` of the traffic, so adding shards stops helping once a few keys dominate.

A **third-party API** has no capacity of its own to tune. It answers in `latencyMs` (p99 ≈ 3×), fails `errorRate` of calls and rejects calls above its quota. Callers retry failed calls up to `retries` times. Retries hide occasional errors, but over the quota every rejection causes another call, and the simulator solves for that feedback loop.

The global traffic manager, CDN, gateway, load balancer, object storage and third-party APIs are modelled as managed services that scale out without limit. They add latency, and the gateway can rate-limit.

Costs are rounded on-demand list prices at 730 h/month. Request-priced items (gateway, CDN, LB capacity units, S3 requests, egress) assume average traffic is 30% of the simulated peak.

This is a teaching model, not a benchmark. Its numbers are internally consistent order-of-magnitude figures, which is enough to show *why* a design breaks and what fixes it.

### Chaos and game days

Faults act inside the simulation rather than on its output, so their effects cascade the way real ones do:

- **Capacity and speed.** Lost instances shrink the queueing model. Slowdowns stretch service time, so a starved component saturates sooner. GC pauses add to its tail latency.
- **Failures.** Error faults fail requests after they used capacity. A read-only database rejects writes only. A cut connection makes callers wait out their timeout (3 s without one) and then fail.
- **Network.** Packet loss adds a 200 ms retransmit to the share of calls that lose a packet, and fails the few that lose every try.
- **Retries.** Client retries are solved as a feedback loop: failures add load, which adds failures. A user's request fails only if every attempt does.
- **Zone loss.** Losing a zone takes down components that live in one zone and removes a third of the capacity of anything spread over three. Multi-AZ databases are unavailable for a 60 s failover.

A game day is a list of timed events over a traffic shape (steady, ramp, climb or wave); events can fade back out to model a recovery. The design is simulated tick by tick (at most 240 ticks), so queues fill and drain and autoscalers boot instances as they would. Each tick counts as out of SLO when success or the p99 misses the target. Availability burn is the share of the error budget used; latency burn compares slow requests with the 1% the target allows. Runs and blast-radius sweeps happen in a Web Worker, on a copy of the design with its live faults removed.

### The offline audit

`frontend/src/engine/audit.ts` runs these checks:

- **Single points of failure, found by a chaos probe.** Every component is killed in turn and the graph is re-simulated. If success drops by more than 1% and the component has no internal redundancy (2+ instances, a standby, a replica, a 3-broker quorum or 2+ copies of each shard), it is a SPOF. This catches graph cut-vertices *and* load-bearing components, such as a cache whose loss would stampede the DB.
- **Capacity:** saturation (over 85%), overload, read-heavy databases with no cache, synchronous write bottlenecks, reads on a replica-less primary, queues falling behind or without consumers.
- **Missing protection:** workers with no dead-letter queue, no rate limiter in front of a busy client, round-robin over uneven pools, read-heavy global traffic with no CDN.
- **Dependencies and data:** a third-party API near or over its quota, retry storms, slow providers on the request path, calls to providers without a timeout, hot partitions in a sharded store, and over-sharded search.
- **Regions and realtime:** a region whose loss the others cannot absorb (each region is taken down in turn and re-simulated), a single region behind a traffic manager, and WebSocket gateways with no pub/sub between instances.
- **Scaling:** pools still booting instances after a spike, and autoscaled pools capped at their maximum.
- **Hygiene:** cycles, offline components, orphans.

Fixes are declarative patch ops (`update` / `add` / `connect` / `disconnect`). The validator that guards them also guards LLM output: only known kinds, existing ids and clamped config values get through.

## Performance

One simulation pass takes 0.1–0.4 ms for the presets and about 5 ms for a 120-component design, so the canvas re-simulates on every edit and every 250 ms tick. The heavier work (headroom search, load curve, the review's chaos probes and fix previews: about a hundred simulations) runs in a Web Worker once edits pause. So do game days, which take 30–80 ms each for the presets, and blast-radius sweeps. Particles have a global budget and disappear when zoomed far out, and large designs render only what is on screen. Measured in headless Chromium, the 120-component design holds 60 fps idle, under a flash sale, while dragging, and with the review open.

## Repository layout

```
frontend/                Next.js 15 (App Router), React 19, @xyflow/react, Tailwind CSS 4
  src/engine/            simulator, queueing maths, cost model, audit, analysis (headroom, load curve,
                         fix previews, insight), patch ops, schema, share codec (+ tests)
  src/lib/               saved designs, connection rules, tidy layout, analysis Web Worker, panel state
  src/server/critic.ts   Groq → Gemini → offline review pipeline (+ tests)
  src/app/api/critique/  POST /api/critique, GET reports which providers are configured
  src/components/        canvas, node plates, particle edges, inspector, chaos, review drawer, share menu
backend/                 Go 1.27 stdlib HTTP API with pure-Go SQLite (modernc.org/sqlite)
  internal/graph/        server-side schema and topology validation
  internal/store/        SQLite and in-memory room stores
  internal/server/       /healthz, /api/validate, /api/rooms, CORS, rate limiting
docker-compose.yml       web on :3000 and api on :8080
```

## Running it

You need Node 24 and Go 1.27 or newer.

```bash
# Frontend (the whole app works without the backend)
cd frontend
npm ci
npm run dev            # http://localhost:3000
npm test               # 89 Vitest tests: engine, audit, patching, share codec, critic
npm run build

# Backend (optional: short links and server-side validation)
cd backend
go test ./...
DATABASE_PATH=./data/archsketch.db ALLOWED_ORIGINS=http://localhost:3000 go run ./cmd/api
# then start the frontend with NEXT_PUBLIC_ROOMS_API_URL=http://localhost:8080

# Everything in containers
cp frontend/.env.example .env      # optionally add GROQ_API_KEY / GEMINI_API_KEY
docker compose up --build
```

### Configuration

| Variable | Where | Purpose |
| --- | --- | --- |
| `GROQ_API_KEY`, `GROQ_MODEL` | frontend (server) | AI review via Groq (default model `llama-3.3-70b-versatile`) |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | frontend (server) | AI review via Gemini, also used as the fallback after Groq (default `gemini-2.5-flash`) |
| `NEXT_PUBLIC_ROOMS_API_URL` | frontend (build time) | Base URL of the Go API; enables *Copy short link* |
| `PORT`, `DATABASE_PATH` | backend | Listen port (8080); SQLite file, or `memory` |
| `ALLOWED_ORIGINS` | backend | Comma-separated CORS allow-list |
| `WRITES_PER_MIN`, `TRUST_PROXY` | backend | Per-IP POST limit (30/min); trust `X-Forwarded-For` only behind your own proxy |
| `MAX_ROOMS` | backend | Cap on stored rooms (100,000); further saves return 507 |
| `TRUST_PROXY` | frontend (server) | Set to `true` behind a proxy that overwrites `X-Forwarded-For`. It is automatic on Vercel. Without it, the critic's rate limit is shared by all callers |

Both free tiers are enough: one review is a single request of a few thousand tokens.

### Deploying

- **Vercel:** import the repo and set *Root Directory* to `frontend`. `frontend/vercel.json` gives the critic route a 30 s budget. Add the LLM keys as environment variables.
- **API:** `backend/Dockerfile` builds a non-root image with a `/data` volume and runs on any container host (Fly.io, Render, Railway, a VM). Set `ALLOWED_ORIGINS` to your Vercel URL, then set `NEXT_PUBLIC_ROOMS_API_URL` on Vercel and redeploy.

## Security notes

- LLM keys stay on the server. The browser only learns *whether* a provider is configured.
- Every graph from a URL, a room, an API body or an LLM is sanitised: known kinds only, bounded ids and labels, clamped configs, size limits. Share links are size-capped before and after decompression.
- The critic route re-simulates the graph server-side instead of trusting client metrics. It caps bodies at 256 KB while streaming, so chunked uploads are covered too, and bounds the SPOF probe to the 40 busiest components. It rate-limits at 8 reviews per client and 60 per instance per minute. Client IPs come from proxy headers only on Vercel or with `TRUST_PROXY=true`. The limiter is per instance and best-effort, so use your platform's firewall for hard limits.
- The Go API caps bodies at 256 KB, rate-limits writes per IP, uses an exact-match CORS allow-list and parameterised SQL, and stores only normalised documents: known config keys, truncated labels, valid edges. A room quota protects the disk.
- Short-link ids are random, 10 characters long (about 58 bits), and act as unguessable links. A short link is public to anyone who has it and never expires. (Internally they are called rooms: `?room=`, `/api/rooms`, `MAX_ROOMS`.)

## License

MIT
