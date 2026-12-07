# Drone Security Analyst Agent — Engineering Report

> **Role:** Agentic AI Engineer Hiring Assignment (FlytBase)  
> **Live Architecture Spec:** [Architecture.MD](./Architecture.MD) · **Design Notes:** [Decision.md](./Decision.md)

---

## 1. Problem & Operational Framing

Docked autonomous drones operate very differently from stationary CCTV cameras. Rather than recording 24/7 continuous streams, enterprise docks fly scheduled patrol sorties or event-triggered missions, and aerial video carries hover drift, gimbal shake, and shifting altitude/GPS coordinates.

Sitting **downstream of FlytBase OS** (which already manages dock scheduling, mission dispatch, and flight control), our **Drone Security Analyst Agent** consumes incoming aerial video feeds paired with structured telemetry to:
1. Extract sharp, non-blurred keyframes (~1 FPS) from moving drone footage.
2. Track objects and behavioral patterns across an **entire clip** (e.g., midnight loitering across consecutive seconds) without leaking visual context between separate flights.
3. Cross-reference observations against standalone telemetry and long-term property history to raise security alerts, actionable recommendations, curated property logs, 1-sentence clip summaries, and tool-backed follow-up answers.

---

## 2. Approach & System Architecture

```mermaid
flowchart LR
    subgraph Client ["Browser Mission Control (Next.js App Router)"]
        Controls["Simulation Controls\n(Ford F150 · Midnight Loitering · Reset · Upload)"]
        Selector["Canvas Sharpness Selector\n(3 candidates/sec + Loitering Heartbeat)"]
        Telemetry["Scenario: zone + start time\n(telemetry derived from site plan)"]
        Workspace["Video Feed · Timeline · Dual Logs · Frame Grid"]
        SideChat["Side Chat Panel\n(Instant SQL Search + Tool-Calling Q&A)"]
    end

    subgraph Server ["Vercel Serverless Backend"]
        SSE["POST /api/missions/analyze-frame (SSE)"]
        Stage1["Stage 1: Vision Observer\n(global.anthropic.claude-haiku-5-5)"]
        Stage2["Stage 2: Policy Analyst LLM\n(global.anthropic.claude-sonnet-5-5, Conditional)"]
        Stage3["Stage 3: Clip Summarizer & Chat\n(global.anthropic.claude-sonnet-5-5)"]
    end

    subgraph DB ["Supabase Postgres (Drizzle ORM)"]
        Tables["missions · frame_index · entity_sightings\nalerts · curated_logs · system_logs"]
    end

    Controls --> Selector & Telemetry --> SSE
    SSE --> Stage1
    Stage1 -->|hasActivity / tracked entities| Stage2 --> Tables
    Stage1 -->|empty clear frame| Tables
    SSE -->|Live logs, frames, alerts| Workspace
    SideChat -->|Keyword filter| Tables
    SideChat -->|Natural-language Q&A| Stage3 -->|4 Drizzle tools| Tables
```

### Key Architectural Decisions

1. **Client-Side 3-Candidate/Sec Canvas Sharpness Selector (`src/lib/video/frame-selector.ts`):**
   - *Why:* Bundling native `ffmpeg` or OpenCV inside Vercel serverless functions risks bundle size limits and timeouts, and naive `1.000s` frame sampling picks motion-blurred drone frames.
   - *How:* For every 1-second bucket, the browser samples 3 candidate frames (`+0.00/+0.33/+0.66s`) onto a `160×90` grayscale `<canvas>`, computes edge-gradient sharpness (`mean(|I[x+1,y]-I[x,y]| + |I[x,y+1]-I[x,y]|)`) and picks the sharpest frame above `DEFAULT_MIN_SHARPNESS_FLOOR`. Because extraction runs before the VLM, the demo keeps every sharp second (`retainStaticFrames`) so dwell times stay exact; static-frame skipping is available as an opt-in.

2. **Site Plan + Scoped Scenario Telemetry (`src/lib/site/site-plan.ts`, `src/lib/video/telemetry.ts`):**
   - *Iteration:* The first version shipped hand-written per-second waypoints (GPS, altitude, speed, heading, battery, gimbal, flight mode) per clip. No rule used most of these fields, the files were tedious to write, and the VLM copied the site name from telemetry into its captions ("at the Sector 7 main gate").
   - *Final Design:* A single demo site plan (six zones, each with a position, a patrol altitude and a security profile: restricted hours, loiter-watch, normal activity) is the source of truth. A scenario is five fields (`clipId, title, video, zone, startTime`). Per-frame time, GPS and altitude are derived from it. Uploads pick a zone on the map plus a date and time. The VLM gets only the time, day part and reported zone, labelled *"NOT visual evidence"*. The Policy Analyst gets the whole site table, because the rules are written against zone properties rather than zone names.
   - *Evidence:* a daytime garage clip uploaded as *Loading Dock, 23:30* raised `RULE_RESTRICTED_HOURS_ACCESS` (HIGH). The model also flagged that the daylight footage contradicts the 23:30 telemetry, which shows it treats telemetry as a claim, not as ground truth.

3. **Clip memory + identity + day memory (`context.ts`, `identity.ts`, `day-memory.ts`):**
   - *Iteration 1:* a 5-frame sliding window forgot early events, so it was replaced by a running narrative plus a dwell table.
   - *Iteration 2:* the dwell table was keyed by a slug of the VLM's label (`blue-ford-f150`). This failed in practice: the loitering person became 5 keys (`person-in-dark-hoodie-standing-at-gate`, `…-walking-beside-gate`, …), so dwell reset constantly, and the night truck (`dark-blue-pickup-truck`) never matched the lunch truck.
   - *Final design:* identity is separated from description, in two parts.
     - **In-clip tracks (`T1`, `T2`…):** Stage 1 sees the previous frame image next to the current one, plus the table of active tracks, and says which track each subject continues. Code checks that answer (same category, not claimed twice, recent) and falls back to an appearance match only when exactly one lookalike exists.
     - **Day identities (`V1`, `P1`…):** the first time a track appears, it is compared against today's known identities of the same category, using their best earlier frame. An exact plate match wins outright; otherwise Sonnet compares the images and must reach 0.7 confidence, or a new identity is created.
   - **Day memory** (all patrols, identities and alerts of the operational day, 06:00 → 06:00) is rebuilt from Postgres for every frame and given to Stage 2 as text. It covers demos and uploads alike and ends only on Reset or the 06:00 rollover.

4. **Two-Stage Agent + LLM-First Policy Evaluation (`src/lib/agent/vision-observer.ts`, `policy-analyst.ts`):**
   - *Iteration:* Hardcoded `if/else` thresholds alone are brittle to unforeseen hazards and custom uploads. Conversely, sending every empty frame to a top-tier reasoning model wastes latency and credits.
   - *Final Design:* **Stage 1 (`Vision Observer`)** runs fast multimodal analysis on every selected frame. **Stage 2 (`Policy Analyst LLM`)** runs conditionally *only* when foreground activity or tracked entities exist, evaluating `SECURITY_POLICIES` (`RULE_NIGHT_LOITERING`, `RULE_RESTRICTED_HOURS_ACCESS`, `RULE_REPEAT_VEHICLE_ENTRY`, `RULE_UNFORESEEN_HAZARD`) against telemetry, per-track dwell, and today's cross-patrol memory. Thin deterministic helpers handle only exact `simulatedHour` parsing, `dwellSeconds` arithmetic, and track bookkeeping.

5. **Dual Log Streams & Side Chat Analyst (`src/components/MissionControlDashboard.tsx`, `SideChatPanel.tsx`):**
   - **Full System Logs** expose every pipeline step (`FRAME_SELECTOR`, `TELEMETRY`, `CONTEXT`, `VISION_OBSERVER`, `POLICY_ANALYST`, `SUMMARIZER`, `DB_INDEX`).
   - **Curated Security Logs** present clean, deduplicated property timeline events (including `"Everything normal"` patrol confirmations).
   - **Side Chat Panel** pairs `<100ms` direct SQL frame filtering (`GET /api/frames`) with multi-step tool-calling Q&A (`POST /api/chat`) over `search_frames`, `correlate_entity`, `get_alerts`, and `get_missions_and_logs`, rendering clickable `[Frame #id · HH:MM:SS]` evidence chips.

---

## 3. Tool & Model Choices

| Component | Choice | Reason |
| :--- | :--- | :--- |
| **Framework & Hosting** | Next.js 16 (App Router, TypeScript) + Tailwind CSS on Vercel | Single full-stack deployment with native SSE and UI stream Route Handlers. |
| **AI SDK & Provider** | Vercel AI SDK (`ai` v7.1.1 + `@ai-sdk/amazon-bedrock`) | Lightweight `Output.object` Zod validation and multi-step `streamText` tool calling without heavy orchestration overhead; avoids free-tier RPM throttling via AWS Bedrock. |
| **Models** | `global.anthropic.claude-haiku-5-5` (Stage 1) · `global.anthropic.claude-sonnet-5-5` (Stage 2, Summaries, Side Chat) | Verified live in `us-east-1` cross-region inference profiles; balances per-frame multimodal speed/cost with strong policy reasoning and tool use. |
| **Database** | Supabase Postgres + Drizzle ORM (`prepare: false`, `max_pipeline: 1`, `max: 3`, query/queue timeouts) | Transaction pooler (`:6543`) ensures serverless safety on Vercel, inline `~20KB` compressed JPEG thumbnails in `frame_index` eliminate bucket complexity, and an atomic `rate_limits` table enforces multi-tier IP + global quotas across serverless instances. |
| **Dataset** | Three recorded aerial clips (`ford-lunch` day/garage, `ford-night` night/main gate, `midnight-loitering` night/main gate) + 5-field scenario files + a demo site plan; canvas synthetic fallback when an MP4 is missing | Real day/night lighting shift for the same vehicle, a real loitering case, and anyone can add scenarios. |

---

## 4. Testing & Verification

### Automated Unit Tests (Vitest — `npx vitest run`)
All 29 unit tests across 5 suites pass:
- `tests/frame-selector.test.ts` (3 tests): verifies edge-gradient sharpness scoring, sharpest-candidate selection & blur rejection in 1s buckets, and active-entity heartbeat retention for loitering.
- `tests/context-and-telemetry.test.ts` (9 tests): verifies legacy snapshot upgrade, 22-frame per-track dwell retention with `recentFrames` capped at 3, inter-clip isolation, local timezone clock preservation, the 06:00 operational-day rollover, scenario validation, site-plan geometry, and custom-upload telemetry synthesis.
- `tests/identity.test.ts` (10 tests): track continuation, appearance fallback, ambiguity (no guess), category and staleness guards, one claim per track per frame, plate shortcut, re-ID confidence threshold, hallucinated-key rejection, colour-synonym appearance scoring, entity tags.
- `tests/policy-and-queries.test.ts` (4 tests): verifies `SECURITY_POLICIES` prompt formatting, the site plan in the Stage 2 prompt, and mocked Stage 2 `runPolicyAnalyst` inputs/outputs for `RULE_NIGHT_LOITERING` and `RULE_REPEAT_VEHICLE_ENTRY` (with the day memory showing `V1` in 2 patrols).
- `tests/rate-limit.test.ts` (3 tests): verifies Vercel edge IP header precedence, non-blank rate-limit messages, and atomic HTTP `429` enforcement with `Retry-After` headers.

### Live End-to-End Integration Verification
Verified against a production build (`npm run build` + `npm run start` on `http://localhost:3000`) wired to live **Supabase Postgres** and **AWS Bedrock**:
- `POST /api/simulation/reset` & `POST /api/missions/start` (`200 OK`)
- `POST /api/missions/analyze-frame` SSE stream (`200 OK`, Frame 1 in ~7.2s cold / Frame 2 in ~2.9s warm) emitting `system_log`, `context_update`, `frame_indexed`, and `done`
- `POST /api/missions/complete` (`200 OK`) generating a 1-sentence AI summary
- `GET /api/frames?zone=MAIN_GATE` (`200 OK`, returning 2 indexed rows)
- `POST /api/chat` (`200 OK` in ~9.0s) invoking `search_frames` and `get_alerts` tools and citing `[Frame #3 · 00:01:00]` and `[Frame #4 · 00:01:01]`

---

### Debugging Log: "Simulation Stuck at Ready"
- **Symptom:** clicking *Simulate Ford F150* did nothing: no clock, no frames, only the lunch clip ever appeared.
- **Investigation:** I drove the dashboard in headless Chrome and wrapped `fetch`. The 6 start-up `/api/*` calls never returned, so the 7th request (the telemetry manifest) waited forever behind Chrome's 6-connections-per-host limit. Supabase answered fresh connections in ~1.3 s and Bedrock answered in ~4 s, so neither service was down.
- **Root cause:** postgres.js query **pipelining** over Supavisor transaction mode. With more parallel queries than pool connections, about half of the pipelined queries were never answered (15 of 30 lost in a direct test, 0 of 30 lost with `max_pipeline: 1`).
- **Fix:** `max_pipeline: 1` plus query/queue timeouts on the DB client, request timeouts on every client `fetch` and on Bedrock calls, and per-frame failures that are logged and skipped instead of aborting the whole scenario.
- **Result after the fix (live Supabase + Bedrock, dev server):** the Ford scenario ran lunch (10 frames) → night (8 frames) as one continuous run in ~3 min (~8–9 s per frame for Stage 1 + Stage 2), with 18 frames indexed and two one-sentence summaries.
- **Open finding:** the repeat-vehicle alert did **not** fire. The VLM labelled the night truck *"dark blue pickup truck"* without a make, so it was stored as a different entity (`dark-blue-pickup-truck`) from the lunch truck (`blue-ford-f150`). This led to the identity rework in §2.3 and §4b.

## 4b. Memory Model: Who Remembers What

| Layer | Contents | Written by | Read by | Lifetime |
| :--- | :--- | :--- | :--- | :--- |
| **Clip boundary** | `missionId`: one video file = one mission | Orchestration code (`/api/missions/start`) | Everything | One clip |
| **Narrative** | 2–4 sentence story of the clip so far, naming subjects by track id | **Stage 1 VLM** rewrites it every frame | Stage 1 (next frame), Stage 2, Stage 3 | One clip |
| **Track table** | per track `T1…`: label, appearance, first/last seen, dwell, actions, linked identity | **Code** (`assignTracks`, `advanceClipContext`) from the VLM's associations | Stage 1, Stage 2 | One clip |
| **Previous frame image** | the last analysed frame of this clip | DB (`frame_index` thumbnail) | Stage 1 | One frame |
| **Last 3 captions** | text captions + track labels | **Code** | Stage 1 | One clip |
| **Day memory** | all patrols, identities `V1/P1…` with their patrols, alerts, summaries | **Code** (Postgres) + re-ID resolver (Sonnet) | Re-ID resolver (images), **Stage 2** (text), chat (`get_day_memory`) | Until Reset or the 06:00 rollover |
| **Alert dedupe** | rule ids already alerted in this mission | **Code** (DB query) | Stage 2 (as "do not repeat") + code guard | One clip |
| **Site plan** | zones + security profiles | Static config | Stage 2, chat (full table); Stage 1 (its own zone only) | Static |

- **Clip memory is owned by the server.** The browser sends only the frame and its offset. The server rebuilds telemetry from the mission's scenario and memory from `missions.context_snapshot`, so memory can't be tampered with and survives reloads.
- **Neither model holds state between calls.** Every Bedrock call is stateless; memory is whatever the prompt carries.
- **Alerts:** Stage 2 (Sonnet, text only, never sees pixels) is the decision gatekeeper. It *proposes* alerts; code persists them, enforces one alert per rule per mission, and streams them. The VLM never raises alerts.
- **Remaining weaknesses:** (1) Re-ID across lighting changes is a visual judgement; when unsure it splits rather than merges. (2) Frames still run one after another because each needs the previous one (~8–12 s per frame with re-ID on a track's first frame).

## 5. AI Tool Usage & Development Process

1. **Architecture & `/grill-me` Specification:** Collaborated interactively to lock boundaries (removing redundant flight-dispatch gateways, replacing a 5-frame context cap with 3-tier progressive context, and switching from rigid `if/else` alerting to Two-Stage Vision + LLM Policy Analysis).
2. **Version-Verified SDK Integration:** Inspected the installed `node_modules/ai/docs/` (`ai@7.1.1`) directly before coding to use current `generateText` + `Output.object`, `convertToModelMessages`, `stopWhen: isStepCount(6)`, and `DefaultChatTransport` APIs without deprecated patterns.
3. **Iterative Verification:** Verified Supabase pooler DDL (`:5432`) vs. serverless runtime (`:6543`, `prepare: false`), diagnosed live Bedrock inference profile routing in `us-east-1`, and validated SSE + tool-calling streams end-to-end.

---

## 6. Production Scaling Blueprint (100+ Docked Drones)

- **Edge / Cloud Video Ingest:** Replace browser `<canvas>` extraction with **RTSP/WebRTC → GStreamer/FFmpeg** edge workers performing blur filtering and publishing keyframes + MAVLink/FlytBase telemetry into **Kafka / SQS** partitioned by `dockId`.
- **Two-Stage Cost Gatekeeping:** Deploy a lightweight GPU object detector (**YOLOv8 / RT-DETR**) ahead of Bedrock to drop empty sky/driveway frames (~80–90% cost reduction) while forwarding regions of interest and periodic heartbeats to Vision + Reasoning workers.
- **Hybrid Storage & Vector Retrieval:** Partition telemetry & frame metadata in **TimescaleDB + `pgvector`** for semantic visual search alongside SQL time/zone filters, archiving full-resolution video segments in **S3/GCS** with lifecycle retention policies.
- **Next Steps With More Time:** Multi-camera dock handoff correlation, operator alert acknowledgment/feedback loop (suppressing false positives per property), and live WebSocket push notifications.
