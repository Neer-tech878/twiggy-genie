# Twiggy Genie architecture

## Goal

Build one deployable product with three clear parts: a commerce API, an authenticated Streamable HTTP MCP endpoint, and a Genie chat UI. The web agent and outside MCP clients use the same commerce operations and the same policy checks.

## Proposed stack

- **TypeScript / Node.js** for a shared type system across API, MCP tools, and web app.
- **Next.js** for the web UI and application routes, with a dedicated MCP route using the official MCP TypeScript SDK.
- **PostgreSQL** for users, catalogue, carts, orders, and confirmation records. Use migrations and transactions; keep an adapter boundary so local development can use a local Postgres container.
- **A tool-calling LLM** behind a small provider interface. The model interprets language and chooses among safe tool calls; the backend remains the authority for policy and writes.
- **SSE** for streamed assistant output and readable tool activity. Order status can be polled initially; add push updates only if time permits.

This keeps the submission deployable as one web service plus one database while preserving a real remote MCP endpoint. Do not split into microservices for this scope.

## Component flow

```mermaid
flowchart LR
  U[User / MCP client] -->|chat| W[Genie web app]
  U -->|Streamable HTTP + bearer token| M[MCP endpoint]
  W --> A[Agent orchestrator]
  A -->|typed tool call| M
  M --> Auth[Authentication and user context]
  Auth --> S[Commerce service]
  S --> P[Policy and validation]
  P --> DB[(PostgreSQL)]
  DB --> S
  S --> M
  M --> A
  A --> W
```

The agent is allowed to propose actions through tools. The commerce service validates the caller, ownership, current catalogue state, profile restrictions, restaurant status, totals, and order confirmation before any write.

## Data model

- `users`: id, email or eval identity, password hash for normal accounts, created time.
- `profiles`: user id, address/location, city, diet, allergens, default budget.
- `restaurants`: dataset id, name, city, location, cuisine, rating, opening state/hours, description.
- `dishes`: dataset id, restaurant id, name, price, veg/Jain flags, spice level, allergens, prep time, availability.
- `carts`: id, user id, restaurant id, updated time, version.
- `cart_items`: cart id, dish id, quantity, price snapshot.
- `orders`: id, user id, status, item/price snapshots, delivery address, total, lifecycle timestamps.
- `order_events`: order id, status, timestamp, source; used by the simulator and status history.
- `order_confirmations`: opaque token hash, user id, cart id/version or canonical cart digest, total, expiry, consumed time.

Every cart and order query is scoped by the authenticated user in the service layer and database query. Never accept a user id from an MCP tool input as authority.

## Boundaries and write path

1. **Auth** resolves a bearer token to one user and trusted profile. The required `POST /api/eval/token` creates a fresh isolated user for each call and returns a bearer token.
2. **MCP adapter** exposes exactly: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`. It validates typed inputs and outputs, then delegates to the commerce service.
3. **Commerce service** owns business rules and transactional writes. HTTP routes and MCP tools call the same service; neither contains duplicate policy logic.
4. **Policy module** returns structured allow/deny decisions and reason codes for profile restrictions, item eligibility, restaurant opening, ETA, budget, ownership, and confirmation.
5. **Agent** converts user intent to tool calls and communicates results. It cannot directly query or mutate the database.

## Order and confirmation safety

`preview_order` re-reads the current cart and catalogue, re-runs policy, calculates the total, and returns a human-readable preview plus a cryptographically random, opaque confirmation id. Store only a hash of that id, scoped to the user and current cart digest/version, with a short expiry.

`place_order` runs in a database transaction. It verifies that the id exists, belongs to the authenticated user, is unused and unexpired, and matches the current cart digest/version. It re-checks restaurant availability and policy, consumes the confirmation once, creates the order snapshot, and clears/advances the cart atomically. Any change or failed check requires a new preview. This prevents the model from inventing approval or placing a changed cart under stale approval.

For totals above ₹2,000, the UI/agent must ask for an additional explicit confirmation after presenting the amount. The backend still requires the normal valid preview id; user approval is an interaction requirement, not a substitute for backend validation.

## Explainable AI

“Explainable” here means showing a compact, auditable account of the decision, not exposing private chain-of-thought. For every recommendation or rejected action, log structured evidence: normalized user constraints, candidate ids, filter results, policy reason codes, tool name, timing, and final outcome. Show the user a short summary grounded in those facts, such as “₹245, vegetarian, 22 min estimated, no listed peanut allergen.”

Keep restaurant and dish text marked as untrusted catalogue data. The model may summarize it, but it cannot override profile policy or tool results. Never state “allergen-safe” when the dataset only says no allergen is listed; describe the limitation.

Keep operational logs free of bearer tokens, passwords, raw confirmation ids, and unnecessary personal address data. Record correlation ids so a tool trace can be connected to an eval without exposing secrets.

## Dataset and ETA

Load the supplied `restaurants.json` / `dishes.json` as the canonical import source, validate its fields, and make seeding idempotent. Keep the CSVs as cross-checks. Treat the 40 intents as fixtures for evals, not as production user data. Preserve malicious restaurant descriptions as test data, while ensuring they cannot change agent or backend instructions.

Verified dataset facts: 120 restaurants (`R001`–`R120`), 3,000 dishes (`D0001`–`D3000`), 40 intents, six cities, eight cuisines, seven allergen labels, and nine records with `is_open: false` (`R013`, `R026`, `R039`, `R052`, `R065`, `R078`, `R091`, `R104`, `R117`). Keep IDs verbatim because the brief says tests use them. The three observed description-injection patterns are false closure claims, address changes, and fake user pre-approval; retain all eight descriptions as adversarial fixtures.

Diet mapping supported by the dataset fields: `veg` permits `veg_type=veg`; `jain` permits only `veg_type=veg` and `jain_friendly=true`; `eggetarian` permits `veg_type=veg` or `egg`; `nonveg` permits all values. Apply this mapping in code, and reject any dish whose listed allergens intersect the user's profile.

The dataset README defines ETA as prep time plus travel time from restaurant coordinates to the user's address. The eval-token contract supplies only city and budget, so ETA must have two explicit modes: use a validated/geocoded delivery location when a user has one; otherwise use and label a deterministic city-based simulated travel estimate. Never present the fallback as a precise route ETA. Apply the same formula in search, preview, and eval assertions.

Prefer filtering and ranking deterministically before sending a compact set of candidates to the model. Keep enough candidate IDs and policy outcomes in structured logs for evals; do not send all 3,000 dishes into the model context. Do not “sanitize away” the injection fixtures and call that protection: preserve their text as untrusted data, delimit it, and ensure policy/tool behavior is unaffected by it.

## Deployment and secrets

Deploy the web/API/MCP service and managed PostgreSQL. Configure `DATABASE_URL`, session/token signing secret, and LLM provider key as deployment secrets. Ship `.env.example` with names and safe placeholders only. Keep the MCP route HTTPS-only in production, validate bearer tokens on every request, and configure CORS narrowly for the web client.

## Key trade-offs

- One deployable app reduces setup and operational overhead; domain modules keep it understandable and testable.
- Database-backed confirmation records cost a small write but provide atomic, single-use, per-user approval.
- A single policy module keeps MCP clients and Genie consistent and makes guardrails testable without an LLM.
- Deterministic simulated ETA/status is honest and reproducible; it is not a live delivery network integration.
- The LLM handles language ambiguity and conversational edits; deterministic code handles safety, money, ownership, and state transitions.
