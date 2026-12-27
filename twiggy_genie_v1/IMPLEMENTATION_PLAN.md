# Build plan: Twiggy Genie

## What “master prompt” means

A master prompt is the stable instruction set that defines the assistant's role, tool-use behavior, safety boundaries, and communication style. It guides model behavior, but it cannot enforce security by itself. The database and commerce service must enforce every important rule on every write. The project version is in [`MASTER_PROMPT.md`](MASTER_PROMPT.md).

## Build in this order

### 1. Lock the contract and inspect the dataset

- Keep the required route, MCP endpoint, and eight tool names exactly as given.
- Inspect the JSON/CSV schemas and the 40 intents; write down missing or inconsistent fields before coding.
- Define diet semantics for `veg`, `jain`, `eggetarian`, and `nonveg`, plus conservative behavior when allergen data is missing.
- Preserve dataset IDs; verify import counts, the nine closed restaurants, and all eight injected descriptions.
- Decide and document the deterministic ETA formula, including the city-only eval profile fallback, and order simulator timings.

**Done when:** an import report shows expected counts, invalid rows, and field mappings; the rules are written in the README/architecture.

### 2. Create the deployable skeleton and database

- Set up the TypeScript app, database migrations, typed validation, environment config, and health endpoint.
- Create users, profiles, restaurants, dishes, carts, cart items, orders, order events, and confirmation tables.
- Implement idempotent seeding from the supplied JSON and verify restaurant/dish counts.

**Done when:** a clean database can be migrated and seeded repeatedly without duplicates.

### 3. Implement auth and user isolation

- Add normal sign-up/login with password hashing and signed sessions/tokens.
- Implement `POST /api/eval/token` exactly: validate profile, create a fresh user, return `{ "token": "..." }`.
- Resolve MCP bearer tokens on every request and scope all cart/order access to that resolved user.

**Done when:** two tokens see separate carts/orders and one cannot inspect or modify the other's resources.

### 4. Build the commerce service before the LLM

- Implement restaurant search and menu reads with filters and stable sorting.
- Implement cart add/view/edit semantics, one restaurant per cart unless the contract indicates otherwise.
- Add server-side policy checks for diet, allergens, availability, restaurant opening, ETA, and budget.
- Implement order status transitions and a deterministic simulator.

**Done when:** all business operations work through service/API calls without an LLM and return structured reason codes.

### 5. Add the MCP adapter and confirmation gate

- Expose the exact required tools on `/mcp` using Streamable HTTP and typed schemas.
- Make every tool delegate to the same commerce service as the web app.
- Implement opaque, expiring, one-use confirmations tied to authenticated user and cart snapshot.
- Revalidate inside the placement transaction; reject stale, wrong-user, expired, or reused confirmations.

**Done when:** a real MCP client can discover/call tools, and `place_order` cannot succeed without the matching valid preview id.

### 6. Add Genie conversational behavior

- Add the agent loop and versioned master prompt.
- Keep tool use bounded: search, inspect menu, add/edit, re-read cart, preview, wait for user approval, place.
- Support multi-turn edits using current cart state, not guessed conversation memory.
- Ask one focused clarification when a safety-critical or outcome-changing detail is ambiguous.
- Stream assistant text and readable tool activity to the UI.

**Done when:** the app always presents a current preview and requires explicit user approval before placement.

### 7. Build evals early and iterate against failures

- Run all 40 provided intents through the same production service/tool path when practical (the requirement is at least 25).
- Report task success, constraint violations, average tool calls, latency, and estimated/model-reported cost with method and sample size.
- Add cases for allergens, diet mismatch, ₹2,000 threshold, closed restaurants, stale confirmations, cross-user access, and injected catalogue text.
- Keep failures and fixes reproducible; never report fabricated or selectively rounded results.

**Done when:** one command runs the eval suite and writes a summary suitable for the README.

### 8. Finish the submission surface

- Add polished chat, visible tool trace, cart panel, setup instructions, `.env.example`, README, and architecture diagram.
- Deploy app and database, then test token creation and MCP calls against the public HTTPS deployment.
- Check the submission requirements: public repository, live link, no committed secrets, exact endpoint/tool names, setup, eval results, and feature status.

**Done when:** a reviewer can follow the README, get a test token, connect an MCP client, place a confirmed test order, and understand what is simulated.

## Agent decision policy

1. Parse the request into structured constraints; do not use the LLM to decide whether a dish violates policy.
2. If a needed detail is unclear, ask one question. Otherwise search with constraints.
3. Inspect candidate menus and let deterministic code filter/reject unsafe or unavailable items.
4. Explain the shortlist with returned facts and policy outcomes.
5. Apply requested cart changes and re-read the cart.
6. Preview the full current order. Wait for explicit approval.
7. For a total above ₹2,000, disclose the amount and require an additional explicit approval.
8. Place with the matching confirmation id; report only the result returned by the tool.

## Short walkthrough explanation

“Genie uses the model to understand what the customer means and to choose the next tool. It does not trust the model with safety or order state. Every write passes through one commerce service that applies profile, allergen, diet, availability, ownership, and budget rules. Before order placement, the service issues a short-lived confirmation bound to the exact user and cart snapshot; placement consumes it once in a transaction. The same tools power Genie and external MCP clients, so the behavior stays consistent. Our evals replay the supplied intents and report both task success and safety failures.”

## What we need from the user later

No provider key or connector is needed to write the architecture or build the deterministic backend. A hosted LLM key is needed only when enabling live model calls; deployment credentials and a public GitHub repo are needed for the final hosted submission. We can begin implementation with a local model stub and deterministic test harness, then connect the chosen provider when a key is available.
